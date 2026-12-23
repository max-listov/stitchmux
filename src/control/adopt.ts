import { AppError } from 'stitchkit/contract';
import { z } from 'zod';
import { managedPeer } from '../chat/identity.ts';
import { ChatPrincipalSchema } from '../chat/identitySchema.ts';
import { chatEnabledFor } from '../config/chat.ts';
import {
  discoverAntigravityAsync,
  discoverAntigravityOneAsync,
} from '../external/antigravity.ts';
import { discoverClaude } from '../external/claude.ts';
import { discoverCodex } from '../external/codex.ts';
import { recordRuntimeDiagnostic } from '../runtime/diagnostics.ts';
import { assertHostProcessSandboxAvailable } from '../runtime/processSandbox.ts';
import {
  adoptCodexExternal,
  adoptSession,
  findTranscript,
  forkAdopt,
  forkCodexExternal,
  LiveWritersError,
  takeoverCodexExternal,
} from '../session/adopt.ts';
import {
  type AdoptAntigravityErrorCode,
  type AdoptAntigravityOptions,
  adoptAntigravityExternal,
  takeoverAntigravityExternal,
} from '../session/adoptAntigravity.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import type { ChatPrincipal, ExternalSession, MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import {
  assertProfileAllowedForGrant,
  assertWorkspaceAllowedForGrant,
  profileAllowedForGrant,
  requireActiveAppGrant,
  resolveAppNamespaceForCreate,
  resolveGrantExecutionPolicy,
} from './grants/policy.ts';
import type { AppGrantRecord } from './grants/schema.ts';
import { effectiveMachineConfig } from './host/profileConfig.ts';
import {
  EXTERNAL_DISCOVER_MAX_BYTES,
  EXTERNAL_DISCOVER_MAX_ROWS,
  type ExternalAdoptMode,
  type ExternalAdoptReceipt,
  ExternalAdoptReceiptSchema,
  type ExternalAdoptRequest,
  ExternalAdoptRequestSchema,
  type ExternalDiscoverProvider,
  type ExternalDiscoverRequest,
  ExternalDiscoverRequestSchema,
  type ExternalDiscoverResult,
  ExternalDiscoverResultSchema,
  type ExternalDiscoverRow,
  ExternalDiscoverRowSchema,
} from './schema/externalAdopt.ts';
import { type RefusalCode, refusals } from './schema/refusals.ts';

export interface ExternalControlDependencies {
  currentMachine?: () => MachineConfig;
  discoverAntigravity?: typeof discoverAntigravityAsync;
  discoverAntigravityOne?: typeof discoverAntigravityOneAsync;
  adoptAntigravity?: typeof adoptAntigravityExternal;
  takeoverAntigravity?: typeof takeoverAntigravityExternal;
  assertSandboxAvailable?: typeof assertHostProcessSandboxAvailable;
  discoverCodex?: (m: MachineConfig) => ExternalSession[];
  discoverClaude?: (m: MachineConfig) => ExternalSession[];
  adoptCodex?: typeof adoptCodexExternal;
  forkCodex?: typeof forkCodexExternal;
  takeoverCodex?: typeof takeoverCodexExternal;
  adoptClaude?: typeof adoptSession;
  forkClaude?: typeof forkAdopt;
  findClaudeTranscript?: typeof findTranscript;
}

const ALL_PROVIDERS: readonly ExternalDiscoverProvider[] = [
  'antigravity',
  'codex',
  'claude',
];
const refuse = refusals.errors;

const AG_ERRORS: Record<AdoptAntigravityErrorCode, readonly [RefusalCode, string]> = {
  NOT_FOUND: ['NOT_FOUND', 'External session is unavailable'],
  PRECONDITION_FAILED: ['PRECONDITION_FAILED', 'External session cannot be adopted now'],
  AMBIGUOUS_PROFILE: [
    'PRECONDITION_FAILED',
    'External thread exists in multiple profiles; specify profile explicitly',
  ],
  UNSUPPORTED: ['UNSUPPORTED', 'This adopt mode is unsupported for Antigravity'],
  PROFILE_UNAVAILABLE: [
    'PROFILE_UNAVAILABLE',
    'Antigravity profile is unavailable on this host',
  ],
  INVALID_INPUT: ['INVALID_INPUT', 'Invalid external adopt parameters'],
  INVALID_WORKSPACE: ['INVALID_WORKSPACE', 'External session workspace is unavailable'],
  SANDBOX_UNAVAILABLE: [
    'SANDBOX_UNAVAILABLE',
    'Required OS process sandbox is unavailable',
  ],
  CREATE_FAILED: ['CREATE_FAILED', 'External Antigravity session could not be adopted'],
  TIMEOUT: ['TIMEOUT', 'External session adoption timed out'],
  CANCELLED: ['CANCELLED', 'External session adoption was cancelled'],
};

