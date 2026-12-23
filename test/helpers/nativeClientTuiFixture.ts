import type { Key } from 'ink';
import type { ControlNativeSnapshot } from '../../src/control/schema/native.ts';
import type {
  ControlTranscriptResult,
  ManagedPeerTarget,
  NativeClientTransport,
} from '../../src/tui/native/types.ts';

export const TARGET: ManagedPeerTarget = {
  kind: 'managed',
  source: 'stitchmux',
  machine: 'host-a',
  session: 'agent-a',
  agent: 'claude',
  threadId: '00000000-0000-4000-8000-000000000001',
};

export const REG_1 = '00000000-0000-4000-8000-000000000011';
const GEN_1 = '00000000-0000-4000-8000-000000000021';
export const SUB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const NOW = '2026-12-04T08:00:00.000Z';

export function emptyKey(overrides: Partial<Key> = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    hyper: false,
    capsLock: false,
    numLock: false,
    ...overrides,
  };
}

export function makeSnapshot(
  overrides: Partial<ControlNativeSnapshot> = {},
): ControlNativeSnapshot {
  return {
    protocol: 1,
    target: TARGET,
    registrationGeneration: REG_1,
    nativeId: 'native-1',
    generation: GEN_1,
    sequence: 1,
    omittedRecords: 0,
    status: 'live',
    records: [],
    baseline: [],
    reset: 'initial',
    observedAt: NOW,
    expiresAt: NOW,
    pending: [],
    omittedPending: 0,
    selection: null,
    nativeSelection: null,
    state: 'idle',
    turn: null,
    ...overrides,
  };
}

export function makeEmptyTranscript(): ControlTranscriptResult {
  return {
    target: TARGET,
    version: '1',
    generatedAt: NOW,
    session: {
      name: 'agent-a',
      uuid: TARGET.threadId,
      rc: 'host-a:agent-a',
      dir: '/Users/user/work',
      machine: 'host-a',
    },
    source: {
      kind: 'claude',
      path: '/Users/user/work/t.jsonl',
      available: true,
      error: null,
    },
    cursor: { opaque: null, line: 0, byteOffset: null, mtimeMs: null },
    window: { firstLine: 1, lastLine: 0, reachedStart: true, earlierFiles: 0 },
    stats: { messages: 0, user: 0, assistant: 0, toolCalls: 0, thinking: 0 },
    messages: [],
  };
}

export function makeMessageReceipt(messageId: string) {
  return {
    messageId,
    origin: {
      ingress: 'cli' as const,
      actor: 'human' as const,
      assurance: 'application-attested' as const,
      application: {
        applicationId: 'stitchmux-terminal',
        channelId: 'attach',
        actor: 'human' as const,
        revision: 'r1',
        digest: 'd1',
      },
    },
    notification: 'conversation' as const,
    registrationGeneration: REG_1,
    accepted: true as const,
    duplicate: false,
    turnOptions: null,
  };
}

export function createMockTransport(
  overrides: Partial<NativeClientTransport> = {},
): NativeClientTransport {
  const unsupported = () => Promise.reject(new Error('unexpected mock call'));
  return {
    isRemote: false,
    target: TARGET,
    async *watchNative(_cursor, signal) {
      yield makeSnapshot();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    readNative: async () => makeSnapshot(),
    readTranscript: async () => makeEmptyTranscript(),
    sendMessage: async (i) => makeMessageReceipt(i.messageId),
    respondPending: async (i) => ({
      operationId: i.operationId,
      requestId: i.requestId,
      outcome: 'submitted',
    }),
    interruptTurn: async () => {},
    readSelection: unsupported,
    updateSelection: unsupported,
    listModels: unsupported,
    readPermission: unsupported,
    updatePermission: unsupported,
    compactContext: unsupported,
    checkIdle: unsupported,
    sleepSession: unsupported,
    wakeSession: async (i) => ({
      target: TARGET,
      registrationGeneration: i.registrationGeneration,
      operationId: i.operationId,
      state: 'awake',
      release: 'processReleased',
      nativeId: 'native-1',
      duplicate: false,
    }),
    setChatEnabled: unsupported,
    listCommands: async () => [],
    runCommand: unsupported,
    getSession: unsupported,
    close: async () => {},
    ...overrides,
  };
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error('Timed out waiting for expected TUI state');
    await Bun.sleep(15);
  }
}
