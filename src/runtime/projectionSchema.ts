import { z } from 'zod';
import { ApplicationPolicyEvidenceSchema } from '../policy/reference.ts';
import { RuntimeAppliedProfileSchema } from '../policy/runtimeProfile.ts';
import { clipUtf8, redactInlineSecrets, utf8ByteLength } from '../util/redactText.ts';
import { PermissionScopeSchema } from './permissionScope.ts';
import { PlanLimitsSchema } from './planLimitsSchema.ts';
import { NativeSelectionEvidenceSchema } from './selectionSchema.ts';

export const NATIVE_RUNTIME_TTL_MS = 5_000;
/**
 * Bounded grace window past `expiresAt` during which an alive, connected runtime process whose
 * heartbeat briefly lagged under host CPU load reports `unknown` instead of terminal `blocked`.
 */
export const NATIVE_RUNTIME_EXPIRED_GRACE_MS = 30_000;
/**
 * Bounded startup grace window from a live session host's `startedAt` during which a booting native
 * supervisor whose new driver has not yet published its first live `status.json` reports `starting`
 * rather than `unknown` (even when a stale `status.json` from a dead prior run sits on disk).
 */
export const NATIVE_RUNTIME_STARTUP_GRACE_MS = 30_000;
export const NATIVE_RUNTIME_MAX_BYTES = 128 * 1024;
export const NATIVE_RUNTIME_MAX_EVENTS = 128;
export const NATIVE_RUNTIME_MAX_NATIVE_ITEMS = 128;

export const NativeStateSchema = z.enum([
  'working',
  'compacting',
  'idle',
  'waiting-approval',
  'waiting-input',
  'unknown',
]);
export type NativeState = z.infer<typeof NativeStateSchema>;
export const TurnWakeupReasonSchema = z.enum(['timer', 'background-task', 'subagent', 'unknown']);
export type TurnWakeupReason = z.infer<typeof TurnWakeupReasonSchema>;

/** Pre-ready startup lifecycle phase observed while a managed native runtime boots or resumes. */
export const NativeStartupPhaseSchema = z.enum([
  'spawning',
  'initializing',
  'connecting',
  'resuming',
  'ready',
]);
export type NativeStartupPhase = z.infer<typeof NativeStartupPhaseSchema>;

/** Two-stage stop state reported after an interrupt has been sent to an active native turn. */
export const NativeStopStateSchema = z.enum(['stopping', 'unresponsive']);
export type NativeStopState = z.infer<typeof NativeStopStateSchema>;

/** Structured usage/quota/validation limit reported by a native runtime when a turn is blocked. */
export const NativeUsageLimitSchema = z.object({
  reason: z.string().min(1).max(512),
  resetsAt: z.iso.datetime().nullable().optional(),
  validationUrl: z.url().max(1_024).nullable().optional(),
});
export type NativeUsageLimit = z.infer<typeof NativeUsageLimitSchema>;

/** Whether a native conversation's upstream history can be reused or must start fresh. */
export const NativeThreadDispositionSchema = z.enum(['reusable', 'broken']);
export type NativeThreadDisposition = z.infer<typeof NativeThreadDispositionSchema>;

export const NATIVE_TURN_ERROR_MAX_BYTES = 1_024;

export const NativeTurnErrorCodeSchema = z.enum([
  'rate_limit',
  'auth_required',
  'restart_recommended',
  'stale_turn',
  'runtime_error',
]);
export type NativeTurnErrorCode = z.infer<typeof NativeTurnErrorCodeSchema>;

/** Structured reason a native turn failed, carried on the turn and its terminal content record. */
export const NativeTurnErrorSchema = z.object({
  code: NativeTurnErrorCodeSchema,
  message: z
    .string()
    .min(1)
    .max(NATIVE_TURN_ERROR_MAX_BYTES)
    .refine(
      (value) => utf8ByteLength(value) <= NATIVE_TURN_ERROR_MAX_BYTES,
      `Turn error message exceeds ${NATIVE_TURN_ERROR_MAX_BYTES} UTF-8 bytes`,
    ),
});
export type NativeTurnError = z.infer<typeof NativeTurnErrorSchema>;

export function makeNativeTurnError(code: NativeTurnErrorCode, message: string): NativeTurnError {
  const cleaned = redactInlineSecrets(message)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  const safe = cleaned.length > 0 ? cleaned : 'Turn failed';
  return {
    code,
    message: clipUtf8(safe, NATIVE_TURN_ERROR_MAX_BYTES, true).text,
  };
}