/** Fail-closed caller gate shared by `external.discover` and `external.adopt`. */
function resolveExternalCaller(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal,
  operation: 'external.discover' | 'external.adopt',
): { caller: ChatPrincipal; grant: AppGrantRecord | null } {
  const caller = ChatPrincipalSchema.parse(principal);
  if (caller.kind === 'service') return { caller, grant: null };
  if (caller.kind !== 'app-grant') {
    throw refuse.FORBIDDEN({
      message: 'External session operations require a service or App Grant caller',
    });
  }
  const grant = requireActiveAppGrant(m, caller);
  if (grant === null)
    throw refuse.UNAUTHORIZED({ message: 'App grant is revoked or expired' });
  if (!grant.operations.includes(operation)) {
    throw refuse.FORBIDDEN({ message: `App grant does not allow ${operation}` });
  }
  return { caller, grant };
}

function workspaceAllowedForGrant(grant: AppGrantRecord, dir: string | null): boolean {
  if (dir === null) return false;
  try {
    assertWorkspaceAllowedForGrant(grant, dir);
    return true;
  } catch {
    return false;
  }
}

function requireTakeoverConfirmation(
  input: Pick<ExternalAdoptRequest, 'confirmWriterPid' | 'confirmWriterStartTime'>,
): { pid: number; startTime: string } {
  if (input.confirmWriterPid === undefined || input.confirmWriterStartTime === undefined)
    throw refuse.INVALID_INPUT({
      message: 'takeover mode requires confirmWriterPid and confirmWriterStartTime',
    });
  return { pid: input.confirmWriterPid, startTime: input.confirmWriterStartTime };
}

/** Build one typed adoption receipt shared by `external.adopt` and CLI `--json`. */
export function buildAdoptReceipt(
  m: MachineConfig,
  session: Session,
  meta: {
    provider: ExternalDiscoverProvider;
    threadId: string;
    mode: ExternalAdoptMode;
    terminatedPid: number | null;
    profile?: string | undefined;
  },
): ExternalAdoptReceipt {
  return ExternalAdoptReceiptSchema.parse({
    session: {
      target: managedPeer(m.rcPrefix, session),
      workspace: session.dir,
      registrationGeneration: session.registrationGeneration ?? null,
      ...(session.nativeSession === undefined
        ? {}
        : { nativeSession: session.nativeSession }),
      ...(session.appNamespace === undefined
        ? {}
        : { appNamespace: session.appNamespace }),
      ...(session.sandbox === undefined ? {} : { sandbox: session.sandbox }),
      ...(session.resourceLimits === undefined
        ? {}
        : { resourceLimits: session.resourceLimits }),
    },
    provider: meta.provider,
    threadId: meta.threadId,
    ...(meta.profile === undefined ? {} : { profile: meta.profile }),
    mode: meta.mode,
    terminatedPid: meta.terminatedPid,
    chatEnabled: chatEnabledFor(session, m),
  });
}

function mapUnexpectedAdoptError(error: unknown): Error {
  if (AppError.is(error)) return error;
  if (error instanceof LiveWritersError)
    return refuse.PRECONDITION_FAILED({ message: 'External session has a live writer' });
  if (error instanceof Error && error.name === 'AbortError')
    return refuse.CANCELLED({ message: 'External session adoption was cancelled' });
  if (error instanceof Error && error.name === 'TimeoutError')
    return refuse.TIMEOUT({ message: 'External session adoption timed out' });
  return refuse.CREATE_FAILED({ message: 'External session could not be adopted' });
}

