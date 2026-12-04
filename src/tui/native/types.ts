import type { z } from 'zod';
import type { ControlCommand } from '../../agent/claude/native/commandSchema.ts';
import type { LogRow } from '../../chat/feedSchema.ts';
import type { ManagedPeerSchema } from '../../chat/identitySchema.ts';
import { MachineConfigSchema } from '../../config/machineSchema.ts';
import type { ContentCursor, ContentKind } from '../../content/schema.ts';
import type { ToolObservation } from '../../content/toolSchema.ts';
import type { ControlContextOperationResultSchema } from '../../control/schema/context.ts';
import type { ControlRow } from '../../control/schema/core.ts';
import type { ControlMessageReceiptSchema } from '../../control/schema/message.ts';
import type { ControlModelCatalog } from '../../control/schema/model.ts';
import type {
  ControlNativeResponse,
  ControlNativeResponseReceipt,
  ControlNativeSnapshot,
  ControlNativeSnapshotSchema,
  ControlTranscriptResultSchema,
} from '../../control/schema/native.ts';
import type {
  ControlPermissionResultSchema,
  ControlRunCommandReceiptSchema,
} from '../../control/schema/runtimeOps.ts';
import type { SelectionResultSchema } from '../../control/schema/selection.ts';
import type { SessionChatResponse } from '../../control/schema/sessionChat.ts';
import type { RuntimeCapabilities } from '../../runtime/capabilities.ts';
import type {
  NativeContextUsage,
  NativeStateSchema,
  NativeTurn,
  PermissionMode,
  RuntimeBackgroundTask,
  RuntimePlan,
  RuntimeScheduleWait,
  RuntimeSubagent,
} from '../../runtime/projectionSchema.ts';
import type {
  AcceptedTurnOptions,
  NativeSelectionEvidence,
  NativeTurnOptions,
} from '../../runtime/selectionSchema.ts';
import type { IdleProof, SleepReceiptSchema } from '../../session/sleep/schema.ts';
import type { MachineConfig, TranscriptMessage } from '../../types.ts';

export type ManagedPeerTarget = z.output<typeof ManagedPeerSchema>;
export type NativeSessionState = z.infer<typeof NativeStateSchema>;
export type NativePendingItem = z.infer<typeof ControlNativeSnapshotSchema>['pending'][number];
export type NativePendingQuestion = NativePendingItem['questions'][number];
export type NativeApprovalDecision = NativePendingItem['decisions'][number];
export type ControlTranscriptResult = z.infer<typeof ControlTranscriptResultSchema>;

export type TerminalClientConfig = MachineConfig['terminalClient'];
export type TerminalClientRemoteOrigin = NonNullable<TerminalClientConfig['remoteOrigin']>;
export type DetailMode = TerminalClientConfig['detail'];

export const DEFAULT_TERMINAL_CLIENT_CONFIG: TerminalClientConfig =
  MachineConfigSchema.shape.terminalClient.parse(undefined);

export type NativeConnectionStatus =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'sleeping'
  | 'waking'
  | 'archived'
  | 'blocked'
  | 'error';

export interface NativeFailureInfo {
  readonly code: string | null;
  readonly message: string;
  readonly retryable: boolean;
}

export interface TranscriptReadInput {
  readonly tail?: number;
  readonly cursor?: number | null;
  readonly before?: number | null;
  readonly limit?: number | null;
  readonly textLimit?: number | null;
  readonly agent?: string | null;
}

