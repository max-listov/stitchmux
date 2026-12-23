import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProcessSandboxProbeResult } from 'stitchkit/agent-runtime/sandbox';
import { z } from 'zod';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { AgentKindSchema, AppNamespaceSchema } from '../chat/identitySchema.ts';
import { SessionProfileBindingSchema } from '../config/antigravityProfileSchema.ts';
import type { ResolvedControlLaunch } from '../config/launchRecipes.ts';
import {
  LaunchRecipeMetadataRecordSchema,
  ModelSelectionSchema,
} from '../config/launchSchema.ts';
import { type NativeForkSource, NativeForkSourceSchema } from '../context/fork.ts';
import { DelegationRecordSchema, DelegationRequestSchema } from '../delegation/schema.ts';
import {
  type ApplicationPolicyMetadata,
  ApplicationPolicyMetadataRecordSchema,
} from '../policy/reference.ts';
import { assertInferenceFreeCreate } from '../runtime/creation.ts';
import { hasNativeRuntime, type RuntimeMode } from '../runtime/modes.ts';
import {
  assertHostProcessSandboxAvailable,
  assertSandboxProbeAvailable,
  probeHostProcessSandbox,
} from '../runtime/processSandbox.ts';
import {
  mergeStricterResourceLimits,
  mergeStricterSandboxPolicy,
  type SandboxPolicy,
  SandboxPolicySchema,
  type SandboxUnixSocket,
  SandboxUnixSocketSchema,
  type SessionResourceLimits,
  SessionResourceLimitsSchema,
} from '../runtime/sandboxSchema.ts';
import { privateRuntimeDirectory } from '../runtime/store.ts';
import { loadPendingSessions } from '../session/pending.ts';
import { loadSessions } from '../session/registry.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../util/lock.ts';
import { refusals } from './schema/refusals.ts';
import type { ControlCreateSchema } from './schema/session.ts';

export type CreateInput = z.input<typeof ControlCreateSchema>;

export const CreateRowSchema = z
  .object({
    runtime: AgentKindSchema.optional(),
    requestId: z.uuid(),
    fingerprint: z.string().length(64),
    generation: z.uuid(),
    name: z.string(),
    workspace: z.string(),
    flags: z.array(z.string()),
    envFile: z.string().min(1).optional(),
    profile: SessionProfileBindingSchema.optional(),
    launchRecipe: LaunchRecipeMetadataRecordSchema.optional(),
    modelSelection: ModelSelectionSchema.optional(),
    initialization: z.literal('no-inference').optional(),
    applicationPolicy: ApplicationPolicyMetadataRecordSchema.optional(),
    delegation: DelegationRecordSchema.optional(),
    delegationRequest: DelegationRequestSchema.optional(),
    /** The execution mode the caller asked for, where the agent offers a choice. */
    mode: z.enum(['tui', 'native']).optional(),
    appNamespace: AppNamespaceSchema.optional(),
    sandbox: SandboxPolicySchema.optional(),
    sandboxUnixSockets: z.array(SandboxUnixSocketSchema).max(16).optional(),
    resourceLimits: SessionResourceLimitsSchema.optional(),
    forkSource: NativeForkSourceSchema.optional(),
    status: z.enum(['pending', 'complete', 'failed']),
    threadId: z.uuid().nullable(),
    error: z.string().max(512).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type CreateRow = z.infer<typeof CreateRowSchema>;

export type ForkAdmission = {
  source: NativeForkSource;
  launch: ResolvedControlLaunch & {
    applicationPolicy?: ApplicationPolicyMetadata;
    profile?: Session['profile'];
  };
};

export const MAX_CREATE_RECEIPTS = 256;
/** Idempotency retention window for settled create receipts (and orphaned pending rows). */
export const CREATE_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

const StoreSchema = z.array(CreateRowSchema).max(MAX_CREATE_RECEIPTS);

export const createReceiptsPath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'create-requests.json');

export const storeLockPath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'create-requests.lock');

export const requestLockPath = (m: Pick<MachineConfig, 'stateDir'>, requestId: string) =>
  join(
    m.stateDir,
    'control',
    `create-${createHash('sha256').update(requestId).digest('hex').slice(0, 24)}.lock`,
  );

const createSessionKey = (name: string, generation: string) => `${name}\0${generation}`;

