import {
  lastActivityMs,
  lastTranscriptMessage,
  lastTurnMessage,
  providerFor,
  sessionModel,
  transcriptTurnActivityMs,
} from '../agent/index.ts';
import {
  assistantEndedCurrentTurn,
  reportInForce,
  turnState,
} from '../chat/turnState.ts';
import { rcName } from '../config/machine.ts';
import { parseContext } from '../context/fill.ts';
import {
  lastSignOfLife,
  type Observed,
  type ObservedSessionInputs,
} from '../events/observe.ts';
import { selfAddress } from '../fleet/address.ts';
import { prettyModel } from '../inventory/modelName.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { latestActivityMs, managedRuntimeView } from '../runtime/view.ts';
import type { SessionBoundary } from '../session/boundary.ts';
import { sessionContext } from '../session/contextFill.ts';
import { readLifecycleBlockForSession } from '../session/lifecycleBlocks.ts';
import { type MetricsStatus, readMetricsFile } from '../session/metricsFile.ts';
import { showsAsSleeping } from '../session/sleep/store.ts';
import {
  idleBoundaryMs,
  readLifecycle,
  readWaiting,
  renderRate,
  resolveLiveState,
} from '../session/status.ts';
import type { AgentKind, MachineConfig, Session, TranscriptMessage } from '../types.ts';
import { measured } from '../util/cpuScope.ts';
import type { ModelReason } from './modelReasonSchema.ts';
import { monitoringProfile } from './profile.ts';
import type { MonitoringRow, MonitoringStep } from './schema.ts';

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export interface ResolveSessionModelInput {
  agent: AgentKind;
  running: boolean;
  blocked: boolean;
  native: boolean;
  nativeModelId: string | null;
  transcriptModelId: string | null;
  /** When the conversation last moved: a status line drawn later knows of a later choice. */
  turnActivityMs: number | null;
  metrics: MetricsStatus | null;
  startedAtSec: number | undefined;
}

export interface ResolvedSessionModel {
  /** Raw model id (native selection, transcript, or fresh status-line `model.id`), or null. */
  modelId: string | null;
  /** Display label for `list`/TUI (`prettyModel(modelId)` or metrics display fallback), or null. */
  displayModel: string | null;
  /** Model identifier for `monitoring-status.json` (raw id preferred, else metrics label), or null. */
  monitoringModel: string | null;
  /** Typed reason why model is null; always null whenever a model is populated. */
  modelReason: ModelReason | null;
}

/** What an interactive Claude session wrote in this life of its process, or null. */
export function currentMetrics(
  input: Pick<ResolveSessionModelInput, 'agent' | 'native' | 'metrics' | 'startedAtSec'>,
): MetricsStatus | null {
  const { metrics, startedAtSec } = input;
  if (input.agent !== 'claude' || input.native || metrics === null) return null;
  return startedAtSec !== undefined && metrics.ts < Math.floor(startedAtSec) * 1000
    ? null
    : metrics;
}

/**
 * Single model-resolution path shared by `list` rows and `monitoring-status.json`.
 *
 * Precedence for a running session: native runtime selection → status-line `.metrics.json` of an
 * interactive Claude session drawn after its last turn moved (a model chosen between turns is in no
 * answer yet) → transcript `sessionModel` → fresh `.metrics.json` whatever the transcript. Staleness is judged against the current session start time rather
 * than wall-clock age, so an idle session sitting at `SessionStart` for days keeps its model while
 * a leftover file written before a restart is rejected.
 */
export function resolveSessionModel(
  input: ResolveSessionModelInput,
): ResolvedSessionModel {
  if (!input.running) {
    return {
      modelId: null,
      displayModel: null,
      monitoringModel: null,
      modelReason: input.blocked ? 'blocked' : 'stopped',
    };
  }
  const current = currentMetrics(input);
  const chosenSince =
    current !== null && input.turnActivityMs !== null && current.ts > input.turnActivityMs
      ? nonEmpty(current.modelId)
      : null;
  const authoritativeId =
    nonEmpty(input.nativeModelId) ?? chosenSince ?? nonEmpty(input.transcriptModelId);
  if (authoritativeId !== null) {
    return {
      modelId: authoritativeId,
      displayModel: prettyModel(authoritativeId) ?? authoritativeId,
      monitoringModel: authoritativeId,
      modelReason: null,
    };
  }
  if (input.blocked) {
    return {
      modelId: null,
      displayModel: null,
      monitoringModel: null,
      modelReason: 'blocked',
    };
  }
  if (!input.native && input.agent === 'claude') {
    if (current === null) {
      return {
        modelId: null,
        displayModel: null,
        monitoringModel: null,
        modelReason: 'metrics-unavailable',
      };
    }
    const metricsModelId = nonEmpty(current.modelId);
    const metricsModel = nonEmpty(current.model);
    const monitoringModel = metricsModelId ?? metricsModel;
    if (monitoringModel !== null) {
      const displayModel =
        prettyModel(metricsModelId) ??
        prettyModel(metricsModel) ??
        metricsModel ??
        metricsModelId;
      return {
        modelId: metricsModelId,
        displayModel,
        monitoringModel,
        modelReason: null,
      };
    }
  }
  return {
    modelId: null,
    displayModel: null,
    monitoringModel: null,
    modelReason: 'no-assistant-turn',
  };
}

