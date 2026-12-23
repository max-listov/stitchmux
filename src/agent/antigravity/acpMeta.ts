import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriverConfig } from 'stitchkit/agent-executor/acp';
import type { ToolLocation } from '../../content/toolSchema.ts';
import type { DelegatedAntigravityOptions } from '../../delegation/antigravity.ts';
import { RUNTIME_IMAGE_BYTES } from '../../runtime/capabilities.ts';
import {
  mergeMcpServers,
  readMcpOverlay,
  toAcpMcpServers,
} from '../../runtime/mcpOverlay.ts';
import {
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
} from '../../runtime/processSandbox.ts';
import type {
  NativePendingRequest,
  NativeSnapshot,
  NativeUsage,
} from '../../runtime/projectionSchema.ts';
import type { SandboxPolicy } from '../../runtime/sandboxSchema.ts';
import { readSelection } from '../../runtime/selection.ts';
import { readRuntimeMode, shouldRestoreMode } from '../../runtime/sessionMode.ts';
import type { MachineConfig, PermissionMode, Session } from '../../types.ts';
import { UID } from '../../util/home.ts';
import { isRecord } from '../../util/record.ts';
import { clipUtf8, redactInlineSecrets } from '../../util/redactText.ts';
import { resolvePermissionMode } from '../claude/launch.ts';
import { str } from '../transcript/normalize.ts';
import { buildAntigravityProcessEnv } from './envHygiene.ts';
import { antigravityAcpArgs, toAcpMode } from './preflight.ts';
import { antigravityStdoutLineFilter } from './stdoutFilter.ts';

export interface AcpProviderToolMeta {
  title?: string | undefined;
  kind?: string | undefined;
  locations?: ToolLocation[] | undefined;
  status?: string | undefined;
  swarm?: Record<string, unknown> | undefined;
}

/** Extract structured ACP tool metadata attached to `stitchkit/agent-executor/acp` deltas. */
export function extractAcpToolMeta(
  provider: Extract<ExecutorDelta, { type: 'tool-call' | 'tool-result' }>['provider'],
): AcpProviderToolMeta | undefined {
  if (provider === undefined || provider.provider !== 'acp') return undefined;
  const data = provider.data;
  const title = str(data.title) ?? undefined;
  const kind = str(data.kind) ?? undefined;
  const status = str(data.status) ?? undefined;
  const rawMeta = isRecord(data._meta) ? data._meta : undefined;
  const antigravityMeta =
    rawMeta && isRecord(rawMeta.antigravity) ? rawMeta.antigravity : undefined;
  const swarm =
    antigravityMeta && isRecord(antigravityMeta.swarm)
      ? antigravityMeta.swarm
      : undefined;
  let locations: ToolLocation[] | undefined;
  if (Array.isArray(data.locations)) {
    const parsed: ToolLocation[] = [];
    for (const item of data.locations) {
      if (!isRecord(item)) continue;
      const path = str(item.path);
      if (!path) continue;
      const line =
        typeof item.line === 'number' && Number.isInteger(item.line) && item.line > 0
          ? item.line
          : undefined;
      parsed.push(line === undefined ? { path } : { path, line });
    }
    if (parsed.length > 0) locations = parsed;
  }
  if (
    title === undefined &&
    kind === undefined &&
    locations === undefined &&
    status === undefined &&
    swarm === undefined
  )
    return undefined;
  return {
    title,
    kind,
    locations,
    status,
    ...(swarm === undefined ? {} : { swarm }),
  };
}

interface RawAcpPermissionOption {
  readonly optionId: string;
  readonly kind: string;
  readonly name?: string | undefined;
  readonly _meta?: Record<string, unknown> | undefined;
}

const SECURITY_WARNING_MAX_CHARS = 512;

function extractPermissionOptions(input: unknown): RawAcpPermissionOption[] {
  if (!isRecord(input) || !Array.isArray(input.options)) return [];
  const out: RawAcpPermissionOption[] = [];
  for (const entry of input.options) {
    if (!isRecord(entry)) continue;
    const optionId = str(entry.optionId)?.trim();
    const kind = str(entry.kind)?.trim();
    if (!optionId || !kind) continue;
    const name = str(entry.name)?.trim() || undefined;
    const meta = isRecord(entry._meta) ? entry._meta : undefined;
    out.push({
      optionId: optionId.slice(0, 256),
      kind,
      ...(name === undefined ? {} : { name }),
      ...(meta === undefined ? {} : { _meta: meta }),
    });
  }
  return out;
}