export interface NativeClientTransport {
  readonly isRemote: boolean;
  readonly target: ManagedPeerTarget;
  watchNative(
    cursor: ContentCursor | null,
    signal: AbortSignal,
  ): AsyncIterable<ControlNativeSnapshot>;
  watchChatLog?: ((signal: AbortSignal) => AsyncIterable<LogRow>) | undefined;
  readNative(cursor: ContentCursor | null, signal?: AbortSignal): Promise<ControlNativeSnapshot>;
  readTranscript(
    input: TranscriptReadInput,
    signal?: AbortSignal,
  ): Promise<ControlTranscriptResult>;
  sendMessage(
    input: {
      messageId: string;
      body: string;
      registrationGeneration?: string;
      defer?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof ControlMessageReceiptSchema>>;
  respondPending(
    input: ControlNativeResponse,
    signal?: AbortSignal,
  ): Promise<ControlNativeResponseReceipt>;
  interruptTurn(input: { generation: string; turnId: string }, signal?: AbortSignal): Promise<void>;
  readSelection(
    registrationGeneration: string,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof SelectionResultSchema>>;
  updateSelection(
    input: {
      registrationGeneration: string;
      operationId: string;
      expectedRevision: number;
      options: NativeTurnOptions;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof SelectionResultSchema>>;
  listModels(signal?: AbortSignal): Promise<ControlModelCatalog>;
  readPermission(
    registrationGeneration: string,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof ControlPermissionResultSchema>>;
  updatePermission(
    input: {
      registrationGeneration: string;
      operationId: string;
      expectedMode: PermissionMode;
      mode: PermissionMode;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof ControlPermissionResultSchema>>;
  compactContext(
    input: {
      registrationGeneration: string;
      generation: string;
      operationId: string;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof ControlContextOperationResultSchema>>;
  checkIdle(registrationGeneration: string, signal?: AbortSignal): Promise<IdleProof>;
  sleepSession(
    input: {
      registrationGeneration: string;
      operationId: string;
      revision: string;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof SleepReceiptSchema>>;
  wakeSession(
    input: {
      registrationGeneration: string;
      operationId: string;
    },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof SleepReceiptSchema>>;
  setChatEnabled(enabled: boolean | null, signal?: AbortSignal): Promise<SessionChatResponse>;
  listCommands(signal?: AbortSignal): Promise<ControlCommand[]>;
  runCommand(
    input: { command: string; args?: string; operationId: string },
    signal?: AbortSignal,
  ): Promise<z.infer<typeof ControlRunCommandReceiptSchema>>;
  getSession(signal?: AbortSignal): Promise<ControlRow>;
  close(): Promise<void>;
}

export interface LiveContentItem {
  readonly key: string;
  readonly turnId: string | null;
  readonly itemId: string;
  readonly kind: ContentKind;
  readonly revision: number;
  readonly text: string;
  readonly offsetBytes: number;
  readonly endBytes: number;
  readonly totalBytes: number;
  readonly omittedBytes: number;
  readonly prefixKnown: boolean;
  readonly complete: boolean;
  readonly status: string | null;
  readonly tool: ToolObservation | null;
  readonly sequence: number;
  readonly at: string;
}

export interface MessageBadge {
  readonly kind:
    | 'you'
    | 'human'
    | 'session-letter'
    | 'routed-input'
    | 'harness'
    | 'keys'
    | 'unverifiable';
  readonly label: string;
  readonly detail?: string | undefined;
  readonly task?: string | undefined;
}

export interface OptimisticMessage {
  readonly messageId: string;
  readonly body: string;
  readonly at: string;
  readonly source: 'local-send' | 'chat-log';
  readonly badge: MessageBadge;
}

export interface SystemNotice {
  readonly id: string;
  readonly at: string;
  readonly text: string;
  readonly level: 'info' | 'warn' | 'error';
}

export type TimelineEntry =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly badge: MessageBadge;
      readonly text: string;
      readonly at: string | null;
    }
  | {
      readonly kind: 'assistant';
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly truncatedPrefix: boolean;
      readonly at: string | null;
    }
  | {
      readonly kind: 'reasoning';
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly collapsed: boolean;
      readonly at: string | null;
    }
  | {
      readonly kind: 'tool';
      readonly id: string;
      readonly callId: string | null;
      readonly name: string;
      readonly title: string | null;
      readonly summary: string | null;
      readonly lifecycle: ToolObservation['lifecycle'];
      readonly outcome: ToolObservation['outcome'];
      readonly exitCode: number | null;
      readonly input: string | null;
      readonly output: string | null;
      readonly locations: readonly string[];
      readonly at: string | null;
    }
  | {
      readonly kind: 'notice';
      readonly id: string;
      readonly level: SystemNotice['level'];
      readonly text: string;
      readonly at: string;
    };

export interface VisualLine {
  readonly key: string;
  readonly kind:
    | 'spacer'
    | 'user-header'
    | 'user-body'
    | 'assistant-body'
    | 'reasoning-header'
    | 'reasoning-body'
    | 'tool-header'
    | 'tool-detail'
    | 'notice';
  readonly text: string;
  readonly color?: string | undefined;
  readonly dim?: boolean | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly isMarkdown?: boolean | undefined;
  readonly streaming?: boolean | undefined;
}

export interface RemoteFailureVerdict {
  readonly retryable: boolean;
  readonly code: string;
  readonly status: number;
  readonly message: string;
}

export interface StreamEndVerdict {
  readonly reconnect: boolean;
  readonly retryable: boolean;
  readonly code: string | null;
  readonly status: number;
  readonly message: string;
}

export interface NativeClientState {
  readonly target: ManagedPeerTarget;
  readonly isRemote: boolean;
  readonly registrationGeneration: string | null;
  readonly generation: string | null;
  readonly sequence: number;
  readonly connectionStatus: NativeConnectionStatus;
  readonly failure: NativeFailureInfo | null;
  readonly sessionState: NativeSessionState;
  readonly turn: NativeTurn | null;
  readonly chatEnabled: boolean | null;
  readonly contextUsage: NativeContextUsage | null;
  readonly permissionMode: PermissionMode | null;
  readonly selection: AcceptedTurnOptions | null;
  readonly nativeSelection: NativeSelectionEvidence | null;
  readonly driverCapabilities: RuntimeCapabilities | null;
  readonly plan: RuntimePlan | null;
  readonly subagents: readonly RuntimeSubagent[];
  readonly backgroundTasks: readonly RuntimeBackgroundTask[];
  readonly scheduledWaits: readonly RuntimeScheduleWait[];
  readonly pending: readonly NativePendingItem[];
  readonly omittedPending: number;
  readonly pendingRefreshNonce: number;
  readonly liveItems: ReadonlyMap<string, LiveContentItem>;
  readonly liveItemOrder: readonly string[];
  readonly terminalTurns: ReadonlyMap<string, number | null>;
  readonly transcriptMessages: readonly TranscriptMessage[];
  readonly transcriptLoaded: boolean;
  readonly transcriptCursorLine: number | null;
  readonly transcriptSupported: boolean;
  readonly needsTranscriptRefresh: boolean;
  readonly optimisticMessages: readonly OptimisticMessage[];
  readonly notices: readonly SystemNotice[];
  readonly detail: DetailMode;
  readonly showReasoning: boolean;
  readonly showPlan: boolean;
}
