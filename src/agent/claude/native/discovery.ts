import type { ClaudeSdkSession } from 'stitchkit/agent-executor/claude-sdk';
import {
  planLimitsReadFailed,
  projectExecutorPlanLimits,
  unpublishedPlanLimits,
} from '../../../runtime/planLimits.ts';
import { readSelection, seedNativeSelection } from '../../../runtime/selection.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { accountIsEmpty, nativeAccount } from './account.ts';
import { claudeModels, writeClaudeCatalog } from './catalog.ts';
import { claudeCommands, writeClaudeCommands } from './commands.ts';
import { nativeContextUsage } from './context.ts';
import { nativeMcpServers } from './mcp.ts';
import type { NativeProjection } from './projection.ts';

/**
 * What a session can be asked ABOUT itself via `ClaudeSdkSession`: its models, commands, account,
 * MCP servers, context window, and subscription plan limits.
 */
export interface Discovery {
  m: MachineConfig;
  session: Session;
  sdkSession: ClaudeSdkSession | null;
  projection: NativeProjection;
  report: (error: unknown) => Promise<void>;
}

export async function loadCatalog(d: Discovery): Promise<void> {
  try {
    const supported = await d.sdkSession?.supportedModels();
    if (!supported) {
      if (d.session.initialization === 'no-inference')
        throw new Error('No-inference admission requires the runtime model catalog');
      return;
    }
    const stored = readSelection(d.m, d.session);
    const storedClaude = stored?.options.runtime === 'claude' ? stored.options : null;
    const requested = d.session.modelSelection;
    const activeModel = storedClaude?.model.model ?? requested?.model ?? null;
    const activeEffort = storedClaude !== null ? storedClaude.effort : requested?.effort;
    const models = claudeModels(supported, activeModel);
    if (
      d.session.initialization === 'no-inference' &&
      !models.some((model) => model.id === activeModel)
    )
      throw new Error('No-inference admission could not verify the explicit model');
    await writeClaudeCatalog(d.m, d.session, models);
    const defaultRow = models.find((model) => model.id === 'default');
    const current = models.find((model) => model.isDefault) ?? defaultRow ?? models[0];
    const effectiveEffort =
      activeModel !== null && current?.id === activeModel ? activeEffort : undefined;
    if (current)
      d.projection.selection = {
        model: { provider: 'claude', model: current.id },
        options: {
          runtime: 'claude',
          model: { provider: 'claude', model: current.id },
          ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
        },
        source: activeModel === null ? 'settings' : 'admission',
        turnId: null,
      };
    if (storedClaude === null) {
      if (requested !== undefined && models.some((model) => model.id === requested.model)) {
        await seedNativeSelection(d.m, d.session, {
          runtime: 'claude',
          model: { provider: 'claude', model: requested.model },
          ...(requested.effort === undefined ? {} : { effort: requested.effort }),
        });
      } else if (requested === undefined && defaultRow !== undefined) {
        // Opening without an explicit model selects Claude Code's own `default` alias; seed it
        // only when the runtime's catalog explicitly offers that alias, never an arbitrary model.
        await seedNativeSelection(d.m, d.session, {
          runtime: 'claude',
          model: { provider: 'claude', model: defaultRow.id },
        });
      }
    }
  } catch (error) {
    if (d.session.initialization === 'no-inference') throw error;
    await d.report(error);
  }
}

export async function loadCommands(d: Discovery): Promise<void> {
  try {
    const supported = await d.sdkSession?.supportedCommands();
    if (!supported) return;
    await writeClaudeCommands(d.m, d.session, claudeCommands(supported));
  } catch (error) {
    await d.report(error);
  }
}

export async function loadAccount(d: Discovery): Promise<void> {
  try {
    const reported = await d.sdkSession?.accountInfo();
    if (!reported) return;
    const account = nativeAccount(reported);
    if (!accountIsEmpty(account)) d.projection.account = account;
  } catch (error) {
    await d.report(error);
  }
}

export async function refreshMcpServers(d: Discovery): Promise<void> {
  try {
    const reported = await d.sdkSession?.mcpServerStatus();
    if (!reported) return;
    d.projection.mcpServers = nativeMcpServers(reported);
  } catch (error) {
    await d.report(error);
  }
}

export async function refreshContextUsage(d: Discovery): Promise<void> {
  try {
    const reported = await d.sdkSession?.getContextUsage();
    if (!reported) return;
    d.projection.contextUsage = nativeContextUsage(reported, Date.now());
  } catch (error) {
    await d.report(error);
  }
}

export async function refreshPlanLimits(d: Discovery): Promise<void> {
  const sdkSession = d.sdkSession;
  if (sdkSession === null) {
    d.projection.planLimits ??= unpublishedPlanLimits(Date.now());
    return;
  }
  try {
    const read = await sdkSession.readUsage();
    if (!read.supported) {
      d.projection.planLimits ??= unpublishedPlanLimits(Date.now());
      return;
    }
    d.projection.planLimits = projectExecutorPlanLimits(read.planLimits);
  } catch (error) {
    d.projection.planLimits = planLimitsReadFailed(
      d.projection.planLimits,
      Date.now(),
      String(error),
    );
    await d.report(error);
  }
}