function boundDiscoverRows(
  machine: string,
  allowed: readonly ExternalSession[],
  limit: number,
): ExternalDiscoverResult {
  const observedAt = new Date().toISOString();
  const maxRows = Math.min(limit, EXTERNAL_DISCOVER_MAX_ROWS);
  const sessions: ExternalDiscoverRow[] = [];
  let omitted = 0;
  const empty = {
    machine,
    observedAt,
    truncated: false,
    omitted: allowed.length,
    sessions: [],
  };
  let bytes = Buffer.byteLength(JSON.stringify(empty), 'utf8');
  let capped = false;
  for (const ext of allowed) {
    if (
      ext.provider !== 'antigravity' &&
      ext.provider !== 'codex' &&
      ext.provider !== 'claude'
    )
      continue;
    if (capped || sessions.length >= maxRows) {
      omitted++;
      continue;
    }
    const updatedAt =
      ext.lastActivityMs !== null && Number.isFinite(ext.lastActivityMs)
        ? new Date(ext.lastActivityMs).toISOString()
        : null;
    const { key, provider, host, threadId, dir, storage, origin } = ext;
    const { writerEvidence, writerRuntime, capabilities } = ext;
    const row = ExternalDiscoverRowSchema.parse({
      key,
      provider,
      host,
      threadId,
      ...(ext.profile === undefined ? {} : { profile: ext.profile }),
      dir,
      title: ext.title ?? null,
      updatedAt,
      storage,
      origin,
      writerEvidence,
      writerRuntime,
      capabilities,
    });
    const rowBytes =
      Buffer.byteLength(JSON.stringify(row), 'utf8') + (sessions.length > 0 ? 1 : 0);
    if (bytes + rowBytes > EXTERNAL_DISCOVER_MAX_BYTES) {
      capped = true;
      omitted++;
      continue;
    }
    bytes += rowBytes;
    sessions.push(row);
  }
  const result = { machine, observedAt, truncated: omitted > 0, omitted, sessions };
  return ExternalDiscoverResultSchema.parse(result);
}

/** Explicitly discover external sessions on this host, independent of `m.externalInventory`. */
export async function discoverExternalControl(
  m: MachineConfig,
  rawInput: ExternalDiscoverRequest,
  principal: ChatPrincipal,
  signal?: AbortSignal,
  deps: ExternalControlDependencies = {},
): Promise<ExternalDiscoverResult> {
  const input = ExternalDiscoverRequestSchema.parse(rawInput);
  const effectiveM = effectiveMachineConfig(m, deps.currentMachine);
  const { grant } = resolveExternalCaller(effectiveM, principal, 'external.discover');
  if (signal?.aborted)
    throw refuse.CANCELLED({ message: 'External discovery was cancelled' });

  const requested = input.provider !== undefined ? [input.provider] : ALL_PROVIDERS;
  const providers =
    grant !== null && input.profile !== undefined
      ? requested.filter((p) =>
          profileAllowedForGrant(effectiveM, grant, p, input.profile),
        )
      : requested;

  const rawRows: ExternalSession[] = [];
  if (providers.includes('antigravity')) {
    rawRows.push(
      ...(await (deps.discoverAntigravity ?? discoverAntigravityAsync)(effectiveM, {
        ...(signal === undefined ? {} : { signal }),
        ...(input.profile === undefined ? {} : { profile: input.profile }),
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      })),
    );
  }
  if (signal?.aborted)
    throw refuse.CANCELLED({ message: 'External discovery was cancelled' });
  if (providers.includes('codex'))
    rawRows.push(...(deps.discoverCodex ?? discoverCodex)(effectiveM));
  if (providers.includes('claude'))
    rawRows.push(...(deps.discoverClaude ?? discoverClaude)(effectiveM));

  const wantedThread = input.threadId?.toLowerCase();
  const allowed = rawRows
    .filter((ext) => {
      if (input.provider !== undefined && ext.provider !== input.provider) return false;
      if (wantedThread !== undefined && ext.threadId.toLowerCase() !== wantedThread)
        return false;
      if (input.profile !== undefined) {
        const extProfile =
          ext.provider === 'antigravity' ? ext.profile : (ext.profile ?? 'default');
        if (extProfile !== input.profile) return false;
      }
      if (grant === null) return true;
      if (ext.provider === 'antigravity' && ext.profile === undefined) return false;
      return (
        profileAllowedForGrant(
          effectiveM,
          grant,
          ext.provider,
          ext.profile ?? 'default',
        ) && workspaceAllowedForGrant(grant, ext.dir)
      );
    })
    .sort(
      (a, b) =>
        (b.lastActivityMs ?? -1) - (a.lastActivityMs ?? -1) ||
        a.provider.localeCompare(b.provider) ||
        a.threadId.localeCompare(b.threadId),
    );
  return boundDiscoverRows(effectiveM.rcPrefix, allowed, input.limit);
}