export function nativeTurnErrorFromExecutorKind(
  kind: 'authRequired' | 'rateLimited' | 'restartRecommended' | 'staleTurn',
  message: string,
): NativeTurnError {
  const code: NativeTurnErrorCode =
    kind === 'rateLimited'
      ? 'rate_limit'
      : kind === 'authRequired'
        ? 'auth_required'
        : kind === 'staleTurn'
          ? 'stale_turn'
          : 'restart_recommended';
  return makeNativeTurnError(code, message);
}

export const NativeTurnSchema = z.object({
  id: z.string().min(1).max(256),
  status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']),
  startedAt: z.iso.datetime().nullable(),
  /** Owner-confirmed ledger `messageId` that started this turn (or its parent turn); absent for bootstrap and autonomous turns. */
  messageId: z.uuid().optional(),
  autonomous: z.boolean().optional(),
  wakeupReason: TurnWakeupReasonSchema.optional(),
  error: NativeTurnErrorSchema.optional(),
});
/** Turn summary stored inside `events[]` ring entries — omits `error` so 128 ticks stay bounded. */
export const NativeEventTurnSchema = NativeTurnSchema.omit({ error: true });
export type NativeEventTurn = z.infer<typeof NativeEventTurnSchema>;

export function nativeEventTurn(turn: NativeTurn | null): NativeEventTurn | null {
  if (turn === null) return null;
  const { error: _omitted, ...summary } = turn;
  return summary;
}

export const NativeEventSchema = z.object({
  sequence: z.number().int().positive(),
  at: z.iso.datetime(),
  kind: z.enum(['state', 'turn-start', 'turn-end', 'unavailable']),
  state: NativeStateSchema,
  turn: NativeEventTurnSchema.nullable(),
});
export const NativeUsageSchema = z.object({
  totalTokens: z.number().int().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  cacheCreationInputTokens: z.number().int().nonnegative().nullable().optional(),
  outputTokens: z.number().int().nonnegative().nullable(),
  reasoningOutputTokens: z.number().int().nonnegative().nullable(),
});
export type NativeUsage = z.infer<typeof NativeUsageSchema>;
export const NativeItemSchema = z.object({
  sequence: z.number().int().positive(),
  at: z.iso.datetime(),
  kind: z.enum([
    'user',
    'assistant',
    'reasoning',
    'tool',
    'approval',
    'input',
    'usage',
    'terminal',
  ]),
  stage: z.enum(['started', 'completed', 'updated', 'requested', 'submitted', 'resolved']),
  nativeId: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256).nullable(),
  requestId: z.string().min(1).max(256).nullable(),
  status: z.string().max(64).nullable(),
  text: z.string().max(8_192).nullable(),
  tool: z.string().max(128).nullable(),
  usage: NativeUsageSchema.nullable(),
  error: NativeTurnErrorSchema.optional(),
});
const NativeQuestionSchema = z.object({
  id: z.string().min(1).max(256),
  header: z.string().max(256),
  question: z.string().max(2_048),
  isOther: z.boolean(),
  isSecret: z.boolean(),
  options: z
    .array(
      z.object({
        label: z.string().max(256),
        description: z.string().max(1_024),
        value: z.string().min(1).max(256).optional(),
      }),
    )
    .max(32)
    .nullable(),
  multiple: z.boolean().optional(),
});
export const NativePendingRequestSchema = z.object({
  requestId: z.string().min(1).max(256),
  rpcId: z.union([z.number(), z.string()]),
  kind: z.enum(['approval', 'input']),
  /**
   * What the runtime is asking permission for.
   *
   * `tool` exists because the two original values describe the two things one runtime happened to
   * ask about. A permission request for a network fetch, a subagent task or an MCP tool is neither
   * a command nor a file, and without a name for it such a request has nowhere to land — it would
   * arrive as a blocking question the projection cannot classify.
   */
  approvalKind: z.enum(['command', 'file', 'tool']).nullable(),
  turnId: z.string().min(1).max(256),
  itemId: z.string().min(1).max(256),
  reason: z.string().max(2_048).nullable(),
  scope: PermissionScopeSchema.nullable().default(null),
  decisions: z.array(z.enum(['accept', 'acceptForSession', 'decline', 'cancel'])).max(4),
  // Four, because that is what a runtime is allowed to ask. A cap of three made a legal
  // four-question request unrepresentable: the snapshot would fail to parse while the runtime sat
  // blocked on a callback nobody could answer, and the session would strand with no reason given.
  questions: z.array(NativeQuestionSchema).max(4),
  requestedAt: z.iso.datetime(),
  /** Optional security or safety warning surfaced by the runtime alongside a permission prompt. */
  warning: z.string().max(1_024).nullable().optional(),
});
/**
 * How much a turn may do without asking. The set is the runtime's, not this project's invention.
 */