function formatSecurityWarning(raw: unknown): string | undefined {
  let combined: string | undefined;
  if (typeof raw === 'string') {
    combined = raw;
  } else if (isRecord(raw)) {
    const title = str(raw.title)?.trim();
    const message = str(raw.message)?.trim();
    if (title && message) combined = `${title}: ${message}`;
    else combined = title || message || undefined;
  }
  if (!combined) return undefined;
  const cleaned = redactInlineSecrets(combined)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (cleaned.length === 0) return undefined;
  const clipped = clipUtf8(cleaned, SECURITY_WARNING_MAX_CHARS, true).text;
  return clipped.length <= SECURITY_WARNING_MAX_CHARS
    ? clipped
    : `${clipped.slice(0, SECURITY_WARNING_MAX_CHARS - 1)}…`;
}

function extractSecurityWarning(
  input: unknown,
  options: readonly RawAcpPermissionOption[],
): string | undefined {
  if (isRecord(input) && isRecord(input._meta)) {
    const direct = formatSecurityWarning(input._meta['agy.security.warning']);
    if (direct !== undefined) return direct;
  }
  for (const opt of options) {
    if (opt._meta !== undefined) {
      const fromOpt = formatSecurityWarning(opt._meta['agy.security.warning']);
      if (fromOpt !== undefined) return fromOpt;
    }
  }
  return undefined;
}

function deduplicateOptionLabels(options: readonly RawAcpPermissionOption[]): string[] {
  const baseLabels = options.map((opt) => (opt.name ?? opt.optionId).slice(0, 256));
  const idsByLabel = new Map<string, Set<string>>();
  for (let i = 0; i < options.length; i++) {
    const base = baseLabels[i];
    const opt = options[i];
    if (base === undefined || opt === undefined) continue;
    const ids = idsByLabel.get(base) ?? new Set<string>();
    ids.add(opt.optionId);
    idsByLabel.set(base, ids);
  }
  return options.map((opt, idx) => {
    const base = baseLabels[idx] ?? opt.optionId;
    if ((idsByLabel.get(base)?.size ?? 0) <= 1) return base;
    const suffix = ` (${opt.optionId})`;
    return `${base.slice(0, Math.max(0, 256 - suffix.length))}${suffix}`.slice(0, 256);
  });
}

/** Build a bounded `NativePendingRequest` from an ACP `request` executor delta. */
export function buildAcpPendingRequest(
  delta: Extract<ExecutorDelta, { type: 'request' }>,
): NativePendingRequest {
  const itemId = (delta.callId ?? delta.itemId).slice(0, 256);
  const options = extractPermissionOptions(delta.input);
  const warning = extractSecurityWarning(delta.input, options);
  const isInteractionQuestion = itemId.startsWith('interaction_') && options.length > 0;

  if (isInteractionQuestion) {
    const boundedOptions = options.slice(0, 32);
    const labels = deduplicateOptionLabels(boundedOptions);
    const reason = (delta.prompt ?? (delta.toolName || 'Input required')).slice(0, 2_048);
    const header = (
      delta.toolName &&
      delta.toolName !== reason &&
      !delta.toolName.startsWith('interaction_')
        ? delta.toolName
        : 'Question'
    ).slice(0, 256);
    return {
      requestId: delta.interactionId,
      rpcId: delta.interactionId,
      kind: 'input',
      approvalKind: null,
      turnId: delta.turnId,
      itemId,
      reason,
      scope: null,
      decisions: [],
      questions: [
        {
          id: 'answer',
          header,
          question: reason,
          isOther: false,
          isSecret: false,
          multiple: false,
          options: boundedOptions.map((opt, idx) => ({
            label: labels[idx] ?? opt.optionId,
            description: opt.kind.slice(0, 1_024),
            value: opt.optionId,
          })),
        },
      ],
      requestedAt: new Date().toISOString(),
      ...(warning === undefined ? {} : { warning }),
    };
  }

  const hasAllowAlways = options.some((opt) => opt.kind === 'allow_always');
  const decisions: NativePendingRequest['decisions'] = hasAllowAlways
    ? ['accept', 'acceptForSession', 'decline']
    : ['accept', 'decline'];

  return {
    requestId: delta.interactionId,
    rpcId: delta.interactionId,
    kind: delta.kind,
    approvalKind: delta.kind === 'approval' ? 'tool' : null,
    turnId: delta.turnId,
    itemId,
    reason: (
      delta.prompt ??
      (delta.toolName ? `Permission required: ${delta.toolName}` : 'Permission required')
    ).slice(0, 2_048),
    scope: null,
    decisions,
    questions: [],
    requestedAt: new Date().toISOString(),
    ...(warning === undefined ? {} : { warning }),
  };
}

