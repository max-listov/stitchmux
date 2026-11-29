import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriverConfig } from 'stitchkit/agent-executor/acp';
import type { ToolLocation } from '../../content/toolSchema.ts';
import type { DelegatedAntigravityOptions } from '../../delegation/antigravity.ts';
import { mergeMcpServers, readMcpOverlay, toAcpMcpServers } from '../../runtime/mcpOverlay.ts';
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
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord, str } from '../transcript/normalize.ts';
import { antigravityAcpArgs, toAcpMode } from './preflight.ts';

export interface AcpProviderToolMeta {
  title?: string | undefined;
  kind?: string | undefined;
  locations?: ToolLocation[] | undefined;
  status?: string | undefined;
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
  if (title === undefined && kind === undefined && locations === undefined && status === undefined)
    return undefined;
  return { title, kind, locations, status };
}

/** Build a bounded `NativePendingRequest` from an ACP `request` executor delta. */
export function buildAcpPendingRequest(
  delta: Extract<ExecutorDelta, { type: 'request' }>,
): NativePendingRequest {
  return {
    requestId: delta.interactionId,
    rpcId: delta.interactionId,
    kind: delta.kind,
    approvalKind: delta.kind === 'approval' ? 'tool' : null,
    turnId: delta.turnId,
    itemId: (delta.callId ?? delta.itemId).slice(0, 256),
    reason: (
      delta.prompt ??
      (delta.toolName ? `Permission required: ${delta.toolName}` : 'Permission required')
    ).slice(0, 2_048),
    scope: null,
    decisions: ['accept', 'decline'],
    questions: [],
    requestedAt: new Date().toISOString(),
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
    ...(delta.costUsd === undefined ? {} : { costValue: delta.costUsd, costCurrency: 'USD' }),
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
  const percent = Math.min(100, Math.round((delta.usedTokens / delta.windowTokens) * 1000) / 10);
  return {
    usedTokens: delta.usedTokens,
    limitTokens: delta.windowTokens,
    rawLimitTokens: delta.windowTokens,
    percent,
    window: 'model-limit',
    observedAt: new Date().toISOString(),
  };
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
  resolveFile: (reference: string) => Promise<Uint8Array>;
  onUpdate?: AcpDriverConfig['onUpdate'];
}): AcpDriverConfig {
  const { m, session, executable, dirFlags, dataDir, extraEnv, delegated, sandboxProfile } = input;
  const savedMode = delegated === null ? readRuntimeMode(m, session) : null;
  const desiredMode =
    savedMode !== null &&
    session.registrationGeneration !== undefined &&
    shouldRestoreMode(savedMode, session.registrationGeneration)
      ? toAcpMode(savedMode.mode)
      : undefined;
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
    delegated === null ? mergeMcpServers(m.antigravityMcpServers, overlayMcp ?? undefined) : [];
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
            await event.respond({
              kind: 'deny',
              message: 'Delegated read-only session refuses permission escalation',
            });
          },
        }
      : mergedMcp.length === 0
        ? {}
        : { mcpServers: toAcpMcpServers(mergedMcp) }),
    resolveFile: input.resolveFile,
    ...(input.onUpdate === undefined ? {} : { onUpdate: input.onUpdate }),
    usageInputIncludesCachedRead: false,
    requestTimeoutMs: 45_000,
  };
}