export const PermissionModeSchema = z.enum(['default', 'plan', 'acceptEdits', 'bypassPermissions']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/**
 * How full the conversation's context window is, as the runtime measures it.
 *
 * `limitTokens` is the window a turn is actually judged against and `rawLimitTokens` is the model's
 * own; they differ when a compaction policy sets a smaller one, and a reader shown only a percentage
 * cannot tell which it was against. Both are carried so the number is interpretable.
 */
export const NativeContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  limitTokens: z.number().int().positive(),
  rawLimitTokens: z.number().int().positive(),
  percent: z.number().min(0).max(100),
  window: z.enum(['model-limit', 'compaction-window']),
  observedAt: z.iso.datetime(),
});
export type NativeContextUsage = z.infer<typeof NativeContextUsageSchema>;

/**
 * Raw `apiProvider` label reported by Claude Code (`claude auth status` / Agent SDK) for direct
 * claude.ai accounts. Kept internal to Claude adapters and normalized to `'claude'` before reaching
 * any StitchMux contract.
 */
export const CLAUDE_FIRST_PARTY_API_PROVIDER = 'firstParty';

/**
 * Normalize an account provider value to its public vendor name.
 * Maps Claude's raw internal `apiProvider` (`firstParty`) to `'claude'`, clips to 64 characters,
 * and treats empty/whitespace values as `null`.
 */
export function normalizeAccountProvider(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0) return null;
  const clipped = trimmed.slice(0, 64);
  return clipped === CLAUDE_FIRST_PARTY_API_PROVIDER ? 'claude' : clipped;
}

/** Public account provider value: refuses Claude's raw `firstParty` internal label. */
export const AccountProviderValueSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value !== CLAUDE_FIRST_PARTY_API_PROVIDER, {
    message: 'account provider must use vendor name "claude", not raw "firstParty"',
  });

/**
 * Which account a session runs on, and what it has spent on it.
 *
 * An identity, never a credential: no token, key, or the name of the place one came from reaches
 * this — knowing WHERE a credential lives is a step toward it and answers nothing about who is
 * spending. The label is what a person recognises the account by; a fleet of many sessions is read
 * by grouping on it, which is the whole reason it exists.
 *
 * `provider` stays a plain string on read for a one-release rolling window so already-running
 * native supervisors written by the previous build do not fail snapshot parsing; readers normalize
 * via `normalizeNativeAccount` / `normalizeAccountProvider`.
 */
export const NativeAccountSchema = z.object({
  label: z.string().min(1).max(256).nullable(),
  organization: z.string().max(256).nullable(),
  subscription: z.string().max(128).nullable(),
  provider: z.string().max(64).nullable(),
});
export type NativeAccount = z.infer<typeof NativeAccountSchema>;

/** Normalize a `NativeAccount`'s provider field on read (mapping legacy `firstParty` to `claude`). */
export function normalizeNativeAccount(account: NativeAccount | null): NativeAccount | null {
  if (account === null) return null;
  const provider = normalizeAccountProvider(account.provider);
  return provider === account.provider ? account : { ...account, provider };
}

/** Cumulative spend the runtime reports for this conversation. Null when it reports none. */
export const NativeSpendSchema = z.object({
  totalCostUsd: z.number().nonnegative().nullable(),
  observedAt: z.iso.datetime(),
});

/**
 * One MCP server of a session, as its runtime reports it.
 *
 * The server's own configuration is deliberately absent — a URL, a header or a token belongs to the
 * host that wrote it and has no business travelling in a status projection. `error` IS carried: it
 * is the runtime's own sentence about a server that failed, and without it a failed server is
 * undiagnosable, which is the whole reason a status exists.
 */
export const NativeMcpServerSchema = z.object({
  name: z.string().min(1).max(128),
  status: z.enum(['connected', 'failed', 'needs-auth', 'pending', 'disabled', 'unknown']),
  scope: z.string().max(64).nullable(),
  /** How many tools it contributes. Null when it is not connected and therefore contributes none. */
  tools: z.number().int().nonnegative().nullable(),
  error: z.string().max(512).nullable(),
});
export type NativeMcpServer = z.infer<typeof NativeMcpServerSchema>;

export const PlanStepStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'failed',
]);
export type PlanStepStatus = z.infer<typeof PlanStepStatusSchema>;