/** Normalize an ACP `usage` delta into the shared content-stream payload and native usage record. */
export function buildAcpUsageRecord(delta: Extract<ExecutorDelta, { type: 'usage' }>): {
  body: Record<string, unknown>;
  usage: NativeUsage;
} {
  const input = delta.inputTokens ?? null;
  const output = delta.outputTokens ?? null;
  const cachedInputTokens = delta.cachedInputTokens ?? null;
  const cacheCreationInputTokens = delta.cacheCreationInputTokens ?? null;
  const reasoningOutputTokens = delta.thinkingTokens ?? null;
  const totalTokens =
    input !== null && output !== null ? input + output : (delta.totalTokens ?? null);
  const body = {
    scope: 'run',
    totalTokens,
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningOutputTokens,
    ...(delta.costUsd === undefined
      ? {}
      : { costValue: delta.costUsd, costCurrency: 'USD' }),
  };
  return {
    body,
    usage: {
      totalTokens,
      inputTokens: input,
      cachedInputTokens,
      cacheCreationInputTokens,
      outputTokens: output,
      reasoningOutputTokens,
    },
  };
}

/** Normalize an ACP `context-usage` delta onto `NativeSnapshot['contextUsage']`. */
export function buildAcpContextUsage(
  delta: Extract<ExecutorDelta, { type: 'context-usage' }>,
): NonNullable<NativeSnapshot['contextUsage']> | null {
  if (delta.windowTokens <= 0) return null;
  const percent = Math.min(
    100,
    Math.round((delta.usedTokens / delta.windowTokens) * 1000) / 10,
  );
  return {
    usedTokens: delta.usedTokens,
    limitTokens: delta.windowTokens,
    rawLimitTokens: delta.windowTokens,
    percent,
    window: 'model-limit',
    observedAt: new Date().toISOString(),
  };
}

/**
 * Map a configured launch permission mode (`session.permissionMode ?? m.permissionMode`) onto
 * Antigravity's ACP `mode` config value.
 *
 * Only explicit modes with a direct ACP equivalent (`plan`, `acceptEdits`, `bypassPermissions`)
 * override ACP's `default`. Claude's default `'auto'` classifier mode, `'manual'`, and `'dontAsk'`
 * remain on ACP `'default'` so an unconfigured host never escalates silently. Under a root daemon
 * without `allowEscalatedUnderRoot`, escalated modes are downgraded via `resolvePermissionMode`.
 */
export function configuredAntigravityAcpMode(
  configured: PermissionMode,
  isRoot = UID === 0,
  allowEscalatedUnderRoot = false,
): string | undefined {
  const effective = resolvePermissionMode(configured, isRoot, allowEscalatedUnderRoot);
  switch (effective) {
    case 'plan':
    case 'acceptEdits':
    case 'bypassPermissions':
      return toAcpMode(effective);
    default:
      return undefined;
  }
}

const UNSUPPORTED_AUTO_MODE_RE = /The ACP agent's mode option has no value auto\b/i;

/** True when `agy acp` rejected ACP mode `auto` because this host/platform omits it from `mode`. */
export function isUnsupportedAntigravityAutoMode(error: unknown): boolean {
  return error instanceof Error && UNSUPPORTED_AUTO_MODE_RE.test(error.message);
}

/**
 * Pick the safest non-`auto` ACP mode value when `agy acp` omits `auto` and we reopen with
 * `--dangerously-skip-permissions`: prefer `accept-edits` when offered, otherwise omit `mode`.
 */
export function antigravityAutoFallbackMode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const match = /\(offered:\s*([^)]+)\)/i.exec(error.message);
  if (match === null) return null;
  const offered = (match[1] ?? '').split(',').map((s) => s.trim());
  return offered.includes('accept-edits') ? 'accept-edits' : null;
}

