import type { z } from 'zod';
import type {
  V2AssistantMessageSchema,
  V2Error,
  V2Message,
  V2ModelRef,
  V2Permission,
  V2Session,
  V2ToolStateSchema,
} from './wire.ts';

/**
 * OpenCode 2.x records rendered as the message/part records the driver reads (`protocol.ts`).
 *
 * The projection, the content observer and the history reader are written against one model: a
 * user message opens a turn, assistant messages carry `parentID` = that user message and own their
 * parts, and an assistant message with a final `finish` (or an error) ends the turn. OpenCode 2.x
 * stores a turn as entries instead — `user`, one `assistant` per model step, and an `idle` entry
 * with the execution's outcome — and its assistant entries do not name their user message. This
 * module is the one place that says how the one becomes the other; the event translator emits the
 * same shapes from the stream.
 */

export interface ClassicMessage {
  id: string;
  sessionID: string;
  role: 'user' | 'assistant';
  parentID?: string;
  summary?: boolean;
  providerID?: string;
  modelID?: string;
  finish?: string;
  time: { created: number; completed?: number };
  error?: { name: string; data: unknown };
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
}

export interface ClassicPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  text?: string;
  filename?: string;
  synthetic?: boolean;
  time?: { start?: number; end?: number };
  tool?: string;
  callID?: string;
  state?: ClassicToolState;
}

export interface ClassicToolState {
  status: 'pending' | 'running' | 'completed' | 'error';
  title?: string;
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  metadata?: { exit?: number | null; interrupted?: boolean; timeout?: boolean } | null;
}

export interface ClassicRecord {
  info: ClassicMessage;
  parts: ClassicPart[];
}

type V2ToolState = z.infer<typeof V2ToolStateSchema>;
type V2Assistant = z.infer<typeof V2AssistantMessageSchema>;

/** Finishes that end a turn in the shared model; everything else continues it. */
const FINAL_FINISHES = new Set(['stop', 'length', 'content-filter']);

export const textPartId = (
  messageId: string,
  kind: 'text' | 'reasoning',
  ordinal: number,
) => `${messageId}:${kind}:${ordinal}`;

/** `evt_X` is the event that wrote the durable entry `msg_X`; the stream and the store agree on it. */
export const entryIdOfEvent = (eventId: string): string =>
  eventId.replace(/^evt_/, 'msg_');

export function classicSession(session: V2Session, version: string) {
  return {
    id: session.id,
    directory: session.location.directory,
    version,
    title: session.title,
    metadata: session.metadata,
    ...(session.model === undefined
      ? {}
      : { model: { id: session.model.id, providerID: session.model.providerID } }),
  };
}

export function classicToolState(state: V2ToolState): ClassicToolState {
  const output = state.content
    ?.flatMap((item) =>
      item.type === 'text' && item.text !== undefined ? [item.text] : [],
    )
    .join('');
  const metadata = state.metadata;
  return {
    status:
      state.status === 'streaming'
        ? 'pending'
        : state.status === 'running'
          ? 'running'
          : state.status,
    ...(metadata?.title === undefined ? {} : { title: metadata.title }),
    ...(state.input === undefined ? {} : { input: state.input }),
    ...(output === undefined ? {} : { output }),
    ...(state.error === undefined ? {} : { error: state.error.message }),
    ...(metadata === undefined
      ? {}
      : {
          metadata: {
            ...(metadata.exit === undefined ? {} : { exit: metadata.exit }),
            ...(metadata.interrupted === undefined
              ? {}
              : { interrupted: metadata.interrupted }),
            ...(metadata.timeout === undefined ? {} : { timeout: metadata.timeout }),
          },
        }),
  };
}

/** One model step. A step's own error is not the turn's outcome: OpenCode can retry it within the
 *  same execution, and the execution's outcome arrives as its `idle` entry. */
export function classicAssistantInfo(
  sessionID: string,
  step: {
    id: string;
    model: V2ModelRef;
    created: number;
    completed?: number | undefined;
    finish?: string | undefined;
    tokens?: ClassicMessage['tokens'] | undefined;
  },
  parentID: string | undefined,
): ClassicMessage {
  const finish =
    step.completed === undefined
      ? undefined
      : step.finish !== undefined &&
          (FINAL_FINISHES.has(step.finish) || step.finish === 'tool-calls')
        ? step.finish
        : 'unknown';
  return {
    id: step.id,
    sessionID,
    role: 'assistant',
    ...(parentID === undefined ? {} : { parentID }),
    providerID: step.model.providerID,
    modelID: step.model.id,
    ...(finish === undefined ? {} : { finish }),
    time: {
      created: step.created,
      ...(step.completed === undefined ? {} : { completed: step.completed }),
    },
    ...(step.tokens === undefined ? {} : { tokens: step.tokens }),
  };
}

