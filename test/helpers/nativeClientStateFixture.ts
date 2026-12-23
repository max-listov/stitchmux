import type { Key } from 'ink';
import type { ContentRecord } from '../../src/content/schema.ts';
import type { ControlNativeSnapshot } from '../../src/control/schema/native.ts';
import { type ConversationEntry, storedEntries } from '../../src/conversation/entries.ts';
import type { RuntimeCapabilities } from '../../src/runtime/capabilities.ts';
import type { SlashCommandContext } from '../../src/tui/native/commands.ts';
import {
  storedMessages,
  unstoredEntries,
  withoutReasoning,
} from '../../src/tui/native/timeline.ts';
import type {
  ControlTranscriptResult,
  ManagedPeerTarget,
  NativeClientState,
  NativeClientTransport,
  NativePendingItem,
} from '../../src/tui/native/types.ts';
import type { TranscriptMessage } from '../../src/types.ts';
import { utf8ByteLength } from '../../src/util/redactText.ts';

export const TARGET: ManagedPeerTarget = {
  kind: 'managed',
  source: 'stitchmux',
  machine: 'host-a',
  session: 'agent-a',
  agent: 'claude',
  threadId: '00000000-0000-4000-8000-000000000001',
};

export const REMOTE_TARGET: ManagedPeerTarget = {
  kind: 'managed',
  source: 'stitchmux',
  machine: 'host-b',
  session: 'agent-b',
  agent: 'codex',
  threadId: '00000000-0000-4000-8000-000000000002',
};

export const REG_1 = '00000000-0000-4000-8000-000000000011';
export const REG_C = '00000000-0000-4000-8000-000000000012';
export const REG_O = '00000000-0000-4000-8000-000000000013';
export const GEN_1 = '00000000-0000-4000-8000-000000000021';
export const GEN_REMOTE = '00000000-0000-4000-8000-000000000022';
export const SUB_ID = '12345678-1234-4123-8123-123456789abc';
export const MSG_UUID_1 = '11111111-1111-4111-8111-111111111111';
export const MSG_UUID_2 = '22222222-2222-4222-8222-222222222222';
export const MSG_UUID_3 = '33333333-3333-4333-8333-333333333333';
export const IDLE_REV = 'a'.repeat(64);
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

export function makeRecord(overrides: Partial<ContentRecord>): ContentRecord {
  const text = overrides.text === undefined ? '' : overrides.text;
  const offsetBytes = overrides.offsetBytes ?? 0;
  const totalBytes = overrides.totalBytes ?? offsetBytes + utf8ByteLength(text ?? '');
  return {
    sequence: 1,
    at: NOW,
    turnId: 'turn-1',
    itemId: 'item-1',
    kind: 'assistant',
    operation: 'append',
    revision: 1,
    text,
    offsetBytes,
    totalBytes,
    omittedBytes: 0,
    prefixKnown: true,
    complete: false,
    status: null,
    tool: null,
    ...overrides,
  };
}

export function makeTerminalRecord(
  overrides: Partial<ContentRecord> = {},
): ContentRecord {
  return makeRecord({
    kind: 'terminal',
    operation: 'lifecycle',
    text: null,
    complete: true,
    status: 'completed',
    ...overrides,
  });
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
    reset: null,
    observedAt: NOW,
    expiresAt: NOW,
    pending: [],
    omittedPending: 0,
    selection: null,
    nativeSelection: null,
    ...overrides,
  };
}

export function makePendingApproval(requestId = 'req-1'): NativePendingItem {
  return {
    requestId,
    kind: 'approval',
    approvalKind: 'command',
    turnId: 'turn-1',
    itemId: 'item-p',
    reason: 'Run build script',
    decisions: ['accept', 'decline'],
    scope: null,
    questions: [],
    requestedAt: NOW,
  };
}