export const PlanStepSchema = z.object({
  title: z.string().min(1).max(256),
  status: PlanStepStatusSchema,
});
export type PlanStep = z.infer<typeof PlanStepSchema>;

/** Read-only checklist reported by a runtime (e.g. `update_steps` or ACP `plan`). */
export const RuntimePlanSchema = z.object({
  steps: z.array(PlanStepSchema).max(32),
  updatedAt: z.iso.datetime().optional(),
});
export type RuntimePlan = z.infer<typeof RuntimePlanSchema>;

export const RuntimeSubagentStateSchema = z.enum(['working', 'idle', 'killed', 'unknown']);
export type RuntimeSubagentState = z.infer<typeof RuntimeSubagentStateSchema>;

/** Measured context window fill of a child subagent, absent/null when unmeasured. */
export const RuntimeSubagentContextSchema = z.object({
  usedTokens: z.number().int().nonnegative(),
  limitTokens: z.number().int().positive(),
});
export type RuntimeSubagentContext = z.infer<typeof RuntimeSubagentContextSchema>;

export const RuntimeSubagentActiveStepKindSchema = z.enum([
  'thinking',
  'tool',
  'responding',
  'waiting',
]);
export type RuntimeSubagentActiveStepKind = z.infer<typeof RuntimeSubagentActiveStepKindSchema>;

/** Short description of the step a working subagent is currently executing. */
export const RuntimeSubagentActiveStepSchema = z.object({
  kind: RuntimeSubagentActiveStepKindSchema,
  toolName: z.string().min(1).max(128).nullable(),
  summary: z.string().min(1).max(256).nullable(),
});
export type RuntimeSubagentActiveStep = z.infer<typeof RuntimeSubagentActiveStepSchema>;

/**
 * One child conversation spawned inside a runtime that owns its subagents (such as Antigravity).
 * `directInput: false` states honestly that the child lives inside the parent process and accepts
 * coordination only through the parent rather than direct user prompts.
 */
export const RuntimeSubagentSchema = z.object({
  conversationId: z.uuid(),
  parentSessionId: z.uuid(),
  role: z.string().min(1).max(256).nullable(),
  typeName: z.string().min(1).max(128).nullable(),
  agentName: z.string().min(1).max(128).nullable(),
  state: RuntimeSubagentStateSchema,
  stepCount: z.number().int().nonnegative().nullable(),
  nestingDepth: z.number().int().nonnegative().nullable(),
  directInput: z.literal(false),
  context: RuntimeSubagentContextSchema.nullable().optional(),
  activeStep: RuntimeSubagentActiveStepSchema.nullable().optional(),
  updatedAt: z.iso.datetime().nullable().optional(),
});
export type RuntimeSubagent = z.infer<typeof RuntimeSubagentSchema>;

export const RuntimeBackgroundTaskStateSchema = z.enum(['running', 'exited', 'stopped', 'unknown']);
export type RuntimeBackgroundTaskState = z.infer<typeof RuntimeBackgroundTaskStateSchema>;

/** Background shell command or daemon launched by a runtime that outlives its originating tool call. */
export const RuntimeBackgroundTaskSchema = z.object({
  callId: z.string().min(1).max(256),
  taskId: z.string().min(1).max(256).nullable(),
  command: z.string().min(1).max(1_024),
  cwd: z.string().min(1).max(1_024).nullable(),
  isDaemon: z.boolean(),
  startedAt: z.iso.datetime(),
  state: RuntimeBackgroundTaskStateSchema,
  endedAt: z.iso.datetime().nullable(),
  exitCode: z.number().int().nullable(),
  outputPath: z.string().max(1_024).nullable(),
  outputPreview: z.string().max(2_048).nullable(),
  pid: z.number().int().positive().nullable(),
});
export type RuntimeBackgroundTask = z.infer<typeof RuntimeBackgroundTaskSchema>;

export const RuntimeScheduleWaitStateSchema = z.enum(['waiting', 'fired', 'cancelled']);
export type RuntimeScheduleWaitState = z.infer<typeof RuntimeScheduleWaitStateSchema>;

/** Scheduled timer or recurring wait opened by the runtime between turns. */
export const RuntimeScheduleWaitSchema = z.object({
  callId: z.string().min(1).max(256),
  prompt: z.string().max(1_024).nullable(),
  durationSeconds: z.number().int().positive().nullable(),
  cronExpression: z.string().max(128).nullable(),
  startedAt: z.iso.datetime(),
  expectedAt: z.iso.datetime().nullable(),
  state: RuntimeScheduleWaitStateSchema,
  firedAt: z.iso.datetime().nullable(),
});
export type RuntimeScheduleWait = z.infer<typeof RuntimeScheduleWaitSchema>;

