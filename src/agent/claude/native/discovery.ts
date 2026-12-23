import { setTimeout as delay } from 'node:timers/promises';
import type { ClaudeSdkSession } from 'stitchkit/agent-executor/claude-sdk';
import {
  planLimitsDue,
  planLimitsReadFailed,
  projectExecutorPlanLimits,
  unpublishedPlanLimits,
} from '../../../runtime/planLimits.ts';
import { readSelection, seedNativeSelection } from '../../../runtime/selection.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { accountIsEmpty, nativeAccount } from './account.ts';
import { writeClaudeCatalog } from './catalog.ts';
import { claudeCommands, writeClaudeCommands } from './commands.ts';
import { nativeContextUsage } from './context.ts';
import { nativeMcpServers } from './mcp.ts';
import { claudeModels } from './models.ts';
import type { ClaudeNativeProjection } from './projection.ts';

/** How often the sample is CHECKED, not how often it is read: `planLimitsDue` decides the read. */
const PLAN_LIMITS_TICK_MS = 15_000;

/**
 * What a session can be asked ABOUT itself via `ClaudeSdkSession`: its models, commands, account,
 * MCP servers, context window, and subscription plan limits.
 */
export interface Discovery {
  m: MachineConfig;
  session: Session;
  sdkSession: ClaudeSdkSession | null;
  projection: ClaudeNativeProjection;
  report: (error: unknown) => Promise<void>;
  signal?: AbortSignal;
}

export async function loadCatalog(d: Discovery): Promise<void> {
  d.signal?.throwIfAborted();
  try {
    const supported = await d.sdkSession?.supportedModels();
    d.signal?.throwIfAborted();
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
      if (
        requested !== undefined &&
        models.some((model) => model.id === requested.model)
      ) {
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
    if (d.signal?.aborted) throw d.signal.reason ?? error;
    if (d.session.initialization === 'no-inference') throw error;
    await d.report(error);
  }
}

export async function loadCommands(d: Discovery): Promise<void> {
  if (d.signal?.aborted) return;
  try {
    const supported = await d.sdkSession?.supportedCommands();
    if (!supported || d.signal?.aborted) return;
    await writeClaudeCommands(d.m, d.session, claudeCommands(supported));
  } catch (error) {
    if (d.signal?.aborted) return;
    await d.report(error);
  }
}

export async function loadAccount(d: Discovery): Promise<void> {
  if (d.signal?.aborted) return;
  try {
    const reported = await d.sdkSession?.accountInfo();
    if (!reported || d.signal?.aborted) return;
    const account = nativeAccount(reported);
    if (!accountIsEmpty(account)) d.projection.account = account;
  } catch (error) {
    if (d.signal?.aborted) return;
    await d.report(error);
  }
}

export async function refreshMcpServers(d: Discovery): Promise<void> {
  if (d.signal?.aborted) return;
  try {
    const reported = await d.sdkSession?.mcpServerStatus();
    if (!reported || d.signal?.aborted) return;
    d.projection.mcpServers = nativeMcpServers(reported);
  } catch (error) {
    if (d.signal?.aborted) return;
    await d.report(error);
  }
}

export async function refreshContextUsage(d: Discovery): Promise<void> {
  if (d.signal?.aborted) return;
  try {
    const reported = await d.sdkSession?.getContextUsage();
    if (!reported || d.signal?.aborted) return;
    d.projection.contextUsage = nativeContextUsage(reported, Date.now());
  } catch (error) {
    if (d.signal?.aborted) return;
    await d.report(error);
  }
}

async function refreshPlanLimits(d: Discovery): Promise<void> {
  if (d.signal?.aborted) return;
  const sdkSession = d.sdkSession;
  if (sdkSession === null) {
    d.projection.planLimits ??= unpublishedPlanLimits(Date.now());
    return;
  }
  try {
    const read = await sdkSession.readUsage();
    if (d.signal?.aborted) return;
    if (!read.supported) {
      d.projection.planLimits ??= unpublishedPlanLimits(Date.now());
      return;
    }
    d.projection.planLimits = projectExecutorPlanLimits(read.planLimits);
  } catch (error) {
    if (d.signal?.aborted) return;
    d.projection.planLimits = planLimitsReadFailed(
      d.projection.planLimits,
      Date.now(),
      String(error),
    );
    await d.report(error);
  }
}

export interface BackgroundTelemetryHandles {
  signal: AbortSignal;
  getDiscovery: () => Discovery;
  publish: () => Promise<void>;
}

/**
 * Non-blocking post-open telemetry runner for native Claude.
 *
 * `readUsage()` hits Anthropic's remote usage endpoint and can take tens of seconds; `mcpServerStatus()`
 * can wait on external MCP server probes. Neither belongs on the admission path before
 * `promotePendingSession()` or on the turn-completion publish path.
 */
export class ClaudeBackgroundTelemetry {
  private planLimitsInFlight: Promise<void> | null = null;
  private planLimitsFollowUp = false;

  start(handles: BackgroundTelemetryHandles): void {
    const { signal, getDiscovery, publish } = handles;
    void (async () => {
      if (signal.aborted) return;
      await refreshMcpServers(getDiscovery());
      if (signal.aborted) return;
      await publish().catch(() => undefined);
    })().catch(() => undefined);

    void (async () => {
      this.requestPlanLimits({ ...handles, followUp: false });
      while (!signal.aborted) {
        try {
          await delay(PLAN_LIMITS_TICK_MS, undefined, { signal });
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
        if (signal.aborted) return;
        if (this.planLimitsInFlight !== null) continue;
        if (!planLimitsDue(getDiscovery().projection.planLimits, Date.now())) continue;
        this.requestPlanLimits({ ...handles, followUp: false });
      }
    })().catch(() => undefined);
  }

  /**
   * Schedule a deduplicated plan-limits refresh. When `followUp` is true (turn completion) and a
   * refresh is already running, one immediate follow-up read runs once the current call settles so
   * post-turn spend is not masked by a pre-turn startup read.
   */
  requestPlanLimits(handles: BackgroundTelemetryHandles & { followUp: boolean }): void {
    const { signal, getDiscovery, publish, followUp } = handles;
    if (signal.aborted) return;
    if (this.planLimitsInFlight !== null) {
      if (followUp) this.planLimitsFollowUp = true;
      return;
    }
    const run = (async () => {
      do {
        this.planLimitsFollowUp = false;
        if (signal.aborted) return;
        await refreshPlanLimits(getDiscovery());
        if (signal.aborted) return;
        await publish().catch(() => undefined);
      } while (this.planLimitsFollowUp && !signal.aborted);
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.planLimitsInFlight === run) this.planLimitsInFlight = null;
      });
    this.planLimitsInFlight = run;
  }
}
