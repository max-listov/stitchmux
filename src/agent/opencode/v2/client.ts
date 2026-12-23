import { z } from 'zod';
import { boundedOpenCodeFetch } from '../http.ts';
import { openCodeTerminal } from '../protocol.ts';
import { OpenCodeV2State } from './events.ts';
import { classicQuestion, formAnswer } from './forms.ts';
import {
  type ClassicRecord,
  classicPermission,
  classicRecords,
  classicSession,
} from './messages.ts';
import {
  parseV2Message,
  V2AgentSchema,
  V2EventSchema,
  V2FormSchema,
  V2InfoSchema,
  type V2Message,
  V2MessagePageSchema,
  V2ModelSchema,
  V2PermissionSchema,
  V2SessionSchema,
} from './wire.ts';

/**
 * The OpenCode 2.x HTTP API behind the operations the managed driver calls on its native client.
 *
 * The driver is written once, against the operations of `@opencode-ai/sdk` it uses (listed by
 * `OpenCodeV2Client` below) and against the message/part/event records of `protocol.ts`. OpenCode
 * 2.x replaced that API wholesale (`/api/...`: entries instead of message/part records, per-step
 * events, forms instead of questions, a session-held model and agent). This adapter is the upstream
 * protocol version, not a second driver: it answers the same operations with the same records, so
 * admission, input, interruption, approvals, projection, content and history stay one implementation.
 */

export interface OpenCodeV2ClientOptions {
  readonly baseUrl: string;
  readonly directory: string;
  readonly password: string;
  readonly version: string;
}

interface CallOptions {
  readonly signal?: AbortSignal;
}

/** What an operation answers: the driver reads the data through its own schemas, whichever API sent it. */
interface Answered {
  data: unknown;
  response: Response;
}

interface SubscribeOptions extends CallOptions {
  readonly onSseError?: (error: unknown) => void;
  readonly sseMaxRetryAttempts?: number;
}

/** An HTTP refusal from the native server: method, route template and status, never a body. */
class OpenCodeV2HttpError extends Error {
  constructor(
    readonly method: string,
    readonly route: string,
    readonly status: number,
    readonly tag: string | null,
  ) {
    super(
      `OpenCode ${method} ${route} failed with ${status}${tag === null ? '' : ` (${tag})`}`,
    );
    this.name = 'OpenCodeV2HttpError';
  }
}

const DataSchema = z.object({ data: z.unknown() });
const PARENT_SCAN_PAGES = 4;
const PARENT_SCAN_LIMIT = 16;

