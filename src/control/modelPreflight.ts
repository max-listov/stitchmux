import { validateAntigravitySelection } from '../agent/antigravity/catalog.ts';
import { validateClaudeSelection } from '../agent/claude/native/catalog.ts';
import { validateOpenCodeSelection } from '../agent/opencode/catalog.ts';
import {
  isAntigravityProfileBinding,
  isClaudeProfileBinding,
} from '../config/antigravityProfileSchema.ts';
import type { validateModelSelection } from '../config/modelSelection.ts';
import type { ModelSelection } from '../config/modelSelectionFlags.ts';
import { envOverlayToRecord } from '../runtime/envOverlay.ts';
import type { SessionEnvironment } from '../runtime/envOverlaySchema.ts';
import type { SandboxPolicy, SandboxUnixSocket } from '../runtime/sandboxSchema.ts';
import type { AgentKind, MachineConfig } from '../types.ts';

export interface CreateModelPreflightOptions {
  readonly runtime: AgentKind;
  readonly workspace: string;
  readonly modelSelection: ModelSelection;
  readonly resolved: Parameters<typeof validateModelSelection>[1];
  readonly profile: Parameters<typeof isClaudeProfileBinding>[0];
  readonly environment: SessionEnvironment | undefined;
  readonly sandbox: SandboxPolicy | undefined;
  readonly sandboxUnixSockets: readonly SandboxUnixSocket[] | undefined;
  readonly validateCodexSelection: typeof validateModelSelection;
  readonly signal: AbortSignal;
}

/** Validate an explicit `modelSelection` against the provider's catalog before reserving a receipt. */
export async function validateCreateModelSelection(
  m: MachineConfig,
  options: CreateModelPreflightOptions,
): Promise<void> {
  const { runtime, workspace, modelSelection, resolved, profile, environment, signal } =
    options;
  if (runtime === 'opencode') {
    await validateOpenCodeSelection(m, workspace, modelSelection, signal, {
      ...(environment === undefined || environment.length === 0
        ? {}
        : { extraEnv: envOverlayToRecord(environment) }),
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
      ...(options.sandboxUnixSockets === undefined
        ? {}
        : { sandboxUnixSockets: options.sandboxUnixSockets }),
    });
  } else if (runtime === 'codex') {
    await options.validateCodexSelection(m, resolved, workspace, modelSelection, signal);
  } else if (runtime === 'claude') {
    await validateClaudeSelection(
      m,
      modelSelection,
      signal,
      isClaudeProfileBinding(profile) ? profile : undefined,
    );
  } else if (runtime === 'antigravity') {
    await validateAntigravitySelection(
      m,
      modelSelection,
      signal,
      isAntigravityProfileBinding(profile) ? profile : undefined,
    );
  }
}
