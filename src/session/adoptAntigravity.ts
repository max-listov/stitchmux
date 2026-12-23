import { statSync } from 'node:fs';
import { basename } from 'node:path';
import type { ProcessSandboxProbeResult } from 'stitchkit/agent-runtime/sandbox';
import { AppError } from 'stitchkit/contract';
import { z } from 'zod';
import { getAntigravityConversation } from '../agent/antigravity/conversationLookup.ts';
import {
  antigravityProfileDataDir,
  namedAntigravityProfiles,
  selectAntigravityProfile,
  verifyAntigravityProfile,
} from '../agent/antigravity/namedProfiles.ts';
import { getProvider } from '../agent/index.ts';
import { AppNamespaceSchema } from '../chat/identitySchema.ts';
import type { AntigravityProfileBinding } from '../config/antigravityProfileSchema.ts';
import { ProfileNameSchema } from '../config/claudeProfileSchema.ts';
import {
  discoverAntigravityOneAsync,
  resolveAntigravityProfileContexts,
} from '../external/antigravity.ts';
import {
  type AntigravityProfileContext,
  type AntigravityWriterInspection,
  inspectAntigravityThreadWritersAsync,
} from '../external/antigravityWriters.ts';
import { type ProcessSnapshot, processSnapshotAsync } from '../external/processes.ts';
import { nativeDriver } from '../runtime/driver.ts';
import {
  assertSandboxProbeAvailable,
  probeHostProcessSandbox,
} from '../runtime/processSandbox.ts';
import type { ExternalSession, MachineConfig, Session, WriterRuntime } from '../types.ts';
import { errnoCode } from '../util/errno.ts';
import { isOneOf } from '../util/oneOf.ts';
import {
  type CreateManagedInput,
  createNativeBootstrap,
  sleepWithSignal,
} from './create.ts';
import { loadPendingSessions } from './pending.ts';
import { loadSessions } from './registry.ts';
import { SessionSchema } from './schema.ts';

export type AdoptAntigravityErrorCode =
  | 'NOT_FOUND'
  | 'PRECONDITION_FAILED'
  | 'UNSUPPORTED'
  | 'PROFILE_UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'INVALID_WORKSPACE'
  | 'SANDBOX_UNAVAILABLE'
  | 'CREATE_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'AMBIGUOUS_PROFILE';

/** The refusals of a create that an adoption answers with as they are. */
const PASSED_ON: readonly AdoptAntigravityErrorCode[] = [
  'SANDBOX_UNAVAILABLE',
  'PROFILE_UNAVAILABLE',
  'INVALID_INPUT',
  'INVALID_WORKSPACE',
];

export interface AdoptAntigravityOptions {
  profile?: string | undefined;
  chatEnabled?: boolean | undefined;
  appNamespace?: string | undefined;
  sandbox?: Session['sandbox'] | undefined;
  resourceLimits?: Session['resourceLimits'] | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  allowAutoRename?: boolean | undefined;
}
export interface TakeoverAntigravityOptions extends AdoptAntigravityOptions {
  confirmWriterStartTime?: string | undefined;
  requireStartTimeMatch?: boolean | undefined;
}
export type AdoptAntigravityWriterInfo = {
  pid: number | null;
  kind: string;
  command?: string;
  startTime?: string | null;
  processGroup?: number | null;
};
export interface AdoptAntigravityResult {
  ok: boolean;
  session?: Session;
  terminatedPid?: number;
  code?: AdoptAntigravityErrorCode;
  error?: string;
  writers?: AdoptAntigravityWriterInfo[];
}
export interface TakeoverAntigravityDeps {
  discoverOne: typeof discoverAntigravityOneAsync;
  inspectWriters: typeof inspectAntigravityThreadWritersAsync;
  signalPid: (pid: number) => void;
  snapshot: (signal?: AbortSignal) => Promise<ProcessSnapshot[] | null>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  bootstrap: typeof createNativeBootstrap;
}
type PreparedAdopt = {
  threadId: string;
  item: ExternalSession;
  profileName: string;
  allProfiles: AntigravityProfileContext[];
  profileBinding: AntigravityProfileBinding;
  createInput: CreateManagedInput;
  sandboxProbe: ProcessSandboxProbeResult | undefined;
};

const TAKEOVER_WAIT_MS = 5_000;
const POST_EXIT_SETTLE_MS = 400;
const PRECOND_RE =
  /already exists|already managed|already being adopted|already claimed|already registered|active writer|writer ownership/;

