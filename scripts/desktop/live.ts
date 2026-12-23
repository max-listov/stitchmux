import type { ControlNativeSnapshot } from '../../src/control/schema/native.ts';
import { append, finishTools } from './conversation.ts';
import {
  ago,
  controlRow,
  INVENTED,
  type Invented,
  isRunning,
  NOW,
  peerOf,
  uuid,
} from './data.ts';

type Record = ControlNativeSnapshot['records'][number];
type Listener = () => void;

const ANSWER = `Done. Expired coupons are now shown struck through with the date they ended, and the total ignores them.

- added \`checkout/expired-coupon.tsx\`
- the whole suite passes: **191 tests**

Next I would check the same rule in the mobile layout.`;

/** A native runtime has no terminal menu and no launch failure of its own: those read as idle. */
const nativeState = (state: Invented['state']): ControlNativeSnapshot['state'] =>
  state === 'prompt' || state === 'stopped' || state === 'blocked' ? 'idle' : state;

/** What the invented agents are doing, and who wants to hear about it. */
export class LiveFleet {
  readonly sessions = new Map<string, Invented>(
    INVENTED.map((session) => [session.name, { ...session }]),
  );
  readonly #listeners = new Set<Listener>();
  readonly #records = new Map<string, Record[]>();
  readonly #answered = new Set<string>();
  #sequence = 10;

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  changed(): void {
    for (const listener of [...this.#listeners]) listener();
  }
  get sequence(): number {
    return this.#sequence;
  }
  set(name: string, change: Partial<Invented>): Invented {
    const session = { ...this.find(name), ...change };
    this.sessions.set(name, session);
    this.#sequence += 1;
    this.changed();
    return session;
  }
  find(name: string): Invented {
    const session = this.sessions.get(name);
    if (!session) throw new Error(`No invented session ${name}`);
    return session;
  }

  /** Yields once at the start and again after every change. */
  async *changes(signal: AbortSignal | undefined): AsyncGenerator<void> {
    let wake: (() => void) | undefined;
    let dirty = false;
    const notify = () => {
      dirty = true;
      wake?.();
    };
    const stop = this.subscribe(notify);
    signal?.addEventListener('abort', notify, { once: true });
    try {
      yield;
      while (!signal?.aborted) {
        if (!dirty)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        dirty = false;
        if (!signal?.aborted) yield;
      }
    } finally {
      stop();
    }
  }

  answer(requestId: string): void {
    this.#answered.add(requestId);
  }

  #record(
    session: Invented,
    change: Partial<Record> & Pick<Record, 'kind' | 'itemId'>,
  ): void {
    const records = this.#records.get(session.name) ?? [];
    this.#sequence += 1;
    records.push({
      sequence: this.#sequence,
      at: new Date().toISOString(),
      operation: 'append',
      turnId: `turn-${session.name}`,
      revision: records.length + 1,
      offsetBytes: 0,
      prefixKnown: true,
      text: null,
      totalBytes: 0,
      omittedBytes: 0,
      complete: false,
      status: null,
      tool: null,
      ...change,
    });
    this.#records.set(session.name, records);
    this.changed();
  }

  /** A message starts a turn: a thought, a tool and an answer that arrives word by word. */
  async reply(name: string, text: string, messageId: string | null): Promise<void> {
    const session = this.set(name, { state: 'working', sleeping: false });
    append(session, {
      role: 'user',
      kind: 'message',
      text,
      sender: { verdict: 'person', reason: 'Entered in the app' },
      ...(messageId ? { id: messageId } : {}),
    });
    this.#records.set(name, []);
    const turn = `item-${Date.now()}`;
    const tool = {
      callId: `${turn}-tool`,
      name: 'Bash',
      title: 'bun test',
      summary: 'Run the tests',
      input: '{"command":"bun test"}',
    };
    await Bun.sleep(300);
    this.#record(session, {
      kind: 'reasoning-summary',
      itemId: `${turn}-think`,
      text: 'The suite has to pass before I say it is done.',
      complete: true,
      operation: 'replace',
    });
    await Bun.sleep(400);
    this.#record(session, {
      kind: 'tool',
      itemId: `${turn}-tool`,
      operation: 'lifecycle',
      tool: {
        ...tool,
        lifecycle: 'running',
        outcome: 'unknown',
        exitCode: null,
        output: null,
      },
    });
    await Bun.sleep(900);
    this.#record(session, {
      kind: 'tool',
      itemId: `${turn}-tool`,
      operation: 'lifecycle',
      complete: true,
      tool: {
        ...tool,
        lifecycle: 'completed',
        outcome: 'succeeded',
        exitCode: 0,
        output: '191 pass',
      },
    });
    let offset = 0;
    for (const part of ANSWER.match(/\S+\s*/g) ?? []) {
      this.#record(session, {
        kind: 'assistant',
        itemId: `${turn}-text`,
        text: part,
        offsetBytes: offset,
        totalBytes: offset + Buffer.byteLength(part),
      });
      offset += Buffer.byteLength(part);
      await Bun.sleep(35);
    }
    finishTools(session);
    append(session, {
      role: 'tool',
      kind: 'tool_call',
      toolName: 'Bash',
      text: 'bun test',
      result: '191 pass',
      toolCallId: `${turn}-tool`,
    });
    append(session, { role: 'assistant', kind: 'message', text: ANSWER });
    this.#records.set(name, []);
    this.set(name, { state: 'idle' });
  }

  native(session: Invented, after: number): ControlNativeSnapshot {
    const row = controlRow(session);
    const asks =
      session.name === 'catalog-search' && !this.#answered.has('request-command');
    const questions =
      session.name === 'catalog-search' && !this.#answered.has('request-questions');
    const rich = session.name === 'checkout-flow';
    const records = (this.#records.get(session.name) ?? []).filter(
      (record) => record.sequence > after,
    );
    return {
      protocol: 1,
      target: peerOf(session),
      registrationGeneration: row.registrationGeneration,
      nativeId: peerOf(session).threadId,
      generation: uuid(`generation ${session.name}`),
      sequence: this.#sequence,
      omittedRecords: 0,
      omittedPending: 0,
      nativeSelection: null,
      status: isRunning(session) ? 'live' : 'unavailable',
      records,
      baseline: [],
      reset: after === 0 ? 'initial' : null,
      observedAt: new Date().toISOString(),
      expiresAt: new Date(NOW + 86_400_000).toISOString(),
      pending: [
        ...(asks
          ? [
              {
                requestId: 'request-command',
                kind: 'approval' as const,
                approvalKind: 'command' as const,
                turnId: 'turn-catalog-search',
                itemId: 'item-1',
                reason:
                  'psql "$DATABASE_URL" -c "create index concurrently products_title_trgm on products using gin (title gin_trgm_ops)"',
                scope: {
                  operation: 'run',
                  kind: 'filesystem-patterns' as const,
                  requested: { patterns: ['db/**'], omitted: 0, complete: true },
                  session: { patterns: ['db/**'], omitted: 0, complete: true },
                },
                decisions: [
                  'accept' as const,
                  'acceptForSession' as const,
                  'decline' as const,
                ],
                questions: [],
                requestedAt: new Date().toISOString(),
                warning: 'It writes to a database outside the sandbox',
              },
            ]
          : []),
        ...(questions
          ? [
              {
                requestId: 'request-questions',
                kind: 'input' as const,
                approvalKind: null,
                turnId: 'turn-catalog-search',
                itemId: 'item-2',
                reason: null,
                scope: null,
                decisions: [],
                questions: [
                  {
                    id: 'ranking',
                    header: 'Ranking',
                    question: 'What should come first in the results?',
                    isOther: true,
                    isSecret: false,
                    multiple: false,
                    options: [
                      {
                        label: 'Best match',
                        description: 'By how close the words are',
                        value: 'match',
                      },
                      {
                        label: 'In stock first',
                        description: 'Sold-out products go to the end',
                        value: 'stock',
                      },
                    ],
                  },
                ],
                requestedAt: new Date().toISOString(),
                warning: null,
              },
            ]
          : []),
      ],
      selection: row.selection,
      driverCapabilities: row.driverCapabilities,
      state: nativeState(session.state),
      turn: row.turn,
      permissionMode: rich ? 'acceptEdits' : 'default',
      contextUsage: {
        usedTokens: (typeof session.context === 'number' ? session.context : 10) * 2_000,
        limitTokens: 200_000,
        rawLimitTokens: 200_000,
        percent: typeof session.context === 'number' ? session.context : 10,
        window: 'model-limit',
        observedAt: new Date().toISOString(),
      },
      ...(rich
        ? {
            plan: {
              steps: [
                { title: 'Find why the totals differ', status: 'completed' },
                { title: 'Keep one place that computes the total', status: 'completed' },
                { title: 'Show expired coupons', status: 'in_progress' },
                { title: 'Run the whole suite', status: 'pending' },
              ],
            },
            subagents: [
              {
                conversationId: uuid('subagent layout'),
                parentSessionId: peerOf(session).threadId,
                role: 'Check the mobile layout',
                typeName: 'Explore',
                agentName: 'layout',
                state: 'working',
                stepCount: 12,
                nestingDepth: 1,
                directInput: false,
                activeStep: {
                  kind: 'tool',
                  toolName: 'Read',
                  summary: 'Reading mobile/checkout.tsx',
                },
              },
            ],
            backgroundTasks: [
              {
                callId: 'call-dev',
                taskId: 'task-dev',
                command: 'bun run dev --port 4100',
                cwd: session.dir,
                isDaemon: true,
                startedAt: ago(32),
                state: 'running',
                endedAt: null,
                exitCode: null,
                outputPath: null,
                outputPreview: null,
                pid: 4242,
              },
            ],
            scheduledWaits: [
              {
                callId: 'call-wait',
                prompt: 'Look at the deployment again',
                durationSeconds: 1800,
                cronExpression: null,
                startedAt: ago(10),
                expectedAt: ago(-20),
                state: 'waiting',
                firedAt: null,
              },
            ],
          }
        : {}),
      ...(row.deliveryHold ? { deliveryHold: row.deliveryHold } : {}),
    };
  }
}
