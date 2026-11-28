import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriverConfig } from 'stitchkit/agent-executor/acp';
import type { ToolLocation } from '../../content/toolSchema.ts';
import type { DelegatedAntigravityOptions } from '../../delegation/antigravity.ts';
import { mergeMcpServers, readMcpOverlay, toAcpMcpServers } from '../../runtime/mcpOverlay.ts';
import {
  createSessionProcessSandbox,
  declaredSessionEnvKeys,
} from '../../runtime/processSandbox.ts';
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
    requestTimeoutMs: 45_000,
  };
}