/** The execution's outcome as the terminal assistant record of its turn. */
export function classicOutcomeInfo(
  sessionID: string,
  id: string,
  created: number,
  outcome: 'succeeded' | 'failed' | 'interrupted',
  error: V2Error | undefined,
  parentID: string | undefined,
): ClassicMessage {
  return {
    id,
    sessionID,
    role: 'assistant',
    ...(parentID === undefined ? {} : { parentID }),
    time: { created, completed: created },
    ...(outcome === 'succeeded'
      ? { finish: 'stop' }
      : outcome === 'interrupted'
        ? { error: { name: 'MessageAbortedError', data: {} } }
        : {
            error: {
              name: error?.type ?? 'ExecutionFailed',
              data: {
                message: error?.message ?? '',
                ...(error?.status === undefined ? {} : { statusCode: error.status }),
                ...(error?.retryAfterMs === undefined
                  ? {}
                  : { retryAfterMs: error.retryAfterMs }),
              },
            },
          }),
  };
}

export const isFinalStep = (info: ClassicMessage): boolean =>
  info.role === 'assistant' &&
  info.time.completed !== undefined &&
  info.finish !== undefined &&
  FINAL_FINISHES.has(info.finish);

function assistantParts(sessionID: string, message: V2Assistant): ClassicPart[] {
  const ordinals = { text: 0, reasoning: 0 };
  const done = message.time.completed;
  return message.content.map((item): ClassicPart => {
    if (item.type === 'tool')
      return {
        id: item.id,
        sessionID,
        messageID: message.id,
        type: 'tool',
        tool: item.name,
        callID: item.id,
        state: classicToolState(item.state),
      };
    const ordinal = ordinals[item.type]++;
    return {
      id: textPartId(message.id, item.type, ordinal),
      sessionID,
      messageID: message.id,
      type: item.type,
      text: item.text,
      time: { start: message.time.created, ...(done === undefined ? {} : { end: done }) },
    };
  });
}

export function userRecord(
  sessionID: string,
  id: string,
  created: number,
  text: string,
  files: readonly { uri?: string | undefined; name?: string | undefined }[] = [],
): ClassicRecord {
  return {
    info: { id, sessionID, role: 'user', time: { created } },
    parts: [
      {
        id: `${id}:text`,
        sessionID,
        messageID: id,
        type: 'text',
        text,
        time: { start: created, end: created },
      },
      ...files.map((file, index) => ({
        id: `${id}:file:${index}`,
        sessionID,
        messageID: id,
        type: 'file',
        ...(file.name === undefined ? {} : { filename: file.name }),
      })),
    ],
  };
}

/**
 * Render entries (oldest first) as records. `parentOf` resolves the user message of an assistant
 * entry whose user message is outside the given entries. An `idle` entry becomes a terminal record
 * only when its turn did not already end on a final step, so each turn has exactly one terminal.
 */
export function classicRecords(
  sessionID: string,
  entries: readonly V2Message[],
  parentOf: (entryId: string) => string | undefined,
): ClassicRecord[] {
  const records: ClassicRecord[] = [];
  let parent: string | undefined;
  let ended = false;
  for (const entry of entries) {
    if (entry.type === 'user') {
      parent = entry.id;
      ended = false;
      records.push(
        userRecord(sessionID, entry.id, entry.time.created, entry.text, entry.files),
      );
    } else if (entry.type === 'assistant') {
      parent ??= parentOf(entry.id);
      const info = classicAssistantInfo(
        sessionID,
        {
          id: entry.id,
          model: entry.model,
          created: entry.time.created,
          completed: entry.time.completed,
          finish: entry.finish,
          tokens: entry.tokens,
        },
        parent,
      );
      ended = isFinalStep(info);
      records.push({ info, parts: assistantParts(sessionID, entry) });
    } else if (entry.type === 'idle') {
      parent ??= parentOf(entry.id);
      if (!ended)
        records.push({
          info: classicOutcomeInfo(
            sessionID,
            entry.id,
            entry.time.created,
            entry.outcome,
            entry.error,
            parent,
          ),
          parts: [],
        });
      ended = true;
    } else if (entry.type === 'compaction') {
      records.push({
        info: {
          id: entry.id,
          sessionID,
          role: 'assistant',
          summary: true,
          time: {
            created: entry.time.created,
            ...(entry.status === 'completed' ? { completed: entry.time.created } : {}),
          },
          ...(entry.status === 'failed'
            ? { error: { name: 'CompactionFailed', data: {} } }
            : {}),
        },
        parts: [
          {
            id: `${entry.id}:compaction`,
            sessionID,
            messageID: entry.id,
            type: 'compaction',
          },
        ],
      });
    }
  }
  return records;
}

export function classicPermission(request: V2Permission) {
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: request.resources,
    ...(request.save === undefined ? {} : { always: request.save }),
    ...(request.source === undefined
      ? {}
      : { tool: { messageID: request.source.messageID, callID: request.source.id } }),
  };
}