export function createOpenCodeV2Client(options: OpenCodeV2ClientOptions) {
  const state = new OpenCodeV2State();
  const authorization = `Basic ${Buffer.from(`opencode:${options.password}`).toString('base64')}`;

  async function request(
    method: 'GET' | 'POST' | 'PATCH',
    route: string,
    path: string,
    init: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<Response> {
    const url = new URL(path, options.baseUrl);
    for (const [key, value] of Object.entries(init.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const response = await boundedOpenCodeFetch(url, {
      method,
      headers: {
        authorization,
        accept: 'application/json',
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
    if (!response.ok) {
      const tag = await response
        .json()
        .then(
          (body) =>
            z.object({ _tag: z.string().max(128) }).safeParse(body).data?._tag ?? null,
        )
        .catch(() => null);
      throw new OpenCodeV2HttpError(method, route, response.status, tag);
    }
    return response;
  }

  async function json(
    method: 'GET' | 'POST' | 'PATCH',
    route: string,
    path: string,
    init: Parameters<typeof request>[3] = {},
  ): Promise<unknown> {
    const response = await request(method, route, path, init);
    const text = await response.text();
    return text.length === 0 ? undefined : JSON.parse(text);
  }

  const data = async (...args: Parameters<typeof json>) =>
    DataSchema.parse(await json(...args)).data;
  const sessionPath = (sessionID: string, rest = '') =>
    `/api/session/${encodeURIComponent(sessionID)}${rest}`;

  async function getSession(sessionID: string, signal?: AbortSignal) {
    return V2SessionSchema.parse(
      await data('GET', '/api/session/:id', sessionPath(sessionID), { signal }),
    );
  }

  /** One page of durable entries, newest first, with the cursor for the older ones. */
  async function entryPage(
    sessionID: string,
    limit: number,
    cursor: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ entries: V2Message[]; next: string | null }> {
    const page = V2MessagePageSchema.parse(
      await json('GET', '/api/session/:id/message', sessionPath(sessionID, '/message'), {
        query: cursor === undefined ? { limit, order: 'desc' } : { limit, cursor },
        signal,
      }),
    );
    return { entries: page.data.map(parseV2Message), next: page.cursor?.next ?? null };
  }

  /**
   * The newest `limit` entries as records, oldest first, with the older page's cursor. Entries
   * past the window are read only to find the user message (and the end) of the oldest turn in
   * it; they are not returned and do not move the cursor.
   */
  async function records(
    sessionID: string,
    limit: number,
    before: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ records: ClassicRecord[]; next: string | null }> {
    const window = await entryPage(sessionID, limit, before, signal);
    const older: V2Message[] = [];
    let cursor = window.next;
    const opensTurn = (entries: V2Message[]) =>
      entries.some((entry) => entry.type === 'user');
    // The oldest entry's turn may have opened, or already ended, before the window.
    const needsContext =
      window.entries.length > 0 && window.entries.at(-1)?.type !== 'user';
    for (
      let page = 0;
      needsContext && cursor !== null && page < PARENT_SCAN_PAGES;
      page++
    ) {
      const scan = await entryPage(sessionID, PARENT_SCAN_LIMIT, cursor, signal);
      older.push(...scan.entries);
      cursor = scan.next;
      if (opensTurn(scan.entries)) break;
    }
    const ascending = [...window.entries, ...older].reverse();
    const all = classicRecords(sessionID, ascending, (id) => state.parents.get(id));
    for (const record of all)
      if (record.info.role === 'assistant' && record.info.parentID !== undefined)
        state.parents.set(record.info.id, record.info.parentID);
    const shown = new Set(window.entries.map((entry) => entry.id));
    const newest = all.at(-1);
    if (before === undefined && newest !== undefined) {
      const user = newest.info.role === 'user' ? newest.info.id : newest.info.parentID;
      if (user !== undefined)
        state.noteTurn(sessionID, user, openCodeTerminal(newest.info) !== null);
    }
    return {
      records: all.filter((record) => shown.has(record.info.id)),
      next: window.next,
    };
  }

  async function* events(
    response: Response,
  ): AsyncGenerator<{ type: string; properties: unknown }> {
    if (response.body === null) return;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value.replace(/\r\n/g, '\n');
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const payload = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (payload.length === 0) continue;
          for (const event of state.translate(V2EventSchema.parse(JSON.parse(payload))))
            yield event;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  const result = (value: unknown, response?: Response): Answered => ({
    data: value,
    response: response ?? new Response(null),
  });

  const client = {
    protocol: 'v2' as const,
    state,
    global: {
      /**
       * Ready means serving AND configured. OpenCode 2.x answers `/api/info` before it has loaded
       * its plugins, and until then its model catalog and default model are a provisional subset
       * (measured on 2.4.5: 431 of 455 models, and a built-in default instead of the configured
       * one, for about half a second). The plugin list is never empty once loaded — OpenCode's own
       * features are plugins — so an empty list is "not ready yet", which the readiness loop retries.
       */
      async health(call?: CallOptions) {
        const info = V2InfoSchema.parse(
          await json('GET', '/api/info', '/api/info', { signal: call?.signal }),
        );
        const plugins = z
          .array(z.unknown())
          .max(4_096)
          .parse(
            await data('GET', '/api/plugin', '/api/plugin', { signal: call?.signal }),
          );
        if (plugins.length === 0)
          throw new Error('OpenCode has not loaded its configuration yet');
        return result({ healthy: true, version: info.version });
      },
    },
    config: {
      async providers(_?: unknown, call?: CallOptions) {
        const [models, fallback] = await Promise.all([
          data('GET', '/api/model', '/api/model', { signal: call?.signal }),
          data('GET', '/api/model/default', '/api/model/default', {
            signal: call?.signal,
          }),
        ]);
        const parsed = z.array(V2ModelSchema).max(8_192).parse(models);
        const defaultModel = z
          .object({ id: z.string(), providerID: z.string() })
          .nullable()
          .parse(fallback);
        const providers = new Map<string, Record<string, unknown>>();
        for (const model of parsed) {
          if (model.enabled === false) continue;
          const bucket = providers.get(model.providerID) ?? {};
          bucket[model.id] = {
            id: model.id,
            name: model.name,
            status: model.status ?? 'active',
            capabilities: {
              input: Object.fromEntries(
                (model.capabilities?.input ?? []).map((kind) => [kind, true]),
              ),
            },
            variants: Object.fromEntries(
              (model.variants ?? []).map((variant) => [variant.id, {}]),
            ),
          };
          providers.set(model.providerID, bucket);
        }
        return result({
          providers: [...providers].map(([id, models]) => ({ id, models })),
          default:
            defaultModel === null ? {} : { [defaultModel.providerID]: defaultModel.id },
        });
      },
      async get(_?: { directory?: string }, call?: CallOptions) {
        const model = z
          .object({ id: z.string().min(1), providerID: z.string().min(1) })
          .nullable()
          .parse(
            await data('GET', '/api/model/default', '/api/model/default', {
              signal: call?.signal,
            }),
          );
        return result(model === null ? {} : { model: `${model.providerID}/${model.id}` });
      },
    },
    app: {
      async agents(_?: { directory?: string }, call?: CallOptions) {
        const agents = z
          .array(V2AgentSchema)
          .max(1_024)
          .parse(await data('GET', '/api/agent', '/api/agent', { signal: call?.signal }));
        return result(
          agents.map((agent) => ({
            name: agent.id,
            mode: agent.mode,
            hidden: agent.hidden ?? null,
            ...(agent.prompt === undefined ? {} : { prompt: agent.prompt }),
            permission: (agent.permissions ?? []).map((rule) => ({
              permission: rule.action,
              pattern: rule.resource,
              action: rule.effect,
            })),
          })),
        );
      },
    },
    session: {
      async create(
        body: {
          title?: string;
          metadata?: Record<string, unknown>;
          model?: { id: string; providerID: string };
        },
        call?: CallOptions,
      ) {
        const created = V2SessionSchema.parse(
          await data('POST', '/api/session', '/api/session', {
            body: { ...body, location: { directory: options.directory } },
            signal: call?.signal,
          }),
        );
        return result(classicSession(created, options.version));
      },
      async get(input: { sessionID: string }, call?: CallOptions) {
        return result(
          classicSession(
            await getSession(input.sessionID, call?.signal),
            options.version,
          ),
        );
      },
      async list(
        input: { directory?: string; search?: string; limit?: number },
        call?: CallOptions,
      ) {
        const sessions = z
          .array(V2SessionSchema)
          .max(1_024)
          .parse(
            await data('GET', '/api/session', '/api/session', {
              query: {
                directory: input.directory,
                search: input.search,
                limit: input.limit,
              },
              signal: call?.signal,
            }),
          );
        return result(
          sessions.map((session) => classicSession(session, options.version)),
        );
      },
      async update(
        input: { sessionID: string; title?: string; metadata?: Record<string, unknown> },
        call?: CallOptions,
      ) {
        const { sessionID, ...body } = input;
        await json('PATCH', '/api/session/:id', sessionPath(sessionID), {
          body,
          signal: call?.signal,
        });
        return result(
          classicSession(await getSession(sessionID, call?.signal), options.version),
        );
      },
      async fork(input: { sessionID: string; directory?: string }, call?: CallOptions) {
        const forked = V2SessionSchema.parse(
          await data(
            'POST',
            '/api/session/:id/fork',
            sessionPath(input.sessionID, '/fork'),
            {
              body: {},
              signal: call?.signal,
            },
          ),
        );
        return result(classicSession(forked, options.version));
      },
      async messages(
        input: { sessionID: string; limit?: number; before?: string },
        call?: CallOptions,
      ) {
        const page = await records(
          input.sessionID,
          input.limit ?? 64,
          input.before,
          call?.signal,
        );
        return result(
          page.records,
          new Response(null, {
            headers: page.next === null ? {} : { 'X-Next-Cursor': page.next },
          }),
        );
      },
      async message(input: { sessionID: string; messageID: string }, call?: CallOptions) {
        const entry = parseV2Message(
          await data(
            'GET',
            '/api/session/:id/message/:messageID',
            sessionPath(
              input.sessionID,
              `/message/${encodeURIComponent(input.messageID)}`,
            ),
            { signal: call?.signal },
          ),
        );
        const [record] = classicRecords(input.sessionID, [entry], (id) =>
          state.parents.get(id),
        );
        if (record === undefined)
          throw new Error('Native message kind is not a turn record');
        return result(record);
      },
      async status(_?: unknown, call?: CallOptions) {
        const active = z.record(z.string(), z.object({ type: z.string() })).parse(
          await data('GET', '/api/session/active', '/api/session/active', {
            signal: call?.signal,
          }),
        );
        return result(
          Object.fromEntries(Object.keys(active).map((id) => [id, { type: 'busy' }])),
        );
      },
      async promptAsync(
        input: {
          sessionID: string;
          messageID: string;
          model: { providerID: string; modelID: string };
          agent?: string;
          variant?: string;
          parts: (
            | { type: 'text'; text: string }
            | { type: 'file'; mime: string; filename: string; url: string }
          )[];
        },
        call?: CallOptions,
      ) {
        // OpenCode 2.x holds the model and agent on the session, not on the prompt. Both switches
        // are idempotent configuration and run only when the session differs; the prompt itself
        // carries the message id, which OpenCode deduplicates, so a lost response is never a
        // second turn.
        const current = await getSession(input.sessionID, call?.signal);
        const variant = input.variant;
        if (
          current.model?.id !== input.model.modelID ||
          current.model.providerID !== input.model.providerID ||
          (variant !== undefined && current.model.variant !== variant)
        )
          await json(
            'POST',
            '/api/session/:id/model',
            sessionPath(input.sessionID, '/model'),
            {
              body: {
                model: {
                  id: input.model.modelID,
                  providerID: input.model.providerID,
                  ...(variant === undefined ? {} : { variant }),
                },
              },
              signal: call?.signal,
            },
          );
        if (input.agent !== undefined && current.agent !== input.agent)
          await json(
            'POST',
            '/api/session/:id/agent',
            sessionPath(input.sessionID, '/agent'),
            {
              body: { agent: input.agent },
              signal: call?.signal,
            },
          );
        const text = input.parts
          .flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('\n\n');
        const files = input.parts.flatMap((part) =>
          part.type === 'file' ? [{ uri: part.url, name: part.filename }] : [],
        );
        await json(
          'POST',
          '/api/session/:id/prompt',
          sessionPath(input.sessionID, '/prompt'),
          {
            body: { id: input.messageID, text, ...(files.length === 0 ? {} : { files }) },
            signal: call?.signal,
          },
        );
        return result(undefined);
      },
      async abort(input: { sessionID: string }, call?: CallOptions) {
        await json(
          'POST',
          '/api/session/:id/interrupt',
          sessionPath(input.sessionID, '/interrupt'),
          {
            signal: call?.signal,
          },
        );
        return result(true);
      },
      /** The older API is told the model that writes the summary; this one uses the session's own. */
      async summarize(
        input: {
          sessionID: string;
          providerID?: string;
          modelID?: string;
          auto?: boolean;
        },
        call?: CallOptions,
      ) {
        await json(
          'POST',
          '/api/session/:id/compact',
          sessionPath(input.sessionID, '/compact'),
          {
            body: {},
            signal: call?.signal,
          },
        );
        return result(true);
      },
    },
    permission: {
      async list(_?: unknown, call?: CallOptions) {
        const requests = z
          .array(V2PermissionSchema)
          .max(1_024)
          .parse(
            await data('GET', '/api/permission/request', '/api/permission/request', {
              signal: call?.signal,
            }),
          );
        for (const request of requests)
          state.permissionSessions.set(request.id, request.sessionID);
        return result(requests.map(classicPermission));
      },
      async reply(
        input: { requestID: string; reply: 'once' | 'always' | 'reject' },
        call?: CallOptions,
      ) {
        let sessionID = state.permissionSessions.get(input.requestID);
        if (sessionID === undefined) {
          await client.permission.list(undefined, call);
          sessionID = state.permissionSessions.get(input.requestID);
        }
        if (sessionID === undefined)
          throw new Error('Native permission request is not pending');
        await json(
          'POST',
          '/api/session/:id/permission/:requestID/reply',
          sessionPath(
            sessionID,
            `/permission/${encodeURIComponent(input.requestID)}/reply`,
          ),
          { body: { decision: input.reply }, signal: call?.signal },
        );
        return result(true);
      },
    },
    question: {
      async list(_?: unknown, call?: CallOptions) {
        const forms = z
          .array(V2FormSchema)
          .max(1_024)
          .parse(await data('GET', '/api/form', '/api/form', { signal: call?.signal }));
        for (const form of forms) state.forms.set(form.id, form);
        return result(forms.map(classicQuestion));
      },
      async reply(input: { requestID: string; answers: string[][] }, call?: CallOptions) {
        let form = state.forms.get(input.requestID);
        if (form === undefined) {
          await client.question.list(undefined, call);
          form = state.forms.get(input.requestID);
        }
        if (form === undefined) throw new Error('Native form is not pending');
        await json(
          'POST',
          '/api/session/:id/form/:formID/reply',
          sessionPath(form.sessionID, `/form/${encodeURIComponent(form.id)}/reply`),
          { body: { answer: formAnswer(form, input.answers) }, signal: call?.signal },
        );
        return result(true);
      },
    },
    event: {
      async subscribe(_?: unknown, call?: SubscribeOptions) {
        const response = await request('GET', '/api/event', '/api/event', {
          signal: call?.signal,
        });
        return { stream: events(response) };
      },
    },
    v2: {
      session: {
        async switchModel(
          input: {
            sessionID: string;
            model: { providerID: string; id: string; variant?: string };
          },
          call?: CallOptions,
        ) {
          await json(
            'POST',
            '/api/session/:id/model',
            sessionPath(input.sessionID, '/model'),
            {
              body: { model: input.model },
              signal: call?.signal,
            },
          );
          return result(true);
        },
        async switchAgent(
          input: { sessionID: string; agent: string },
          call?: CallOptions,
        ) {
          await json(
            'POST',
            '/api/session/:id/agent',
            sessionPath(input.sessionID, '/agent'),
            {
              body: { agent: input.agent },
              signal: call?.signal,
            },
          );
          return result(true);
        },
      },
    },
  };
  return client;
}