const defaultDeps: TakeoverAntigravityDeps = {
  discoverOne: discoverAntigravityOneAsync,
  inspectWriters: inspectAntigravityThreadWritersAsync,
  signalPid: (pid) => process.kill(pid, 'SIGTERM'),
  snapshot: processSnapshotAsync,
  sleep: sleepWithSignal,
  now: Date.now,
  bootstrap: createNativeBootstrap,
};

type FailExtra = Partial<Pick<AdoptAntigravityResult, 'terminatedPid' | 'writers'>>;
const isAbort = (err: unknown, signal?: AbortSignal) =>
  Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'));
const fail = (
  code: AdoptAntigravityErrorCode,
  error: string,
  extra?: FailExtra,
): AdoptAntigravityResult => ({ ok: false, code, error, ...extra });
const pre = (error: string, extra?: FailExtra) =>
  fail('PRECONDITION_FAILED', error, extra);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const rtWriters = (rt: WriterRuntime | null): AdoptAntigravityWriterInfo[] =>
  rt
    ? [
        {
          pid: rt.pid,
          kind: rt.kind,
          startTime: rt.startTime,
          processGroup: rt.processGroup,
        },
      ]
    : [];
const inspWriters = (i: AntigravityWriterInspection): AdoptAntigravityWriterInfo[] =>
  i.holders.length === 0
    ? rtWriters(i.runtime)
    : i.holders.map(({ pid, command, startTime, processGroup }) => ({
        pid,
        kind: i.runtime?.kind ?? 'unknown',
        ...(command ? { command } : {}),
        startTime,
        processGroup,
      }));
const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