async function adoptAntigravityControl(
  m: MachineConfig,
  input: z.output<typeof ExternalAdoptRequestSchema>,
  scope: {
    threadId: string;
    caller: ChatPrincipal;
    grant: AppGrantRecord | null;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  deps: ExternalControlDependencies,
): Promise<{ session: Session; receipt: ExternalAdoptReceipt }> {
  const { threadId, caller, grant, signal, timeoutMs } = scope;
  if (input.mode === 'fork')
    throw refuse.UNSUPPORTED({
      message: 'Antigravity does not support non-conflicting conversation fork',
    });
  const grantPolicy = resolveGrantExecutionPolicy(m, caller);
  let profile = input.profile;
  let appNamespace: string | undefined;

  if (grant !== null) {
    if (profile !== undefined)
      assertProfileAllowedForGrant(m, grant, 'antigravity', profile);
    const discoverOne = deps.discoverAntigravityOne ?? discoverAntigravityOneAsync;
    const candidate = await discoverOne(m, threadId, {
      ...(signal === undefined ? {} : { signal }),
      ...(profile === undefined ? {} : { profile }),
    });
    if (
      candidate === null ||
      candidate.dir === null ||
      candidate.profile === undefined ||
      !profileAllowedForGrant(m, grant, 'antigravity', candidate.profile) ||
      !workspaceAllowedForGrant(grant, candidate.dir)
    )
      throw refuse.NOT_FOUND({ message: 'External session is unavailable' });
    profile = profile ?? candidate.profile;
    appNamespace = resolveAppNamespaceForCreate(
      m,
      caller,
      undefined,
      candidate.dir,
      'antigravity',
      profile,
    );
    if (grantPolicy.sandbox !== undefined) {
      const checkSandbox =
        deps.assertSandboxAvailable ?? assertHostProcessSandboxAvailable;
      await checkSandbox(m, signal === undefined ? {} : { signal });
    }
  }

  const { sandbox, resourceLimits } = grantPolicy;
  const opts: AdoptAntigravityOptions = {
    ...(profile === undefined ? {} : { profile }),
    chatEnabled: input.chatEnabled ?? true,
    ...(appNamespace === undefined ? {} : { appNamespace }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(resourceLimits === undefined ? {} : { resourceLimits }),
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    allowAutoRename: input.name === undefined,
  };

  let result: Awaited<ReturnType<typeof adoptAntigravityExternal>>;
  if (input.mode === 'takeover') {
    const { pid, startTime } = requireTakeoverConfirmation(input);
    const run = deps.takeoverAntigravity ?? takeoverAntigravityExternal;
    result = await run(m, threadId, pid, input.name, {
      ...opts,
      confirmWriterStartTime: startTime,
      requireStartTimeMatch: true,
    });
  } else {
    const run = deps.adoptAntigravity ?? adoptAntigravityExternal;
    result = await run(m, threadId, input.name, opts);
  }

  if (!result.ok || result.session === undefined) {
    const rawDetail = result.error ?? result.code ?? 'external antigravity adopt failed';
    await recordRuntimeDiagnostic(m, null, 'external-adopt-antigravity', rawDetail);
    log.error({
      msg: 'external antigravity adopt refused',
      mode: input.mode,
      code: result.code ?? 'CREATE_FAILED',
      writers: result.writers?.length ?? 0,
      error: rawDetail,
    });
    const [refusalCode, message] =
      (result.code !== undefined ? AG_ERRORS[result.code] : undefined) ??
      AG_ERRORS.CREATE_FAILED;
    throw refuse[refusalCode]({ message });
  }

  return {
    session: result.session,
    receipt: buildAdoptReceipt(m, result.session, {
      provider: 'antigravity',
      threadId,
      mode: input.mode,
      terminatedPid: result.terminatedPid ?? null,
      profile: result.session.profile?.name ?? profile ?? 'default',
    }),
  };
}

async function adoptCodexOrClaude(
  m: MachineConfig,
  input: z.output<typeof ExternalAdoptRequestSchema>,
  threadId: string,
  deps: ExternalControlDependencies,
): Promise<{ managedName: string; terminatedPid: number | null }> {
  if (input.provider === 'codex') {
    if (input.mode === 'takeover') {
      const { pid, startTime } = requireTakeoverConfirmation(input);
      const current = (deps.discoverCodex ?? discoverCodex)(m).find(
        (r) => r.threadId === threadId,
      );
      if (!current)
        throw refuse.NOT_FOUND({ message: 'External session is unavailable' });
      if (
        current.writerRuntime?.pid !== pid ||
        current.writerRuntime?.startTime !== startTime
      ) {
        throw refuse.PRECONDITION_FAILED({
          message: 'External Codex writer identity changed',
        });
      }
      const run = deps.takeoverCodex ?? takeoverCodexExternal;
      return { managedName: await run(m, threadId, pid, input.name), terminatedPid: pid };
    }
    const run =
      input.mode === 'fork'
        ? (deps.forkCodex ?? forkCodexExternal)
        : (deps.adoptCodex ?? adoptCodexExternal);
    return { managedName: await run(m, threadId, input.name), terminatedPid: null };
  }
  if (input.mode === 'takeover')
    throw refuse.UNSUPPORTED({
      message: 'Control API takeover is unavailable for Claude',
    });
  const transcript = (deps.findClaudeTranscript ?? findTranscript)(m, threadId);
  if (transcript === null)
    throw refuse.NOT_FOUND({ message: 'External session is unavailable' });
  const managedName =
    input.mode === 'fork'
      ? await (deps.forkClaude ?? forkAdopt)(m, threadId, input.name)
      : await (deps.adoptClaude ?? adoptSession)(m, transcript.dir, threadId, input.name);
  return { managedName, terminatedPid: null };
}

/** Adopt an external session into StitchMux over the control plane (host-local). */
export async function adoptExternalControl(
  m: MachineConfig,
  rawInput: ExternalAdoptRequest,
  principal: ChatPrincipal,
  signal?: AbortSignal,
  timeoutMs?: number,
  deps: ExternalControlDependencies = {},
): Promise<{ session: Session; receipt: ExternalAdoptReceipt }> {
  const input = ExternalAdoptRequestSchema.parse(rawInput);
  const effectiveM = effectiveMachineConfig(m, deps.currentMachine);
  const { caller, grant } = resolveExternalCaller(
    effectiveM,
    principal,
    'external.adopt',
  );
  if (signal?.aborted)
    throw refuse.CANCELLED({ message: 'External session adoption cancelled' });
  const parsedThreadId = z.uuid().safeParse(input.threadId);
  if (!parsedThreadId.success)
    throw refuse.INVALID_INPUT({ message: 'External threadId must be a valid UUID' });

  try {
    if (input.provider === 'antigravity') {
      return await adoptAntigravityControl(
        effectiveM,
        input,
        {
          threadId: parsedThreadId.data.toLowerCase(),
          caller,
          grant,
          ...(signal === undefined ? {} : { signal }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        deps,
      );
    }
    if (grant !== null)
      throw refuse.UNSUPPORTED({
        message: 'App Grant adoption is supported for Antigravity only',
      });
    if (input.profile !== undefined && input.profile !== 'default')
      throw refuse.UNSUPPORTED({
        message: `Named profiles are unsupported for ${input.provider}`,
      });
    if (input.chatEnabled !== undefined)
      throw refuse.UNSUPPORTED({
        message: 'chatEnabled override is for Antigravity adopt only',
      });
    const id = parsedThreadId.data;
    const { managedName, terminatedPid } = await adoptCodexOrClaude(
      effectiveM,
      input,
      id,
      deps,
    );
    const session = findSession(loadSessions(effectiveM), managedName);
    if (!session)
      throw refuse.CREATE_FAILED({ message: 'Adopted session missing from registry' });
    return {
      session,
      receipt: buildAdoptReceipt(effectiveM, session, {
        provider: input.provider,
        threadId: id,
        mode: input.mode,
        terminatedPid,
      }),
    };
  } catch (error) {
    if (AppError.is(error)) throw error;
    await recordRuntimeDiagnostic(
      effectiveM,
      null,
      `external-adopt-${input.provider}`,
      error,
    );
    log.error({
      msg: 'external adopt failed',
      provider: input.provider,
      mode: input.mode,
      error: error instanceof Error ? error.message : String(error),
    });
    throw mapUnexpectedAdoptError(error);
  }
}