function boundedText(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** Structural shape of the last transcript entry — shared by monitoring rows and inventory rows. */
export function monitoringStepOf(
  running: boolean,
  message: Pick<TranscriptMessage, 'kind' | 'role' | 'toolName' | 'createdAt'> | null,
): MonitoringStep | null {
  if (!running || message === null) return null;
  return {
    kind: message.kind,
    role: message.role,
    toolName: boundedText(message.toolName, 256),
    at: boundedText(message.createdAt, 64),
  };
}

/** Reuses the observation loop's captured pane and process-local transcript metadata caches. */
function projectMonitoringRowImpl(
  m: MachineConfig,
  s: Session,
  startedAt: number | undefined,
  pane: string | null,
  seen: Observed,
  now = Date.now(),
  memoryBytes?: number | null,
  boundary?: SessionBoundary | null,
  precomputed?: ObservedSessionInputs,
): MonitoringRow {
  const native = hasNativeRuntime(s) ? managedRuntimeView(m, s, now, startedAt) : null;
  const running =
    startedAt !== undefined ||
    native?.read.status === 'live' ||
    (native?.read.status === 'stale' && native.read.transient === true);
  const provider = providerFor(s);
  const scan =
    precomputed !== undefined
      ? precomputed.scan
      : pane === null
        ? null
        : provider.scanPane(pane);
  const lifecycle =
    precomputed !== undefined ? precomputed.lifecycle : readLifecycle(s.name);
  const reported =
    precomputed !== undefined
      ? precomputed.reported
      : running
        ? reportInForce(provider.reportedTurn?.(s, m, now) ?? null, lifecycle, now)
        : null;
  const lastMessage =
    precomputed !== undefined
      ? running
        ? precomputed.lastMessage
        : null
      : running
        ? lastTranscriptMessage(s, m)
        : null;
  const turnMessage =
    precomputed !== undefined
      ? running
        ? precomputed.lastTurnMessage
        : null
      : running
        ? lastTurnMessage(s, m)
        : null;
  const turnActivityMs =
    precomputed !== undefined
      ? precomputed.turnActivityMs
      : transcriptTurnActivityMs(s, m);
  const activity = latestActivityMs(lastActivityMs(s, m), native?.activity.atMs ?? null);
  const claimed = lifecycle?.state === 'working' ? lifecycle.ts : null;
  const alive = lastSignOfLife(
    turnActivityMs,
    seen.paneWorkingMs,
    claimed,
    idleBoundaryMs(lifecycle),
  );
  const evidence =
    scan === null
      ? null
      : turnState({
          paneWorking: scan.state === 'working',
          paneReady: provider.inspectChatPane === undefined || scan.ready,
          atMenu: scan.atPrompt !== null,
          endedOnAssistantText: assistantEndedCurrentTurn(
            turnMessage,
            turnActivityMs,
            claimed,
          ),
          msSinceActivity: alive === null ? null : now - alive,
          reported,
        });
  const blocked =
    precomputed !== undefined
      ? precomputed.blocked
      : readLifecycleBlockForSession(m, s) !== null;
  const question = scan?.atPrompt ?? reported?.question ?? null;
  const state: MonitoringRow['state'] = blocked
    ? 'blocked'
    : !running
      ? 'stopped'
      : native !== null
        ? native.starting
          ? 'starting'
          : native.read.status !== 'live' || native.read.snapshot?.state === 'unknown'
            ? 'unknown'
            : native.atPrompt !== null
              ? 'prompt'
              : native.state
        : question !== null
          ? 'prompt'
          : scan === null || (!scan.ready && scan.state === 'indeterminate')
            ? 'unknown'
            : resolveLiveState(scan.state, lifecycle, evidence);
  const metrics = running ? readMetricsFile(s.name) : null;
  const resolvedModel = resolveSessionModel({
    agent: s.agent,
    running,
    blocked: blocked || state === 'blocked',
    native: native !== null,
    nativeModelId: native?.read.snapshot?.nativeSelection?.model.model ?? null,
    transcriptModelId: running ? sessionModel(s, m) : null,
    turnActivityMs,
    metrics,
    startedAtSec: startedAt,
  });
  const pct = running
    ? sessionContext(s, m, metrics, scan?.context ?? parseContext(null)).percent
    : null;
  const prompt = native !== null ? native.atPrompt : question;
  const waitingTarget = running ? (readWaiting(s.name, now)?.target ?? null) : null;
  const sleeping = showsAsSleeping(m, s, running);
  return {
    plane: 'managed',
    name: s.name,
    agent: s.agent,
    uuid: s.uuid,
    rc: rcName(m, s.name),
    address: selfAddress(m, s.name),
    dir: s.dir,
    archived: s.archived,
    running,
    state,
    sleeping,
    pinned: s.pinned === true,
    memoryBytes: running ? (memoryBytes ?? null) : 0,
    registrationGeneration: s.registrationGeneration ?? null,
    boundary: running ? (boundary ?? null) : null,
    profile: monitoringProfile(m, s),
    model: boundedText(resolvedModel.monitoringModel, 512),
    modelReason: resolvedModel.modelReason,
    contextPercent: pct !== null && pct >= 0 && pct <= 100 ? pct : null,
    statusLineRendersPerMinute: renderRate([metrics], now)?.perMinute ?? null,
    uptimeSeconds:
      startedAt === undefined ? null : Math.max(0, Math.floor(now / 1000 - startedAt)),
    startedAt: startedAt === undefined ? null : new Date(startedAt * 1000).toISOString(),
    lastActivityAt: activity === null ? null : new Date(activity).toISOString(),
    turnStartedAt:
      native !== null
        ? native.turnStartedAt
        : state === 'working' && claimed !== null
          ? new Date(claimed).toISOString()
          : null,
    step: monitoringStepOf(running, lastMessage ?? native?.activity.step ?? null),
    atPrompt: running ? boundedText(prompt, 256) : null,
    waitingFor: running ? boundedText(waitingTarget, 256) : null,
    observedAt: new Date(now).toISOString(),
  };
}

export const projectMonitoringRow = measured(projectMonitoringRowImpl);
