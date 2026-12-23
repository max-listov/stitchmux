import type { Handlers } from 'stitchkit/server';
import type { controlEventsContract } from '../../src/control/schema/eventsContract.ts';
import { type StoredMessage, transcriptEvents } from './conversation.ts';
import { ago, HERE, uuid } from './data.ts';
import { snapshot } from './fleet.ts';
import { letters } from './letters.ts';
import { at, live } from './state.ts';

export const events: Partial<Handlers<typeof controlEventsContract.endpoints>> = {
  watch: async function* ({ signal }) {
    for await (const _ of live.changes(signal)) yield snapshot();
  },
  watchNative: async function* ({ input, signal }) {
    let after = 0;
    for await (const _ of live.changes(signal)) {
      const next = live.native(at(input.target), after);
      after = next.sequence;
      yield next;
    }
  },
  watchTranscript: async function* ({ input, signal }) {
    const given = new Map<string, StoredMessage>();
    at(input.target);
    for await (const _ of live.changes(signal))
      yield* transcriptEvents(at(input.target), given, input);
  },
  watchChatLog: async function* ({ signal }) {
    yield {
      kind: 'machine',
      cursor: 'cursor-0',
      machine: { machine: HERE, ok: true, error: null },
    };
    const row = letters({ limit: 1 }).at(-1);
    if (row) yield { kind: 'row', cursor: 'cursor-1', row };
    // Nothing else is ever written; the stream stays open like the daemon's.
    for await (const _ of live.changes(signal));
  },
  search: async function* ({ input }) {
    const found = (
      session: string,
      project: string | undefined,
      dir: string | null,
      text: [string, string, string],
      role: 'user' | 'assistant',
      seq: number,
      of: string | null = null,
    ) => ({
      address: `${HERE}:${session}`,
      provider: 'claude' as const,
      threadId: uuid(session),
      session: of ? null : session,
      ofSession: of,
      dir,
      repository: null,
      ...(project ? { project } : {}),
      lines: true,
      seq,
      createdAt: ago(300 + seq),
      role,
      kind: 'message' as const,
      toolName: null,
      field: 'text' as const,
      count: 1,
      excerpt: { before: text[0], match: text[1], after: text[2] },
      text: null,
      machine: HERE,
    });
    const word = input.pattern ?? '';
    yield {
      frame: 'match',
      match: found(
        'checkout-flow',
        'storefront',
        '/Users/user/code/storefront',
        ['Find out why the ', word, ' is wrong when a coupon is used'],
        'user',
        40,
      ),
    };
    yield {
      frame: 'match',
      match: found(
        'checkout-flow',
        'storefront',
        '/Users/user/code/storefront',
        ['The ', word, ' is computed in two places'],
        'assistant',
        47,
      ),
    };
    yield {
      frame: 'match',
      match: found(
        'nightly-reports',
        undefined,
        null,
        ['Compare the monthly ', word, ' with the export'],
        'assistant',
        12,
        'desk:checkout-flow',
      ),
    };
    yield {
      frame: 'end',
      query: {
        pattern: word,
        flags: '',
        roles: null,
        kinds: ['message'],
        providers: null,
        project: null,
        since: null,
        until: null,
        limit: 200,
        full: false,
      },
      machines: [
        {
          machine: HERE,
          status: 'searched',
          elapsedMs: 20,
          conversations: 400,
          files: 420,
          bytes: 1_000_000,
          skippedFiles: 0,
          unreadableFiles: 0,
          total: 3,
        },
        {
          machine: 'laptop',
          status: 'unavailable',
          error: 'Did not answer in 8 seconds',
        },
      ],
      total: 3,
      truncated: false,
    };
  },
};