function loadRawCreateReceipts(m: MachineConfig): CreateRow[] {
  const path = createReceiptsPath(m);
  if (!existsSync(path)) return [];
  try {
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 512 * 1024
    ) {
      throw new Error('unsafe create receipt store');
    }
    return StoreSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw refusals.errors.CORRUPT_STATE({
      message: 'Create receipt store is unavailable',
    });
  }
}

/**
 * Retain only receipts that still guard an active idempotency window:
 * - `complete`: only while the matching registered session still exists and `updatedAt` is within TTL;
 * - `failed`: only while `updatedAt` is within TTL;
 * - `pending`: while within TTL, or while its generation still has a pending/registered session.
 */
function pruneCreateReceipts(
  m: MachineConfig,
  rows: readonly CreateRow[],
  now = Date.now(),
): CreateRow[] {
  if (rows.length === 0) return [];
  let liveSessionKeys: Set<string> | null = null;
  const hasLiveSession = (row: CreateRow): boolean => {
    if (liveSessionKeys === null) {
      liveSessionKeys = new Set<string>();
      for (const session of loadSessions(m)) {
        if (session.registrationGeneration !== undefined) {
          liveSessionKeys.add(
            createSessionKey(session.name, session.registrationGeneration),
          );
        }
      }
    }
    return liveSessionKeys.has(createSessionKey(row.name, row.generation));
  };
  let pendingGenerations: Set<string> | null = null;
  const hasPendingGeneration = (generation: string): boolean => {
    if (pendingGenerations === null) {
      pendingGenerations = new Set(loadPendingSessions(m).map((item) => item.generation));
    }
    return pendingGenerations.has(generation);
  };
  return rows.filter((row) => {
    const updatedAtMs = Date.parse(row.updatedAt);
    const withinTtl =
      Number.isFinite(updatedAtMs) && now - updatedAtMs < CREATE_RECEIPT_TTL_MS;
    if (row.status === 'complete') {
      return withinTtl && hasLiveSession(row);
    }
    if (row.status === 'pending') {
      return withinTtl || hasLiveSession(row) || hasPendingGeneration(row.generation);
    }
    return withinTtl;
  });
}

/**
 * When the store is still at capacity after pruning expired/removed receipts, evict the oldest
 * `failed` receipt so failed attempts cannot starve live session creation. Live `pending` and
 * non-expired `complete` receipts for existing sessions are never evicted.
 */
export function evictFailedReceiptForCapacity(rows: readonly CreateRow[]): CreateRow[] {
  if (rows.length < MAX_CREATE_RECEIPTS) return [...rows];
  let oldestFailedIndex = -1;
  let oldestFailedAt = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined || row.status !== 'failed') continue;
    const at = Date.parse(row.updatedAt);
    const comparable = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
    if (comparable < oldestFailedAt) {
      oldestFailedAt = comparable;
      oldestFailedIndex = i;
    }
  }
  if (oldestFailedIndex < 0) return [...rows];
  return rows.filter((_, index) => index !== oldestFailedIndex);
}

export function loadCreateReceipts(m: MachineConfig, now = Date.now()): CreateRow[] {
  return pruneCreateReceipts(m, loadRawCreateReceipts(m), now);
}

export async function saveCreateReceipts(
  m: MachineConfig,
  rows: CreateRow[],
): Promise<void> {
  privateRuntimeDirectory(dirname(createReceiptsPath(m)));
  await atomicWrite(
    createReceiptsPath(m),
    JSON.stringify(StoreSchema.parse(rows)),
    0o600,
  );
}