export function makeTranscriptMsg(
  overrides: Partial<TranscriptMessage> & Pick<TranscriptMessage, 'id' | 'role' | 'kind'>,
): TranscriptMessage {
  return {
    seq: 1,
    createdAt: NOW,
    text: null,
    title: null,
    toolName: null,
    toolCallId: null,
    status: null,
    rawType: null,
    done: true,
    result: null,
    input: null,
    image: null,
    usage: null,
    resultText: null,
    doneAt: null,
    agent: null,
    ...overrides,
  };
}

export function makeAssistantMsg(id: string, text: string): TranscriptMessage {
  return makeTranscriptMsg({ id, role: 'assistant', kind: 'message', text });
}

export function makeTranscript(
  messages: ControlTranscriptResult['messages'],
  line: number | null = messages.length,
): ControlTranscriptResult {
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
    cursor: { opaque: null, line, byteOffset: null, mtimeMs: null },
    window: { firstLine: 1, lastLine: line ?? 0, reachedStart: true, earlierFiles: 0 },
    stats: {
      messages: messages.length,
      user: 0,
      assistant: 0,
      toolCalls: 0,
      thinking: 0,
    },
    messages,
  };
}

export function fullCapabilities(
  runtime: ManagedPeerTarget['agent'] = 'claude',
): RuntimeCapabilities {
  return {
    runtime,
    structured: true,
    creation: {
      noInference: true,
      inference: 'deferred',
      reason: 'native-rollout-requires-bootstrap',
    },
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: true,
    nativeStream: true,
    interrupt: true,
    resume: true,
    imageInput: true,
    imageMaxBytes: 8 * 1024 * 1024,
    selectionDefaults: true,
    turnOptions: true,
    turnSteering: true,
    history: true,
    fork: true,
    compaction: true,
    rollback: false,
    applicationPolicy: true,
    commandCatalog: true,
    permissionModes: true,
    fileCheckpoints: false,
    mcpControl: false,
    subagents: { observe: true, transcript: true, directInput: false },
  };
}

export function createMockTransport(
  overrides: Partial<NativeClientTransport> = {},
): NativeClientTransport {
  const unsupported = () => Promise.reject(new Error('unexpected mock call'));
  return {
    isRemote: false,
    target: TARGET,
    async *watchNative() {
      /* noop */
    },
    readNative: unsupported,
    readTranscript: () => Promise.resolve(makeTranscript([])),
    sendMessage: unsupported,
    respondPending: unsupported,
    interruptTurn: () => Promise.resolve(),
    readSelection: unsupported,
    updateSelection: unsupported,
    listModels: unsupported,
    readPermission: unsupported,
    updatePermission: unsupported,
    compactContext: unsupported,
    checkIdle: unsupported,
    sleepSession: unsupported,
    wakeSession: unsupported,
    setChatEnabled: unsupported,
    listCommands: () => Promise.resolve([]),
    runCommand: unsupported,
    getSession: unsupported,
    close: () => Promise.resolve(),
    ...overrides,
  };
}

export function makeCmdContext(
  state: NativeClientState,
  transport: NativeClientTransport,
  nativeCommands: SlashCommandContext['nativeCommands'] = [],
) {
  const notices: Array<{ text: string; level: string }> = [];
  let didSleep = false;
  let didWake = false;
  const ctx: SlashCommandContext = {
    transport,
    state,
    nativeCommands,
    actions: {
      detach: () => {},
      addNotice: (text, level = 'info') => notices.push({ text, level }),
      setDetail: () => {},
      setShowReasoning: () => {},
      togglePlan: () => {},
      onWakeRequested: () => {
        didWake = true;
      },
      onSlept: () => {
        didSleep = true;
      },
      onSelectionUpdated: () => {},
      onPermissionUpdated: () => {},
      onChatUpdated: () => {},
      setCompacting: () => {},
    },
  };
  return { ctx, notices, slept: () => didSleep, woke: () => didWake };
}

/** What the client's screen is built from: the stored conversation, then what is not stored yet. */
export function shownEntries(state: NativeClientState): readonly ConversationEntry[] {
  const stored = storedEntries(storedMessages(state));
  const entries = [...stored.entries, ...unstoredEntries(state, stored)];
  return state.showReasoning ? entries : withoutReasoning(entries);
}