/** Build the `stitchkit/agent-executor/acp` driver configuration for one managed Antigravity session. */
export function buildAntigravityDriverConfig(input: {
  m: MachineConfig;
  session: Session;
  executable: string;
  dirFlags: readonly string[];
  dataDir: string;
  extraEnv: Readonly<Record<string, string>>;
  delegated: DelegatedAntigravityOptions | null;
  sandboxProfile: SandboxPolicy | undefined;
  /** Override ACP `mode` after `auto` was rejected (`null` omits `mode`). Ignored for delegated/sandboxed sessions. */
  modeOverride?: string | null | undefined;
  /** Pass `--dangerously-skip-permissions` when ACP lacks `auto` on an authorized bypass session. Ignored for delegated/sandboxed sessions. */
  dangerouslySkipPermissions?: boolean | undefined;
  resolveFile: (reference: string) => Promise<Uint8Array>;
  onUpdate?: AcpDriverConfig['onUpdate'];
  watchPromptOutcome?: AcpDriverConfig['watchPromptOutcome'];
  onDelegatedUnrejectableRequest?: (
    event: Parameters<NonNullable<AcpDriverConfig['onPermissionRequest']>>[0],
  ) => Promise<void> | void;
}): AcpDriverConfig {
  const {
    m,
    session,
    executable,
    dirFlags,
    dataDir,
    extraEnv,
    delegated,
    sandboxProfile,
  } = input;
  const savedMode = delegated === null ? readRuntimeMode(m, session) : null;
  const hasSavedModeForGeneration =
    savedMode !== null &&
    session.registrationGeneration !== undefined &&
    savedMode.phase === 'complete' &&
    savedMode.generation === session.registrationGeneration;
  const allowBypassFlag =
    delegated === null &&
    sandboxProfile === undefined &&
    input.dangerouslySkipPermissions === true;
  const desiredMode =
    delegated !== null
      ? undefined
      : sandboxProfile === undefined && input.modeOverride !== undefined
        ? (input.modeOverride ?? undefined)
        : hasSavedModeForGeneration
          ? shouldRestoreMode(savedMode, session.registrationGeneration)
            ? toAcpMode(savedMode.mode)
            : toAcpMode('default')
          : configuredAntigravityAcpMode(
              session.permissionMode ?? m.permissionMode,
              UID === 0,
              m.allowEscalatedUnderRoot,
            );
  const savedSelection = readSelection(m, session)?.options;
  const desiredModel =
    savedSelection?.runtime === 'antigravity'
      ? savedSelection.model.model
      : session.modelSelection?.model;
  const desiredEffort =
    savedSelection?.runtime === 'antigravity'
      ? savedSelection.effort
      : session.modelSelection?.effort;
  const overlayMcp = delegated === null ? readMcpOverlay(m, session) : null;
  const mergedMcp =
    delegated === null
      ? mergeMcpServers(m.antigravityMcpServers, overlayMcp ?? undefined)
      : [];
  const sandbox =
    sandboxProfile === undefined
      ? undefined
      : createSessionProcessSandbox(m, session, {
          profile: sandboxProfile,
          executable,
          writableDirs: [dataDir],
          extraEnvKeys: [...declaredSessionEnvKeys(m, session), ...Object.keys(extraEnv)],
        });
  return {
    executable,
    args: antigravityAcpArgs(dirFlags, {
      sandbox: sandboxProfile !== undefined || delegated !== null,
      ...(allowBypassFlag ? { dangerouslySkipPermissions: true } : {}),
      ...(delegated === null
        ? {}
        : { includeDefaultCustomizations: delegated.includeDefaultCustomizations }),
    }),
    ...(sandbox === undefined ? {} : { wrapCommand: sandbox.wrapCommand }),
    ...(desiredModel === undefined ? {} : { model: desiredModel }),
    ...(desiredEffort === undefined ? {} : { thoughtLevel: desiredEffort }),
    ...(desiredMode === undefined ? {} : { mode: desiredMode }),
    ...(delegated !== null
      ? {
          mcpServers: [],
          permissionRequestDelivery: 'all' as const,
          onPermissionRequest: async (event) => {
            try {
              await event.respond({
                kind: 'deny',
                message: 'Delegated read-only session refuses permission escalation',
              });
            } catch (error) {
              if (error instanceof Error && /no reject option/i.test(error.message)) {
                if (event.duringActiveTurn) {
                  await input.onDelegatedUnrejectableRequest?.(event);
                  return;
                }
                // Outside an active turn, rejecting lets StitchKit cancel the pending external
                // request with ACP_CANCELLED instead of leaving it unresolved.
                throw error;
              }
              throw error;
            }
          },
        }
      : {
          // Questions an agent asks with `ask_question` arrive as ACP `elicitation/create` forms
          // and are answered by the operator; a delegated session has no operator, so it does not
          // advertise them and the agent is told the method is unsupported.
          elicitation: { form: true },
          ...(mergedMcp.length === 0 ? {} : { mcpServers: toAcpMcpServers(mergedMcp) }),
        }),
    ambient: buildAntigravityProcessEnv(),
    resolveFile: input.resolveFile,
    // The bound admission enforced, stated rather than left to the driver's own default.
    maxImageBytes: RUNTIME_IMAGE_BYTES.antigravity,
    stdoutLineFilter: antigravityStdoutLineFilter,
    ...(input.onUpdate === undefined ? {} : { onUpdate: input.onUpdate }),
    ...(input.watchPromptOutcome === undefined
      ? {}
      : { watchPromptOutcome: input.watchPromptOutcome }),
    steerMode: 'prompt',
    usageInputIncludesCachedRead: false,
    requestTimeoutMs: 60_000,
  };
}