export const NativeSnapshotSchema = z
  .object({
    protocol: z.literal(1),
    provider: z.enum(['codex', 'opencode', 'custom', 'claude', 'antigravity']),
    machine: z.string().min(1).max(128),
    session: z.string().min(1).max(256),
    threadId: z.uuid(),
    generation: z.uuid(),
    sequence: z.number().int().nonnegative(),
    pid: z.number().int().positive(),
    providerPid: z.number().int().positive(),
    version: z.string().max(64),
    connected: z.boolean(),
    state: NativeStateSchema,
    reason: z.string().max(256).nullable(),
    observedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    turn: NativeTurnSchema.nullable(),
    events: z.array(NativeEventSchema).max(NATIVE_RUNTIME_MAX_EVENTS),
    nativeSequence: z.number().int().nonnegative().default(0),
    nativeItems: z.array(NativeItemSchema).max(NATIVE_RUNTIME_MAX_NATIVE_ITEMS).default([]),
    pendingRequests: z.array(NativePendingRequestSchema).max(16).default([]),
    applicationPolicy: ApplicationPolicyEvidenceSchema.optional(),
    nativeProfile: RuntimeAppliedProfileSchema.optional(),
    nativeSelection: NativeSelectionEvidenceSchema.nullable().default(null),
    /**
     * The permission mode the next turn will run under, as the runtime reports it.
     *
     * Published rather than assumed: the mode is what decides whether a turn may write files, and a
     * reader that has to infer it from the launch configuration is reading the mode a session
     * STARTED in, not the one it is in. Absent on runtimes that do not report one.
     */
    permissionMode: PermissionModeSchema.optional(),
    /**
     * Absent until the runtime has been asked once — a session that has taken no turn has nothing
     * measured, and a zero would read as an empty window rather than as an unasked question.
     */
    contextUsage: NativeContextUsageSchema.optional(),
    /** Absent on runtimes that do not name an account, which is not the same as having none. */
    account: NativeAccountSchema.optional(),
    /**
     * How much of the plan the ACCOUNT has used, as the runtime reports it.
     *
     * Absent means this build never asked; the three answers a runtime can give — a filled window,
     * no plan limit at all, and does-not-publish — are inside the projection, because collapsing
     * any of them into absence tells an operator the plan is fine when it may be exhausted.
     */
    planLimits: PlanLimitsSchema.optional(),
    spend: NativeSpendSchema.optional(),
    /**
     * Whether this session is keeping file checkpoints. Published because a rewind is only possible
     * where they exist, and a caller told "no checkpoints" after the fact learns it too late.
     */
    fileCheckpoints: z.boolean().optional(),
    /** Absent on runtimes that do not report their MCP servers; empty means it reported none. */
    mcpServers: z.array(NativeMcpServerSchema).max(64).optional(),
    /** Latest task checklist reported by the runtime; absent on runtimes that do not publish one. */
    plan: RuntimePlanSchema.nullable().optional(),
    /** Child subagents spawned by this session, observed read-only from runtime state. */
    subagents: z.array(RuntimeSubagentSchema).max(32).optional(),
    /** Background commands/daemons started by this runtime that may outlive a single turn. */
    backgroundTasks: z.array(RuntimeBackgroundTaskSchema).max(32).optional(),
    /** Timers and scheduled waits opened by this runtime between turns. */
    scheduledWaits: z.array(RuntimeScheduleWaitSchema).max(32).optional(),
    /** Startup phase observed while booting/resuming, transitioning to `'ready'` once live. */
    startupPhase: NativeStartupPhaseSchema.optional(),
    /** Two-stage stop state after an interrupt is sent to a running turn. */
    stopState: NativeStopStateSchema.optional(),
    /** Active quota/rate-limit/verification barrier reported by the runtime. */
    usageLimit: NativeUsageLimitSchema.nullable().optional(),
    /** Whether the native thread's upstream history remains reusable or is broken. */
    threadDisposition: NativeThreadDispositionSchema.optional(),
  })
  .strict();
export type NativeSnapshot = z.infer<typeof NativeSnapshotSchema>;
export type NativeTurn = z.infer<typeof NativeTurnSchema>;
export type NativeItem = z.infer<typeof NativeItemSchema>;
export type NativePendingRequest = z.infer<typeof NativePendingRequestSchema>;