function resolveAdoptName(
  m: MachineConfig,
  dir: string,
  threadId: string,
  wantName: string | undefined,
  allowAutoRename: boolean,
): string | AdoptAntigravityResult {
  const takenNames = new Set([
    ...loadSessions(m).map((s) => s.name),
    ...loadPendingSessions(m).map((p) => p.session.name),
  ]);
  const suffixed = (b: string) => [4, 8, 12].map((l) => `${b}-${threadId.slice(0, l)}`);
  if (wantName !== undefined) {
    const p = SessionSchema.shape.name.safeParse(wantName);
    if (!p.success)
      return fail(
        'INVALID_INPUT',
        p.error.issues[0]?.message ?? `Invalid name '${wantName}'`,
      );
    if (!takenNames.has(wantName)) return wantName;
    const alt = allowAutoRename
      ? suffixed(wantName).find((c) => !takenNames.has(c))
      : undefined;
    return alt ?? pre(`Session name '${wantName}' already exists`);
  }
  const slug = basename(dir)
    .replace(/[|\s#:]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const base = `agy-${slug.slice(0, 48) || 'session'}`;
  const picked = [base, ...suffixed(base)].find(
    (c) => !takenNames.has(c) && SessionSchema.shape.name.safeParse(c).success,
  );
  return picked ?? pre(`Could not allocate a unique name for '${base}'`);
}

const classifyError = (error: unknown, signal?: AbortSignal): AdoptAntigravityResult => {
  if (isAbort(error, signal)) return fail('CANCELLED', 'Antigravity adoption cancelled');
  if (AppError.is(error) && isOneOf(PASSED_ON, error.code))
    return fail(error.code, error.message);
  const msg = errMsg(error);
  const lower = msg.toLowerCase();
  if (lower.includes('timed out')) return fail('TIMEOUT', msg);
  return PRECOND_RE.test(lower) ? pre(msg) : fail('CREATE_FAILED', msg);
};

function findOwnershipConflict(
  m: MachineConfig,
  id: string,
): AdoptAntigravityResult | null {
  const has = (v?: string) => v?.toLowerCase() === id;
  const s = loadSessions(m).find(
    (x) => x.agent === 'antigravity' && (has(x.uuid) || has(x.nativeSession?.id)),
  );
  if (s) return pre(`Already managed as '${s.name}'`);
  const p = loadPendingSessions(m).find(
    (x) =>
      x.session.agent === 'antigravity' &&
      ((x.operation.kind === 'adopt' && has(x.operation.sourceThreadId)) ||
        has(x.session.nativeSession?.id)),
  );
  return p ? pre(`Already adopting as '${p.session.name}'`) : null;
}

function validateCreateInput(input: CreateManagedInput): AdoptAntigravityResult | null {
  const parsed = SessionSchema.omit({ uuid: true }).safeParse({
    ...input,
    registeredAt: new Date().toISOString(),
  });
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  const at = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return fail('INVALID_INPUT', issue ? `${at}${issue.message}` : 'Invalid session input');
}

async function prepareAdopt(
  m: MachineConfig,
  rawId: string,
  wantName: string | undefined,
  opts: AdoptAntigravityOptions | undefined,
  deps: Pick<TakeoverAntigravityDeps, 'discoverOne' | 'inspectWriters'>,
): Promise<PreparedAdopt | AdoptAntigravityResult> {
  const sig = opts?.signal;
  if (sig?.aborted) return fail('CANCELLED', 'Antigravity adoption cancelled');
  const parsedId = z.uuid().safeParse(rawId.trim());
  if (!parsedId.success)
    return fail('INVALID_INPUT', `Invalid conversation UUID: ${rawId}`);
  const threadId = parsedId.data.toLowerCase();
  if (opts?.appNamespace && !AppNamespaceSchema.safeParse(opts.appNamespace).success)
    return fail('INVALID_INPUT', `Invalid appNamespace: ${opts.appNamespace}`);
  if (opts?.profile !== undefined && !ProfileNameSchema.safeParse(opts.profile).success)
    return fail('INVALID_INPUT', `Invalid profile: ${opts.profile}`);
  const conflict = findOwnershipConflict(m, threadId);
  if (conflict) return conflict;

  let stage: AdoptAntigravityErrorCode | null = null;
  try {
    stage = 'PROFILE_UNAVAILABLE';
    const wantProf = opts?.profile;
    if (
      wantProf !== undefined &&
      !namedAntigravityProfiles(m).some((p) => p.name === wantProf)
    )
      return fail('PROFILE_UNAVAILABLE', `Unknown Antigravity profile: ${wantProf}`);
    const { all: allProfiles, target: scope } = resolveAntigravityProfileContexts(
      m,
      wantProf,
    );
    stage = null;
    const item = await deps.discoverOne(m, threadId, { profile: wantProf, signal: sig });
    if (item === null) {
      for (const e of scope) {
        if (!getAntigravityConversation(e.dataDir, threadId)) continue;
        const c = await deps.inspectWriters(m, { ...e, threadId }, allProfiles, {
          signal: sig,
        });
        if (c.runtime?.kind === 'managed')
          return pre('Conversation held by a StitchMux supervisor', {
            writers: inspWriters(c),
          });
      }
      return fail('NOT_FOUND', `Antigravity conversation ${threadId} was not found`);
    }
    if (!item.profile)
      return fail('AMBIGUOUS_PROFILE', item.capabilities.reasons[0] ?? 'Pass --profile');
    if (item.origin === 'subagent')
      return fail('UNSUPPORTED', 'Subagents cannot be adopted directly');
    if (item.storage !== 'stored') return pre('No persisted transcript yet');
    if (!item.dir || !isDir(item.dir))
      return fail(
        'INVALID_WORKSPACE',
        item.dir ? `Invalid workspace: ${item.dir}` : 'Missing workspace',
      );
    const sessionName = resolveAdoptName(
      m,
      item.dir,
      threadId,
      wantName,
      opts?.allowAutoRename === true,
    );
    if (typeof sessionName !== 'string') return sessionName;
    stage = 'PROFILE_UNAVAILABLE';
    const binding = selectAntigravityProfile(m, item.profile);
    const createInput: CreateManagedInput = {
      name: sessionName,
      dir: item.dir,
      agent: 'antigravity',
      runtime: 'native',
      flags: [],
      router: false,
      profile: binding,
      chatEnabled: opts?.chatEnabled ?? true,
      ...(opts?.appNamespace !== undefined ? { appNamespace: opts.appNamespace } : {}),
      ...(opts?.sandbox !== undefined ? { sandbox: opts.sandbox } : {}),
      ...(opts?.resourceLimits !== undefined
        ? { resourceLimits: opts.resourceLimits }
        : {}),
    };
    const invalid = validateCreateInput(createInput);
    if (invalid) return invalid;
    verifyAntigravityProfile(m, binding);
    let sandboxProbe: ProcessSandboxProbeResult | undefined;
    if (opts?.sandbox !== undefined) {
      stage = 'SANDBOX_UNAVAILABLE';
      sandboxProbe = await probeHostProcessSandbox(m, sig ? { signal: sig } : {});
      assertSandboxProbeAvailable(sandboxProbe);
    }
    stage = 'PRECONDITION_FAILED';
    await nativeDriver({ agent: 'antigravity', runtime: 'native' })?.preflight(
      m,
      [],
      binding,
    );
    await getProvider('antigravity').preflight(m, binding);
    stage = null;
    return {
      threadId,
      item,
      profileName: item.profile,
      allProfiles,
      profileBinding: binding,
      createInput,
      sandboxProbe,
    };
  } catch (e) {
    if (isAbort(e, sig)) return fail('CANCELLED', 'Antigravity adoption cancelled');
    if (stage === null) return classifyError(e, sig);
    const msg = errMsg(e);
    return fail(
      stage === 'PRECONDITION_FAILED' && /auth|profile/i.test(msg)
        ? 'PROFILE_UNAVAILABLE'
        : stage,
      msg,
    );
  }
}

async function runBootstrap(
  m: MachineConfig,
  prep: PreparedAdopt,
  opts: AdoptAntigravityOptions | undefined,
  timeoutMs: number | undefined,
  deps: Pick<TakeoverAntigravityDeps, 'bootstrap'>,
  terminatedPid?: number,
): Promise<AdoptAntigravityResult> {
  const pidExtra = terminatedPid === undefined ? {} : { terminatedPid };
  try {
    const session = await deps.bootstrap(
      m,
      prep.createInput,
      { kind: 'adopt', sourceThreadId: prep.threadId },
      {
        preflighted: true,
        ...(prep.sandboxProbe ? { preflightedSandbox: prep.sandboxProbe } : {}),
        signal: opts?.signal,
        timeoutMs,
      },
    );
    return { ok: true, session, ...pidExtra };
  } catch (error) {
    return { ...classifyError(error, opts?.signal), ...pidExtra };
  }
}

/** Cold-adopt an external Antigravity conversation when no live writer holds it. */
export async function adoptAntigravityExternal(
  m: MachineConfig,
  threadId: string,
  wantName?: string,
  opts?: AdoptAntigravityOptions,
): Promise<AdoptAntigravityResult> {
  const prep = await prepareAdopt(m, threadId, wantName, opts, defaultDeps);
  if ('ok' in prep) return prep;
  const { writerEvidence: ev, writerRuntime: rt, capabilities: cap } = prep.item;
  if (ev === 'observed')
    return pre(`Live writer (${rt?.kind ?? 'unknown'}) holds thread`, {
      writers: rtWriters(rt),
    });
  if (ev !== 'none-observed' || !cap.attemptAdopt)
    return pre(cap.reasons[0] ?? 'Writer ownership unverified');
  return runBootstrap(m, prep, opts, opts?.timeoutMs, defaultDeps);
}

type VerifiedWriter = {
  pid: number;
  startTime: string;
  processGroup: number;
  writers: AdoptAntigravityWriterInfo[];
};
const sameWriter = (b: ExternalSession | null, t: VerifiedWriter): boolean =>
  b?.writerEvidence === 'observed' &&
  b.writerRuntime?.kind === 'dedicated-cli' &&
  b.writerRuntime.pid === t.pid &&
  b.writerRuntime.startTime === t.startTime &&
  b.writerRuntime.processGroup === t.processGroup;

function checkTarget(
  item: ExternalSession,
  confirmPid: number,
  opts: TakeoverAntigravityOptions | undefined,
): VerifiedWriter | AdoptAntigravityResult {
  const rt = item.writerRuntime;
  const writers = rtWriters(rt);
  if (item.writerEvidence !== 'observed')
    return pre(
      item.writerEvidence === 'none-observed' ? 'No live writer' : 'Writer unverified',
    );
  if (rt?.kind === 'self') return pre('Refusing self takeover', { writers });
  if (!item.capabilities.terminateAndAdopt || rt?.kind !== 'dedicated-cli')
    return pre('Writer is not a proven dedicated CLI', { writers });
  if (!rt.pid || !rt.startTime || !rt.processGroup)
    return pre('Writer identity is incomplete', { writers });
  if (rt.pid !== confirmPid)
    return pre(`Writer PID mismatch (expected ${rt.pid})`, { writers });
  if (opts?.requireStartTimeMatch && !opts.confirmWriterStartTime)
    return fail('INVALID_INPUT', 'confirmWriterStartTime is required', { writers });
  if (
    opts?.confirmWriterStartTime !== undefined &&
    rt.startTime !== opts.confirmWriterStartTime
  )
    return pre('Writer startTime mismatch (PID reuse)', { writers });
  return { pid: rt.pid, startTime: rt.startTime, processGroup: rt.processGroup, writers };
}

/** Injectable takeover implementation for deterministic PID-reuse and preflight-before-SIGTERM tests. */
export async function takeoverAntigravityExternalWithDeps(
  m: MachineConfig,
  threadId: string,
  confirmWriterPid: number,
  wantName: string | undefined,
  opts: TakeoverAntigravityOptions | undefined,
  deps: TakeoverAntigravityDeps,
): Promise<AdoptAntigravityResult> {
  const sig = opts?.signal;
  const deadline =
    opts?.timeoutMs !== undefined ? deps.now() + opts.timeoutMs : undefined;
  const rem = () =>
    deadline === undefined ? undefined : Math.max(0, deadline - deps.now());
  if (!Number.isInteger(confirmWriterPid) || confirmWriterPid <= 0)
    return fail('INVALID_INPUT', 'confirmWriterPid must be a positive integer');
  const prep = await prepareAdopt(m, threadId, wantName, opts, deps);
  if ('ok' in prep) return prep;
  const target = checkTarget(prep.item, confirmWriterPid, opts);
  if ('ok' in target) return target;
  const { pid, startTime, writers } = target;
  const extra = { terminatedPid: pid };
  let signaled = false;
  try {
    sig?.throwIfAborted();
    const fresh = await deps.discoverOne(m, prep.threadId, {
      profile: prep.profileName,
      signal: sig,
    });
    if (!sameWriter(fresh, target))
      return pre('Writer changed before takeover; nothing signaled', {
        writers: rtWriters(fresh?.writerRuntime ?? null),
      });
    try {
      deps.signalPid(pid);
    } catch (e) {
      if (errnoCode(e) !== 'ESRCH')
        return pre(`Failed to signal PID ${pid}: ${String(e)}`, { writers });
    }
    signaled = true;
    const exitEnd = deps.now() + Math.min(TAKEOVER_WAIT_MS, rem() ?? TAKEOVER_WAIT_MS);
    for (;;) {
      const rows = await deps.snapshot(sig).catch((e) => {
        if (isAbort(e, sig)) throw e;
        return null;
      });
      if (rows !== null && !rows.some((r) => r.pid === pid && r.startTime === startTime))
        break;
      sig?.throwIfAborted();
      if (deps.now() >= exitEnd)
        return fail('TIMEOUT', `Writer PID ${pid} did not exit after SIGTERM`, {
          ...extra,
          writers,
        });
      await deps.sleep(50, sig);
    }
    const settleEnd =
      deps.now() + Math.min(POST_EXIT_SETTLE_MS, rem() ?? POST_EXIT_SETTLE_MS);
    const pt = {
      profile: prep.profileName,
      dataDir: antigravityProfileDataDir(m, prep.profileBinding),
      threadId: prep.threadId,
    };
    let post: AntigravityWriterInspection;
    for (;;) {
      post = await deps.inspectWriters(m, pt, prep.allProfiles, { signal: sig });
      const dying =
        post.evidence === 'observed' &&
        post.holders.length === 1 &&
        post.holders[0]?.pid === pid;
      if (!dying || deps.now() >= settleEnd || sig?.aborted) break;
      await deps.sleep(50, sig);
    }
    sig?.throwIfAborted();
    if (post.evidence !== 'none-observed')
      return pre(
        post.evidence === 'unknown'
          ? 'Writer ownership unverified after SIGTERM'
          : 'Another writer active after SIGTERM',
        { ...extra, writers: inspWriters(post) },
      );
  } catch (e) {
    if (isAbort(e, sig)) {
      const msg = signaled
        ? 'Takeover cancelled after SIGTERM'
        : 'Takeover cancelled before signaling';
      return fail('CANCELLED', msg, signaled ? extra : undefined);
    }
    return { ...classifyError(e, sig), ...(signaled ? extra : {}) };
  }
  const left = rem();
  if (left !== undefined && left <= 0)
    return fail('TIMEOUT', 'Takeover timed out before bootstrap', extra);
  return runBootstrap(m, prep, opts, left, deps, pid);
}

/** Terminate a verified dedicated Antigravity CLI writer after full preflight, then adopt atomically. */
export const takeoverAntigravityExternal = (
  m: MachineConfig,
  id: string,
  pid: number,
  wantName?: string,
  opts?: TakeoverAntigravityOptions,
): Promise<AdoptAntigravityResult> =>
  takeoverAntigravityExternalWithDeps(m, id, pid, wantName, opts, defaultDeps);