/** Prune expired and orphaned receipts on disk; returns the number of removed rows. */
export async function pruneStoredCreateReceipts(
  m: MachineConfig,
  now = Date.now(),
  signal?: AbortSignal,
): Promise<number> {
  if (!existsSync(createReceiptsPath(m))) return 0;
  return withLock(
    storeLockPath(m),
    async () => {
      const raw = loadRawCreateReceipts(m);
      const kept = pruneCreateReceipts(m, raw, now);
      const removed = raw.length - kept.length;
      if (removed > 0) await saveCreateReceipts(m, kept);
      return removed;
    },
    'control create receipt',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

/** Remove receipts belonging to a deleted session registration (plus any other expired/orphaned rows). */
export async function clearCreateReceiptsForSession(
  m: MachineConfig,
  session: Pick<Session, 'name' | 'registrationGeneration'>,
  signal?: AbortSignal,
): Promise<number> {
  if (!existsSync(createReceiptsPath(m))) return 0;
  return withLock(
    storeLockPath(m),
    async () => {
      const raw = loadRawCreateReceipts(m);
      const kept = pruneCreateReceipts(m, raw).filter(
        (row) =>
          !(
            session.registrationGeneration !== undefined &&
            row.name === session.name &&
            row.generation === session.registrationGeneration
          ),
      );
      const removed = raw.length - kept.length;
      if (removed > 0) await saveCreateReceipts(m, kept);
      return removed;
    },
    'control create receipt',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

export async function updateCreateReceipt(
  m: MachineConfig,
  requestId: string,
  patch: Partial<Pick<CreateRow, 'status' | 'threadId' | 'error'>>,
): Promise<void> {
  await withLock(
    storeLockPath(m),
    async () => {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const updated = loadCreateReceipts(m, nowMs).map((item) =>
        item.requestId === requestId ? { ...item, ...patch, updatedAt: nowIso } : item,
      );
      await saveCreateReceipts(m, updated);
    },
    'control create receipt',
  );
}

export const fingerprint = (input: {
  name: string;
  workspace: string;
  flags: string[];
  envFile?: string;
  launchRecipe?: unknown;
}) => createHash('sha256').update(stableJson(input)).digest('hex');

export function normalizeWorkspace(path: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(path);
  } catch {
    throw refusals.errors.INVALID_WORKSPACE({ message: 'Workspace does not exist' });
  }
  const stat = lstatSync(resolved);
  if (!stat.isDirectory())
    throw refusals.errors.INVALID_WORKSPACE({ message: 'Workspace is not a directory' });
  return resolved;
}

export function matchingSession(m: MachineConfig, row: CreateRow): Session | null {
  return (
    loadSessions(m).find(
      (session) =>
        session.name === row.name && session.registrationGeneration === row.generation,
    ) ?? null
  );
}

/**
 * A create that already finished, by the id the caller retries with.
 *
 * The receipt is durable and settled, so answering from it does no work — which is what lets a retry
 * skip the per-request admission slot instead of being refused for concurrency. Measured on a live
 * consumer: the first attempt's answer was lost to a transport timeout while the session was
 * created anyway, and the two retries carrying the SAME request id came back BUSY — leaving a caller
 * that cannot tell "still running" from "already done", which is the one thing an idempotent retry
 * exists to tell it. `pending` deliberately does not qualify: two runs of one create are a race.
 */
export function settledCreateRequest(
  m: MachineConfig,
  requestId: string,
  now = Date.now(),
): boolean {
  return loadCreateReceipts(m, now).some(
    (row) => row.requestId === requestId && row.status === 'complete',
  );
}

/** Verify inference-free creation and Antigravity sandbox prerequisites before workspace discovery. */
export async function preflightCreateInference(input: {
  m: MachineConfig;
  agent: z.infer<typeof AgentKindSchema>;
  mode: RuntimeMode;
  initialization?: 'allow-inference' | 'no-inference' | undefined;
  delegation?: unknown;
  modelSelection?: { provider: string; model: string } | undefined;
  signal: AbortSignal;
}): Promise<ProcessSandboxProbeResult | undefined> {
  const needsProbe =
    input.agent === 'antigravity' &&
    (input.initialization === 'no-inference' || input.delegation !== undefined);
  const sandboxVerdict = needsProbe
    ? await probeHostProcessSandbox(input.m, { signal: input.signal })
    : undefined;
  if (
    input.agent === 'antigravity' &&
    input.delegation !== undefined &&
    sandboxVerdict !== undefined &&
    !sandboxVerdict.available
  ) {
    assertSandboxProbeAvailable(sandboxVerdict);
  }
  assertInferenceFreeCreate(
    {
      agent: input.agent,
      runtime: input.mode,
      initialization: input.initialization,
      delegation: input.delegation,
      modelSelection: input.modelSelection,
    },
    sandboxVerdict === undefined
      ? {}
      : { processSandboxAvailable: sandboxVerdict.available },
  );
  return sandboxVerdict;
}

/**
 * Resolve and preflight OS process sandbox and cgroup resource limits for `session.create`.
 * Fails closed with `SANDBOX_UNAVAILABLE` before any receipt or registry mutation occurs.
 */
export async function resolveCreateExecutionPolicy(input: {
  m: MachineConfig;
  agent: z.infer<typeof AgentKindSchema>;
  mode: RuntimeMode;
  delegated: boolean;
  recipeSandbox?: SandboxPolicy | undefined;
  recipeUnixSockets?: SandboxUnixSocket[] | undefined;
  recipeLimits?: SessionResourceLimits | undefined;
  grantSandbox?: SandboxPolicy | undefined;
  grantLimits?: SessionResourceLimits | undefined;
  parentSandbox?: SandboxPolicy | undefined;
  parentLimits?: SessionResourceLimits | undefined;
  preflightedSandbox?: ProcessSandboxProbeResult | undefined;
  signal: AbortSignal;
}): Promise<{
  sandbox?: SandboxPolicy;
  sandboxUnixSockets?: SandboxUnixSocket[];
  resourceLimits?: SessionResourceLimits;
  sandboxVerdict?: ProcessSandboxProbeResult;
}> {
  const delegatedSandbox: SandboxPolicy | undefined =
    input.agent === 'antigravity' && input.delegated ? 'workspace-readonly' : undefined;
  const sandbox = mergeStricterSandboxPolicy(
    mergeStricterSandboxPolicy(input.recipeSandbox, input.grantSandbox),
    mergeStricterSandboxPolicy(input.parentSandbox, delegatedSandbox),
  );
  const resourceLimits = mergeStricterResourceLimits(
    mergeStricterResourceLimits(input.recipeLimits, input.grantLimits),
    input.parentLimits,
  );
  const sandboxUnixSockets = input.recipeUnixSockets;
  const requiresSandbox = sandbox !== undefined;
  if (
    sandbox !== undefined &&
    (!hasNativeRuntime({ agent: input.agent, runtime: input.mode }) ||
      input.agent === 'custom')
  ) {
    throw refusals.errors.PRECONDITION_FAILED({
      message:
        input.agent === 'custom'
          ? 'OS process sandbox is not supported for the custom runtime'
          : 'OS process sandbox requires a native runtime',
    });
  }
  const sandboxVerdict = requiresSandbox
    ? input.preflightedSandbox !== undefined
      ? assertSandboxProbeAvailable(input.preflightedSandbox)
      : await assertHostProcessSandboxAvailable(input.m, { signal: input.signal })
    : input.preflightedSandbox;
  return {
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(sandboxUnixSockets === undefined ? {} : { sandboxUnixSockets }),
    ...(resourceLimits === undefined ? {} : { resourceLimits }),
    ...(sandboxVerdict === undefined ? {} : { sandboxVerdict }),
  };
}

/** Verify the promoted session matches every durable identity/policy field recorded in its receipt. */
export function assertCreateSessionMatchesReceipt(
  session: Session,
  row: CreateRow,
): void {
  if (
    session.initialization !== row.initialization ||
    session.agent !== (row.runtime ?? 'codex') ||
    session.dir !== row.workspace ||
    (row.threadId !== null && session.uuid !== row.threadId) ||
    stableJson(session.flags) !== stableJson(row.flags) ||
    stableJson(session.delegation ?? null) !== stableJson(row.delegation ?? null) ||
    session.envFile !== row.envFile ||
    stableJson(session.profile ?? null) !== stableJson(row.profile ?? null) ||
    stableJson(session.launchRecipe ?? null) !== stableJson(row.launchRecipe ?? null) ||
    stableJson(session.modelSelection ?? null) !==
      stableJson(row.modelSelection ?? null) ||
    session.appNamespace !== row.appNamespace ||
    session.sandbox !== row.sandbox ||
    stableJson(session.sandboxUnixSockets ?? null) !==
      stableJson(row.sandboxUnixSockets ?? null) ||
    stableJson(session.resourceLimits ?? null) !==
      stableJson(row.resourceLimits ?? null) ||
    stableJson(session.applicationPolicy ?? null) !==
      stableJson(row.applicationPolicy ?? null)
  ) {
    throw refusals.errors.CORRUPT_STATE({
      message: 'Managed create identity does not match its receipt',
    });
  }
}
