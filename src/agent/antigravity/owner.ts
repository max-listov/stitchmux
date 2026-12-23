import type { AgentEngineTurn, ExecutorDelta } from 'stitchkit/agent-executor';
import {
  type AcpConfigOption,
  type AcpDriver,
  type AcpDriverConfig,
  type AcpSession,
  type AcpSessionUpdate,
  type AcpUpdateEvent,
  type AcpWatchPromptOutcome,
  createAcpDriver,
} from 'stitchkit/agent-executor/acp';
import { isAntigravityProfileBinding } from '../../config/antigravityProfileSchema.ts';
import { verifyManagedLaunchRecipe } from '../../config/launchRecipes.ts';
import { ContentProducer } from '../../content/producer.ts';
import {
  antigravityContextApi,
  latestAntigravityCheckpointMarker,
} from '../../context/antigravity.ts';
import {
  applyContextCommands,
  NativeContextPump,
  observeContextCompletion,
  observeContextFailure,
} from '../../context/pump.ts';
import { contextMutationPending } from '../../context/store.ts';
import { delegatedAntigravityOptions } from '../../delegation/antigravity.ts';
import { recordDelegationApplied } from '../../delegation/evidence.ts';
import { delegationStopped } from '../../delegation/stopRecord.ts';
import { processEnv } from '../../env.ts';
import { tryNativeAdmission } from '../../runtime/admission.ts';
import {
  consumeBackgroundStopHint,
  listSessionBackgroundProcesses,
} from '../../runtime/backgroundProcesses.ts';
import { assertInferenceFreeCreate } from '../../runtime/creation.ts';
import { readEnvOverlayRecord } from '../../runtime/envOverlay.ts';
import { inputTurnId, readRuntimeInput, writeRuntimeInput } from '../../runtime/input.ts';
import { registerRuntimeOwnership } from '../../runtime/ownership.ts';
import { assertHostProcessSandboxAvailable } from '../../runtime/processSandbox.ts';
import {
  NATIVE_RUNTIME_TTL_MS,
  type NativeStartupPhase,
  NativeStartupPhaseSchema,
  type NativeUsageLimit,
} from '../../runtime/projectionSchema.ts';
import { mergeStricterSandboxPolicy } from '../../runtime/sandboxSchema.ts';
import type { ManagedRuntimeSnapshot } from '../../runtime/schema.ts';
import { seedNativeSelection } from '../../runtime/selection.ts';
import {
  ManagedRuntimeStatusWriter,
  readPriorManagedRuntimeSnapshot,
} from '../../runtime/status.ts';
import { readRuntimeSteer, writeRuntimeSteer } from '../../runtime/steer.ts';
import { nativeContextWake } from '../../runtime/wake.ts';
import { sleepBlocksStart } from '../../session/sleep/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { linkAbortSignal } from '../../util/abort.ts';
import { HOME } from '../../util/home.ts';
import { log } from '../../util/log.ts';
import { isRecord } from '../../util/record.ts';
import { sanitizeRuntimeErrorMessage } from '../../util/redactText.ts';
import { VERSION } from '../../util/version.ts';
import { verifySessionProfile } from '../claude/namedProfiles.ts';
import type { ControlCommand } from '../claude/native/commandSchema.ts';
import {
  claudeCommands,
  type SupportedCommand,
  writeClaudeCommands,
} from '../claude/native/commands.ts';
import { grantIdentity } from '../launch/identityEnv.ts';
import {
  antigravityAutoFallbackMode,
  buildAntigravityDriverConfig,
  isUnsupportedAntigravityAutoMode,
} from './acpMeta.ts';
import { detectAntigravityQuotaError } from './background.ts';
import { AntigravityBackgroundTranscriptSync } from './backgroundSync.ts';
import { AntigravityBackgroundWaitTracker } from './backgroundWait.ts';
import { retiredModelRefusal, writeAntigravityCatalog } from './catalog.ts';
import { readAcpElicitation } from './elicitation.ts';
import { AntigravityInputReceipts } from './inputReceipts.ts';
import { LiveTurnUsageTracker } from './liveUsage.ts';
import {
  type AntigravityMailboxes,
  applyAntigravityInterrupt,
  applyAntigravityMode,
  applyAntigravityResponse,
  applyAntigravitySelectionForTurn,
  applyAntigravitySteer,
  buildAntigravityTurnParts,
} from './mailboxes.ts';
import { antigravityLaunchOptions } from './namedProfiles.ts';
import { restoreAntigravityPlanFromTranscript } from './plan.ts';
import {
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_MULTIPROFILE_MIN_VERSION,
  fromAcpMode,
  preflightAntigravity,
  readAntigravityVersion,
} from './preflight.ts';
import { AntigravityProjection } from './projection.ts';
import { AntigravityPromptWatchdog } from './promptWatchdog.ts';
import {
  type SubagentDiscoveryStamps,
  syncAntigravitySubagents,
} from './subagentDiscovery.ts';
import {
  antigravitySessionDataDir,
  extractSubagentInvocationsFromTranscript,
  subagentTranscriptStamp,
} from './subagents.ts';
import { SubagentTelemetryCache } from './subagentTelemetry.ts';
import { AntigravityToolOutputBackfill } from './toolOutputBackfill.ts';
import { antigravityTranscriptPath } from './transcript.ts';
import {
  createAntigravityWatchPromptOutcome,
  hasAntigravityPlannerResponseDoneAfter,
  readAntigravityLastStepIndex,
} from './turnOutcome.ts';
import type { AntigravityTurnOutcomeResult } from './turnOutcomeParse.ts';

/**
 * The single-writer owner of one Antigravity ACP session, built on `stitchkit/agent-executor/acp`.
 *
 * All ACP v1 protocol framing, JSON-RPC correlation, turn deltas, permission replies and
 * `session/load` resume live in `stitchkit/agent-executor/acp`. This owner bridges StitchMux's
 * durable mailboxes (`input`, `response`, `interrupt`, `permission-mode`, `selection`, `history`)
 * onto that driver without duplicating any ACP transport code.
 */
const DEFAULT_AUTONOMOUS_SETTLE_MS = 1_500;
const DEFAULT_STOP_UNRESPONSIVE_MS = 15_000;
const BG_PROCESS_RECONCILE_MS = 2_000;
const ANTIGRAVITY_RESUME_MAX_ATTEMPTS = 2;
const DEFAULT_RESUME_RETRY_DELAY_MS = 500;
const ACP_OPEN_TIMEOUT_RE =
  /\b(?:initialize|session\/(?:resume|load))\s+had\s+no\s+answer\s+within\s+\d+\s*ms\b/i;
const SUBAGENT_REFRESH_TOOLS = new Set([
  'invoke_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'swarm_wait',
  'post_message',
]);

/**
 * Whether an `open()` failure during Antigravity `session/resume` is a local ACP RPC timeout
 * (for example stalled OAuth/CodeAssist bootstrap immediately after host sleep) that is safe to
 * retry once with a fresh ACP worker process.
 */
export function isRetryableAntigravityResumeTimeout(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    if (ACP_OPEN_TIMEOUT_RE.test(message)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Extract normalized slash commands from an ACP `available_commands_update` notification. */
export function extractAcpAvailableCommands(
  update: AcpSessionUpdate,
): ControlCommand[] | null {
  if (update.sessionUpdate !== 'available_commands_update') return null;
  if (!Array.isArray(update.availableCommands)) return null;
  const list: SupportedCommand[] = [];
  const seen = new Set<string>();
  for (const entry of update.availableCommands) {
    if (!isRecord(entry)) continue;
    const normalized =
      typeof entry.name === 'string' ? entry.name.trim().replace(/^\/+/, '') : '';
    if (normalized.length === 0) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description =
      typeof entry.description === 'string' ? entry.description : undefined;
    const argumentHint =
      isRecord(entry.input) && typeof entry.input.hint === 'string'
        ? entry.input.hint
        : undefined;
    list.push({
      name: normalized,
      ...(description !== undefined ? { description } : {}),
      ...(argumentHint !== undefined ? { argumentHint } : {}),
    });
  }
  return claudeCommands(list);
}

export class AntigravityOwner {
  private admitted: {
    content: ContentProducer;
    projection: AntigravityProjection;
  } | null = null;
  private writer: ManagedRuntimeStatusWriter;
  private readonly inputReceipts: AntigravityInputReceipts;
  private driver: AcpDriver | null = null;
  private acpSession: AcpSession | null = null;
  private activeTurn: AgentEngineTurn | null = null;
  private activeTurnId: string | null = null;
  private midTurnSteerOp: {
    operationId: string;
    generation: string;
    turnId: string;
  } | null = null;
  private turnText = '';
  private hadToolCalls = false;
  private activeCompactTurnId: string | null = null;
  private availableCommands: ControlCommand[] | null = null;
  private failure: unknown = null;
  private dispatched: string | null = null;
  private lastPublished = 0;
  private lastSequence = -1;
  private lastBgReconcile = 0;
  private autonomousTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private stopUnresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundWait = new AntigravityBackgroundWaitTracker();
  private backgroundSync = new AntigravityBackgroundTranscriptSync();
  private promptWatchdog: AntigravityPromptWatchdog;
  private priorSnapshotBeforeOpen: ManagedRuntimeSnapshot | null = null;
  private dataDir: string | null = null;
  private turnBaselineStep = -1;
  private retriedTransient404 = false;
  private subagentStamps: SubagentDiscoveryStamps = { db: '', transcript: '', swarm: '' };
  private subagentTelemetry = new SubagentTelemetryCache();
  private liveUsage = new LiveTurnUsageTracker();
  private toolOutputBackfill = new AntigravityToolOutputBackfill();
  private resolvedFiles = new Map<string, Uint8Array>();
  private abort = new AbortController();
  private detachExternalAbort: (() => void) | null = null;
  private contextPump: NativeContextPump;
  private generation: string;

  constructor(
    private m: MachineConfig,
    private session: Session,
    private report: (error: unknown) => Promise<void>,
    private driverFactory: typeof createAcpDriver = createAcpDriver,
    private autonomousSettleMs = DEFAULT_AUTONOMOUS_SETTLE_MS,
    private resumeRetryDelayMs = DEFAULT_RESUME_RETRY_DELAY_MS,
    private timers?: {
      readonly promptWatchdog?: AntigravityPromptWatchdog;
      readonly stopUnresponsiveMs?: number;
    },
  ) {
    this.generation = session.registrationGeneration ?? crypto.randomUUID();
    this.writer = new ManagedRuntimeStatusWriter(m, session);
    this.inputReceipts = new AntigravityInputReceipts(m, session);
    this.promptWatchdog = timers?.promptWatchdog ?? new AntigravityPromptWatchdog();
    this.contextPump = new NativeContextPump((error) => {
      void this.report(error);
    });
  }

  private get observation() {
    if (!this.admitted)
      throw new Error('Antigravity content requires an admitted ACP session');
    return this.admitted;
  }

  private get mailboxes(): AntigravityMailboxes {
    return {
      m: this.m,
      session: this.session,
      generation: this.generation,
      acpSession: this.acpSession,
      activeTurn: () => this.activeTurn,
      isTurnBusy: () => this.activeTurn !== null && this.activeTurnId !== null,
      projection: this.observation.projection,
      resolvedFiles: this.resolvedFiles,
      syncConfigState: (options, source, turnId) =>
        this.syncConfigState(options, source, turnId),
      publishNow: () => this.publishNow(),
      report: this.report,
      onInterruptAccepted: (turnId) => this.armStopUnresponsiveTimer(turnId),
      onSteerSubmitted: (op) => {
        this.midTurnSteerOp = op;
      },
    };
  }

  /** The session after ACP admission — carries the real `nativeSession.id` from `session/new`. */
  get identity(): Session {
    return this.session;
  }

  /** Fatal stream/session error, checked by the supervising loop on every tick. */
  get failed(): unknown {
    return this.failure;
  }

  async open(signal?: AbortSignal): Promise<void> {
    this.detachExternalAbort = linkAbortSignal(signal, this.abort);
    try {
      this.abort.signal.throwIfAborted();
      if (!this.session.registrationGeneration)
        throw new Error('Antigravity runtime requires a managed registration');
      verifyManagedLaunchRecipe(this.m, this.session);
      verifySessionProfile(this.m, this.session);
      const delegated = delegatedAntigravityOptions(this.session);
      const sandboxProfile = mergeStricterSandboxPolicy(
        this.session.sandbox,
        delegated?.sandboxProfile,
      );
      if (sandboxProfile !== undefined) {
        await assertHostProcessSandboxAvailable(this.m, { signal: this.abort.signal });
      }
      assertInferenceFreeCreate(
        this.session,
        sandboxProfile === undefined ? {} : { processSandboxAvailable: true },
      );
      const binding = isAntigravityProfileBinding(this.session.profile)
        ? this.session.profile
        : undefined;
      const launch = antigravityLaunchOptions(this.m, binding);
      this.dataDir = launch.dataDir;
      this.priorSnapshotBeforeOpen =
        this.session.nativeSession?.runtime === 'antigravity'
          ? readPriorManagedRuntimeSnapshot(this.m, this.session)
          : null;
      const executable = await preflightAntigravity(this.m, this.session.flags, {
        minVersion: launch.forceFileStorage
          ? ANTIGRAVITY_MULTIPROFILE_MIN_VERSION
          : ANTIGRAVITY_MIN_VERSION,
        dataDir: launch.dataDir,
      });
      const probe = await readAntigravityVersion(executable);
      this.abort.signal.throwIfAborted();
      const version = probe.ok ? probe.version : 'unknown';

      const sessionEnv: Record<string, string> = {
        ...launch.extraEnv,
        ...Object.fromEntries(
          ['STITCHMUX_CONFIG', 'STITCHMUX_CACHE_DIR', 'STITCHMUX_DATA_DIR'].flatMap(
            (name) => (processEnv[name] === undefined ? [] : [[name, processEnv[name]]]),
          ),
        ),
        STITCHMUX_STATE_DIR: this.m.stateDir,
      };
      if (this.session.delegation === undefined) {
        const envOverlay = readEnvOverlayRecord(this.m, this.session);
        if (envOverlay !== null) Object.assign(sessionEnv, envOverlay);
      }
      grantIdentity(sessionEnv, this.m, this.session);

      const watchPromptOutcome = this.buildWatchPromptOutcome(launch.dataDir);

      const buildDriverConfig = (autoFallback?: {
        mode: string | null;
      }): AcpDriverConfig =>
        buildAntigravityDriverConfig({
          m: this.m,
          session: this.session,
          executable,
          dirFlags: launch.dirFlags,
          dataDir: launch.dataDir,
          extraEnv: sessionEnv,
          delegated,
          sandboxProfile,
          ...(autoFallback === undefined
            ? {}
            : { modeOverride: autoFallback.mode, dangerouslySkipPermissions: true }),
          resolveFile: async (reference) => {
            const bytes = this.resolvedFiles.get(reference);
            if (bytes === undefined)
              throw new Error(
                `Attached image ${reference} is not retained for this turn`,
              );
            return bytes;
          },
          onUpdate: (event) => this.handleAcpUpdate(event),
          watchPromptOutcome,
          onDelegatedUnrejectableRequest: async () => {
            if (this.activeTurn !== null) {
              await this.activeTurn.interrupt().catch(() => undefined);
            }
          },
        });
      let driverConfig = buildDriverConfig();
      this.driver = this.driverFactory(driverConfig);

      const resumedId =
        this.session.nativeSession?.runtime === 'antigravity'
          ? this.session.nativeSession.id
          : undefined;
      const openInput = {
        profile: {
          engine: 'acp' as const,
          profileId: launch.profileId,
          home: HOME,
          env: sessionEnv,
        },
        cwd: this.session.dir,
        ...(resumedId === undefined ? {} : { nativeThreadId: resumedId }),
        onStartupPhase: (rawPhase: string) => {
          const parsed = NativeStartupPhaseSchema.safeParse(rawPhase);
          if (parsed.success) {
            this.publishStartupPhase(parsed.data, version);
          }
        },
        signal: this.abort.signal,
      };
      if (resumedId !== undefined) {
        this.publishStartupPhase('resuming', version);
      }
      const maxAttempts = resumedId === undefined ? 1 : ANTIGRAVITY_RESUME_MAX_ATTEMPTS;
      let acpSession: AcpSession | undefined;
      let retriedAutoFallback = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          acpSession = await this.driver.open(openInput);
          break;
        } catch (error: unknown) {
          const refused = retiredModelRefusal(error);
          if (refused !== null) throw refused;
          if (
            !retriedAutoFallback &&
            delegated === null &&
            sandboxProfile === undefined &&
            driverConfig.mode === 'auto' &&
            !this.abort.signal.aborted &&
            isUnsupportedAntigravityAutoMode(error)
          ) {
            retriedAutoFallback = true;
            const fallbackMode = antigravityAutoFallbackMode(error);
            log.warn({
              msg: 'antigravity ACP omits auto mode; reopening with --dangerously-skip-permissions',
              name: this.session.name,
              fallbackMode: fallbackMode ?? 'default',
            });
            driverConfig = buildDriverConfig({ mode: fallbackMode });
            this.driver = this.driverFactory(driverConfig);
            attempt -= 1;
            continue;
          }
          if (
            attempt < maxAttempts &&
            !this.abort.signal.aborted &&
            isRetryableAntigravityResumeTimeout(error)
          ) {
            log.warn({
              msg: 'antigravity ACP resume timed out; retrying once with fresh worker',
              name: this.session.name,
              attempt,
              err: sanitizeRuntimeErrorMessage(error),
            });
            await this.report(error).catch(() => undefined);
            await sleepAbortable(this.resumeRetryDelayMs, this.abort.signal);
            continue;
          }
          throw error;
        }
      }
      if (acpSession === undefined) {
        throw new Error('Antigravity ACP session failed to open');
      }
      this.acpSession = acpSession;
      this.abort.signal.throwIfAborted();
      if (resumedId !== undefined && acpSession.nativeThreadId !== resumedId)
        throw new Error('Antigravity resumed a different ACP conversation');

      const nativeSession = {
        runtime: 'antigravity' as const,
        id: acpSession.nativeThreadId,
        version,
      };
      const admitted = { ...this.session, nativeSession };
      this.session = admitted;
      const providerPid = acpSession.providerPid ?? process.pid;
      const content = new ContentProducer(this.m, admitted, this.generation);
      this.admitted = {
        content,
        projection: new AntigravityProjection(
          this.m,
          admitted,
          content.buffer,
          this.generation,
          providerPid,
        ),
      };
      if (admitted.delegation !== undefined) {
        await registerRuntimeOwnership(this.m, admitted, providerPid);
      } else if (acpSession.providerPid !== undefined) {
        await registerRuntimeOwnership(this.m, admitted, acpSession.providerPid).catch(
          (error) => {
            log.warn({
              msg: 'native antigravity ownership registration skipped',
              name: admitted.name,
              err: String(error),
            });
          },
        );
      }
      // Clients may read native items immediately on observing ready.
      await content.writer.flushPending();

      if (admitted.delegation === undefined) {
        if (this.availableCommands !== null) {
          await writeClaudeCommands(this.m, admitted, this.availableCommands);
        } else if (acpSession.commands.length > 0) {
          await writeClaudeCommands(
            this.m,
            admitted,
            claudeCommands(acpSession.commands.map((name) => ({ name }))),
          );
        }
      }

      await this.syncConfigState(acpSession.configOptions, 'admission', null);
      await this.seedInitialSelection(acpSession.configOptions);

      // Reconcile any mailbox entry left behind by a previous owner process before going ready:
      // - `dispatching` (interrupted before `accepted`) stays `uncertain` so no duplicate turn runs.
      // - `accepted` without `terminal` belongs to a dead ACP process and would otherwise deadlock
      //   all future mail delivery once this fresh owner starts with `turn: null`.
      const priorInput = readRuntimeInput(this.m, this.session);
      if (priorInput?.phase === 'dispatching') {
        await writeRuntimeInput(this.m, this.session, {
          ...priorInput,
          phase: 'uncertain',
        });
      } else if (priorInput?.phase === 'accepted' && priorInput.terminal === undefined) {
        const priorTurnId = inputTurnId(priorInput);
        const priorSnapshot =
          this.priorSnapshotBeforeOpen ??
          readPriorManagedRuntimeSnapshot(this.m, admitted);
        if (
          priorSnapshot?.turn?.id === priorTurnId &&
          priorSnapshot.turn.status !== 'inProgress'
        ) {
          await writeRuntimeInput(this.m, this.session, {
            ...priorInput,
            terminal: priorSnapshot.turn.status,
          });
        } else {
          await writeRuntimeInput(this.m, this.session, {
            ...priorInput,
            terminal: 'interrupted',
          });
          if (
            priorSnapshot?.turn?.id === priorTurnId &&
            priorSnapshot.turn.status === 'inProgress'
          ) {
            this.observation.projection.failTurn(
              priorTurnId,
              'interrupted',
              'owner-restarted',
            );
            this.observation.content.publish();
            await content.writer.flushPending();
          }
        }
      }

      const transcriptPath = antigravityTranscriptPath(admitted, this.m);
      const restoredPlan = restoreAntigravityPlanFromTranscript(transcriptPath);
      if (restoredPlan !== null) this.observation.projection.setPlan(restoredPlan);
      this.subagentStamps.transcript = subagentTranscriptStamp(transcriptPath);
      this.toolOutputBackfill.seedBaseline(transcriptPath);
      this.backgroundSync.seedBaseline(transcriptPath, admitted.nativeSession.id);
      this.observation.projection.seedSubagentMeta(
        extractSubagentInvocationsFromTranscript(transcriptPath),
      );
      this.refreshSubagents(true);

      this.abort.signal.throwIfAborted();
      this.observation.projection.ready();
      await recordDelegationApplied(this.m, admitted);
      this.abort.signal.throwIfAborted();
      await this.publishNow();
      this.serveContext(this.abort.signal);
    } catch (error) {
      this.detachExternalAbort?.();
      throw error;
    }
  }

  async tick(): Promise<void> {
    if (this.failure !== null) throw this.failure;
    await applyAntigravityMode(this.mailboxes);
    await applyAntigravityResponse(this.mailboxes);
    await applyAntigravityInterrupt(this.mailboxes);
    await applyAntigravitySteer(this.mailboxes);
    this.applyBackgroundStopHint();
    this.syncBackgroundFromTranscript(antigravityTranscriptPath(this.session, this.m));
    await this.reconcileBackgroundTasks();
    this.pollLiveTurnUsage();
    this.flushPendingToolOutputs(false);
    this.refreshSubagents(false);
    await this.maybeEnterBackgroundWait();
    await this.checkPromptWatchdog();
    if (this.failure !== null) throw this.failure;
    if (this.hasPendingInput()) {
      await tryNativeAdmission(this.m, this.session, async () => {
        await this.applyInput();
      });
    }
    const snap = this.observation.projection.snapshot();
    if (Date.now() - this.lastPublished >= 1_000 || snap.sequence !== this.lastSequence) {
      this.observation.projection.touch();
      await this.publishNow();
    }
    this.observation.content.publish();
  }

  private hasPendingInput(): boolean {
    if (!this.acpSession || this.activeCompactTurnId !== null) return false;
    if (this.activeTurn !== null && this.activeTurnId !== null) return false;
    if (this.observation.projection.snapshot().state !== 'idle') return false;
    const input = readRuntimeInput(this.m, this.session);
    return input?.phase === 'queued' && input.nativeId !== this.dispatched;
  }

  async close(): Promise<void> {
    this.detachExternalAbort?.();
    this.clearAutonomousTimer();
    this.clearBackgroundWaitTimer();
    this.clearStopUnresponsiveTimer();
    this.promptWatchdog.disarm();
    this.abort.abort();
    try {
      try {
        await this.contextPump.close();
      } finally {
        await this.acpSession?.close();
      }
    } finally {
      this.acpSession = null;
      this.activeTurn = null;
      this.activeTurnId = null;
      this.midTurnSteerOp = null;
      this.turnText = '';
      this.hadToolCalls = false;
      this.backgroundWait.reset();
      this.activeCompactTurnId = null;
      this.priorSnapshotBeforeOpen = null;
      this.resolvedFiles.clear();
      if (this.admitted) {
        const { projection, content } = this.admitted;
        this.admitted = null;
        projection.unavailable('stopped');
        await this.writer.write(projection.snapshot()).catch(() => undefined);
        await content.close().catch(() => undefined);
      }
    }
  }

  private async publishNow(): Promise<void> {
    const snap = this.observation.projection.snapshot();
    this.observation.content.publish();
    // A concurrent tick can publish while the ACP pump is still settling this turn.
    // Readers waking on completion must see both the input receipt and the final content.
    if (snap.turn !== null && snap.turn.status !== 'inProgress') {
      await Promise.all([
        this.inputReceipts.flush(),
        this.observation.content.writer.flushPending(),
      ]);
    }
    this.lastPublished = Date.now();
    this.lastSequence = snap.sequence;
    await this.writer.write(snap);
  }

  private serveContext(signal: AbortSignal): void {
    this.contextPump.start(signal, async (contextSignal) => {
      const api = antigravityContextApi(this.m, this.session, (inner) =>
        this.compactTurn(inner),
      );
      const wake = nativeContextWake(this.m, this.session, contextSignal);
      let pending = false;
      try {
        while (!contextSignal.aborted) {
          if (wake.changed() || pending) {
            await applyContextCommands(
              this.m,
              this.session,
              this.generation,
              api,
              contextSignal,
              () => this.publishContextBoundary(),
            );
            pending = contextMutationPending(this.m, this.session);
          }
          await wake.wait(pending ? 200 : 60_000);
        }
      } finally {
        wake.close();
      }
    });
  }

  private async compactTurn(signal: AbortSignal): Promise<void> {
    const session = this.acpSession;
    if (!session || this.activeTurn !== null) {
      throw new Error('Antigravity session is not idle for compaction');
    }
    const nativeId = `compact-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const transcriptPath = antigravityTranscriptPath(this.session, this.m);
    this.activeCompactTurnId = nativeId;
    this.beginLogicalTurn(nativeId, transcriptPath);
    this.observation.projection.startTurn(nativeId, startedAt, { compacting: true });
    await this.publishNow();
    let turn: AgentEngineTurn;
    try {
      turn = await session.startTurn({
        turnId: nativeId,
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: '/compact' }],
      });
    } catch (error) {
      this.activeCompactTurnId = null;
      this.activeTurnId = null;
      this.clearStopUnresponsiveTimer();
      this.promptWatchdog.disarm();
      this.backgroundWait.reset();
      this.liveUsage.clear();
      this.observation.projection.failTurn(
        nativeId,
        'failed',
        error instanceof Error ? error.message : String(error),
        'runtime_error',
      );
      this.observation.content.publish();
      await this.observation.content.writer.flushPending().catch(() => undefined);
      await this.publishNow().catch(() => undefined);
      throw error;
    }
    this.activeTurn = turn;
    // Drain asynchronously so `applyContextCommands` releases `withNativeAdmission` immediately
    // after `startTurn` instead of blocking deferred `message.send` for the full compaction turn.
    void this.drainTurn(turn);
    signal.throwIfAborted();
  }

  private async settleCompactTurn(
    turnId: string,
    outcome: 'completed' | 'interrupted' | 'failed',
  ): Promise<void> {
    if (this.activeCompactTurnId !== turnId) return;
    this.activeCompactTurnId = null;
    const marker = latestAntigravityCheckpointMarker(
      antigravityTranscriptPath(this.session, this.m),
    );
    if (marker !== null) {
      await observeContextCompletion(this.m, this.session, this.generation, marker, () =>
        this.publishContextBoundary(),
      ).catch(() => undefined);
    }
    if (outcome !== 'completed') {
      await observeContextFailure(this.m, this.session, this.generation).catch(
        () => undefined,
      );
    }
  }

  private async publishContextBoundary(): Promise<void> {
    if (!this.admitted) return;
    this.admitted.content.buffer.resetContext();
    this.admitted.content.publish();
    await this.admitted.content.writer.flushPending();
  }

  private pollLiveTurnUsage(): void {
    if (!this.admitted) return;
    const update = this.liveUsage.poll(antigravityTranscriptPath(this.session, this.m));
    if (update !== null) {
      this.admitted.projection.recordTurnUsage(update.turnId, update.body, update.usage);
    }
  }

  private refreshSubagents(force: boolean): void {
    const parentId = this.session.nativeSession?.id;
    if (!parentId || !this.admitted) return;
    const projection = this.admitted.projection;
    const snap = projection.snapshot();
    const parentContext =
      snap.contextUsage !== undefined
        ? {
            model:
              snap.nativeSelection?.model.model ??
              this.session.modelSelection?.model ??
              null,
            limitTokens: snap.contextUsage.limitTokens,
          }
        : null;
    const subagents = syncAntigravitySubagents({
      dataDir: antigravitySessionDataDir(this.session, this.m),
      parentId,
      transcriptPath: antigravityTranscriptPath(this.session, this.m),
      force,
      stamps: this.subagentStamps,
      current: snap.subagents ?? [],
      known: projection.knownSubagents,
      seed: (entries) => projection.seedSubagentMeta(entries),
      parentContext,
      cache: this.subagentTelemetry,
    });
    if (subagents !== null) projection.setSubagents(subagents);
  }

  private async syncConfigState(
    configOptions: readonly AcpConfigOption[],
    source: 'admission' | 'settings',
    turnId: string | null,
  ): Promise<void> {
    await writeAntigravityCatalog(
      this.m,
      this.session,
      configOptions,
      this.acpSession?.initialized.agentCapabilities?.promptCapabilities?.image === true,
      this.acpSession?.sessionMeta,
    );
    const modelOpt = configOptions.find((option) => option.category === 'model');
    const effortOpt = configOptions.find((option) => option.category === 'thought_level');
    const modeOpt = configOptions.find((option) => option.category === 'mode');
    if (modelOpt?.currentValue) {
      this.observation.projection.setSelection(
        { provider: 'antigravity', model: modelOpt.currentValue },
        effortOpt?.currentValue,
        source,
        turnId,
      );
    }
    this.observation.projection.setPermissionMode(fromAcpMode(modeOpt?.currentValue));
  }

  private async seedInitialSelection(
    configOptions: readonly AcpConfigOption[],
  ): Promise<void> {
    const modelOpt = configOptions.find((option) => option.category === 'model');
    const effortOpt = configOptions.find((option) => option.category === 'thought_level');
    const modelId = modelOpt?.currentValue ?? this.session.modelSelection?.model;
    if (!modelId) return;
    await seedNativeSelection(this.m, this.session, {
      runtime: 'antigravity',
      model: { provider: 'antigravity', model: modelId },
      ...(effortOpt?.currentValue ? { effort: effortOpt.currentValue } : {}),
    });
  }

  private clearAutonomousTimer(): void {
    if (this.autonomousTimer !== null) {
      clearTimeout(this.autonomousTimer);
      this.autonomousTimer = null;
    }
  }

  private scheduleAutonomousFinalize(): void {
    this.clearAutonomousTimer();
    this.autonomousTimer = setTimeout(() => {
      this.autonomousTimer = null;
      if (this.abort.signal.aborted || !this.admitted) return;
      if (this.admitted.projection.finalizeAutonomousTurn()) {
        void this.publishNow().catch(() => undefined);
      }
    }, this.autonomousSettleMs);
  }

  private handleAcpUpdate(event: AcpUpdateEvent): void {
    if (this.abort.signal.aborted) return;
    const advertisedCommands = extractAcpAvailableCommands(event.update);
    if (advertisedCommands !== null) {
      this.availableCommands = advertisedCommands;
      if (this.admitted && this.session.delegation === undefined) {
        void writeClaudeCommands(this.m, this.session, advertisedCommands).catch(
          () => undefined,
        );
      }
    }
    if (event.duringActiveTurn || !this.admitted) return;
    if (event.deltas.length === 0) return;
    const projection = this.admitted.projection;
    const transcriptPath = antigravityTranscriptPath(this.session, this.m);
    let touchedAutonomous = false;
    for (const rawDelta of event.deltas) {
      const normalized =
        rawDelta.type === 'tool-result'
          ? { ...rawDelta, turnId: projection.snapshot().turn?.id ?? 'post-settle' }
          : rawDelta;
      const delta = this.enrichToolDelta(normalized, transcriptPath);
      const result = projection.applyPostSettleDelta(delta);
      if (result.openedAutonomousTurn || projection.hasOpenAutonomousTurn()) {
        touchedAutonomous = true;
      }
      if (delta.type === 'tool-result' && SUBAGENT_REFRESH_TOOLS.has(delta.toolName)) {
        this.refreshSubagents(true);
      }
    }
    this.flushPendingToolOutputs(false);
    if (touchedAutonomous) this.scheduleAutonomousFinalize();
    void this.publishNow().catch(() => undefined);
  }

  /**
   * Decline an `elicitation/create` this session cannot put in front of an operator (URL mode, a
   * form StitchKit could not project, more questions than a pending request holds). The agent is
   * blocked until it gets an answer; a declined question lets it go on, a stranded one does not.
   */
  private async declineUnshownElicitation(
    delta: Extract<ExecutorDelta, { type: 'request' }>,
  ): Promise<void> {
    log.warn({
      msg: 'antigravity elicitation cannot be shown; declining it',
      name: this.session.name,
      requestId: delta.interactionId,
    });
    try {
      await this.acpSession?.respond(delta.interactionId, {
        kind: 'deny',
        message: 'This question cannot be shown to the operator',
      });
    } catch (error) {
      log.warn({
        msg: 'antigravity elicitation decline failed',
        name: this.session.name,
        requestId: delta.interactionId,
        err: String(error),
      });
    }
  }

  private enrichToolDelta(
    delta: ExecutorDelta,
    transcriptPath: string | null,
  ): ExecutorDelta {
    if (delta.type === 'tool-call') {
      this.toolOutputBackfill.recordCall(delta);
      return delta;
    }
    if (delta.type === 'tool-result') {
      const recovered = this.toolOutputBackfill.resolveOnResult(delta, transcriptPath);
      if (recovered !== undefined) return { ...delta, output: recovered };
    }
    return delta;
  }

  private flushPendingToolOutputs(force: boolean): boolean {
    if (!this.admitted || !this.toolOutputBackfill.hasPending()) return false;
    const transcriptPath = antigravityTranscriptPath(this.session, this.m);
    const matches = this.toolOutputBackfill.pollPending(
      transcriptPath,
      Date.now(),
      force,
    );
    if (matches.length === 0) return false;
    let sawSubagent = false;
    for (const match of matches) {
      this.admitted.projection.backfillToolOutput(match);
      if (SUBAGENT_REFRESH_TOOLS.has(match.toolName)) sawSubagent = true;
    }
    if (sawSubagent) this.refreshSubagents(true);
    return true;
  }

  private applyBackgroundStopHint(): void {
    if (!this.admitted) return;
    const hint = consumeBackgroundStopHint(this.m, this.session);
    if (hint === null) return;
    this.admitted.projection.markBackgroundTaskStopped(
      { callId: hint.callId, taskId: hint.taskId },
      hint.stoppedAt,
    );
  }

  private syncBackgroundFromTranscript(
    transcriptPath: string | null,
    force = false,
  ): boolean {
    if (!this.admitted) return false;
    const projection = this.admitted.projection;
    const pendingCommands = projection.pendingInFlightCommands();
    const hasRunningTasks = projection.hasRunningBackgroundTasks();
    if (pendingCommands.length === 0 && !hasRunningTasks) return false;
    const events = this.backgroundSync.poll({
      transcriptPath,
      ownSessionId: this.session.nativeSession?.id ?? null,
      pendingCommands,
      hasRunningTasks,
      force,
    });
    if (events.promoted.length === 0 && events.exited.length === 0) return false;
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const item of events.promoted) {
      if (
        projection.promoteBackgroundCommand({
          callId: item.callId,
          taskId: item.taskId,
          outputPath: item.outputPath,
          nowIso,
        })
      ) {
        changed = true;
      }
      if (this.backgroundWait.markToolBackgrounded(item.callId)) {
        changed = true;
      }
    }
    for (const item of events.exited) {
      if (projection.markBackgroundTaskExited(item.taskId, nowIso, item.exitCode)) {
        changed = true;
      }
    }
    if (
      changed &&
      this.activeTurn !== null &&
      this.activeTurnId !== null &&
      this.backgroundWait.awaitingSettle &&
      this.activeCompactTurnId === null
    ) {
      this.scheduleBackgroundWaitCheck();
    }
    return changed;
  }

  private async reconcileBackgroundTasks(): Promise<void> {
    if (!this.admitted?.projection.hasRunningBackgroundTasks()) return;
    const now = Date.now();
    if (now - this.lastBgReconcile < BG_PROCESS_RECONCILE_MS) return;
    this.lastBgReconcile = now;
    const procs = await listSessionBackgroundProcesses(this.m, this.session, {
      signal: this.abort.signal,
    }).catch(() => null);
    if (procs === null || !this.admitted) return;
    this.admitted.projection.reconcileBackgroundProcesses(procs, now);
  }

  private clearBackgroundWaitTimer(): void {
    if (this.backgroundWaitTimer !== null) {
      clearTimeout(this.backgroundWaitTimer);
      this.backgroundWaitTimer = null;
    }
  }

  private scheduleBackgroundWaitCheck(): void {
    this.clearBackgroundWaitTimer();
    const delay = Math.max(
      20,
      this.backgroundWait.msUntilEligible(Date.now(), this.autonomousSettleMs),
    );
    this.backgroundWaitTimer = setTimeout(() => {
      this.backgroundWaitTimer = null;
      void this.maybeEnterBackgroundWait().catch(() => undefined);
    }, delay);
  }

  private publishStartupPhase(phase: NativeStartupPhase, version: string): void {
    if (this.abort.signal.aborted) return;
    if (this.admitted !== null) {
      if (this.admitted.projection.setStartupPhase(phase)) {
        void this.publishNow().catch(() => undefined);
      }
      return;
    }
    if (this.session.registrationGeneration === undefined) return;
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const snapshot: ManagedRuntimeSnapshot = {
      protocol: 1,
      provider: 'antigravity',
      machine: this.m.rcPrefix,
      session: this.session.name,
      threadId: this.session.uuid,
      generation: this.generation,
      registrationGeneration: this.session.registrationGeneration,
      ...(this.session.nativeSession === undefined
        ? {}
        : { nativeSession: this.session.nativeSession }),
      ...(this.priorSnapshotBeforeOpen?.account === undefined
        ? {}
        : { account: this.priorSnapshotBeforeOpen.account }),
      nativeSelection: null,
      sequence: 0,
      pid: process.pid,
      providerPid: process.pid,
      version: version.slice(0, 64) || VERSION,
      connected: false,
      state: 'unknown',
      reason: 'starting',
      startupPhase: phase,
      observedAt,
      expiresAt: new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString(),
      turn: this.priorSnapshotBeforeOpen?.turn ?? null,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
    };
    void this.writer.write(snapshot).catch(() => undefined);
  }

  private buildWatchPromptOutcome(dataDir: string): AcpWatchPromptOutcome {
    const observedByTurn = new Map<string, AntigravityTurnOutcomeResult>();
    const outcomeKey = (turnId: string, generation: number) => `${turnId}:${generation}`;
    const baseHook = createAntigravityWatchPromptOutcome({
      dataDir,
      onOutcome: (meta, ctx) => {
        observedByTurn.set(outcomeKey(ctx.turnId, ctx.generation), meta);
      },
    });
    return async (ctx) => {
      const key = outcomeKey(ctx.turnId, ctx.generation);
      const baseCheck = await baseHook(ctx);
      return async (result) => {
        observedByTurn.delete(key);
        let override: Awaited<ReturnType<typeof baseCheck>>;
        let meta: AntigravityTurnOutcomeResult | undefined;
        try {
          override = await baseCheck(result);
        } finally {
          meta = observedByTurn.get(key);
          observedByTurn.delete(key);
        }
        if (override === undefined) return undefined;
        if (
          meta?.transientResume === true &&
          !this.retriedTransient404 &&
          this.activeTurnId !== null &&
          this.acpSession !== null &&
          !this.abort.signal.aborted
        ) {
          this.retriedTransient404 = true;
          try {
            log.warn({
              msg: 'antigravity hit transient 404 after model output; auto-steering continue once',
              name: this.session.name,
              turnId: ctx.turnId,
            });
            await this.acpSession.steerTurn({
              input: [{ type: 'text', text: 'continue' }],
            });
            return undefined;
          } catch (error) {
            log.warn({
              msg: 'antigravity transient 404 auto-steer failed; surfacing turn error',
              name: this.session.name,
              turnId: ctx.turnId,
              err: sanitizeRuntimeErrorMessage(error),
            });
          }
        }
        if (meta !== undefined) {
          this.applyTurnOutcomeMeta(meta);
        }
        return override;
      };
    };
  }

  private applyTurnOutcomeMeta(meta: AntigravityTurnOutcomeResult): void {
    if (!this.admitted) return;
    if (
      meta.code === 'quota-exhausted' ||
      meta.code === 'rate-limit' ||
      meta.code === 'validation-required'
    ) {
      const limit: NativeUsageLimit = {
        reason: meta.override.message.slice(0, 512),
        ...(meta.resetsAt === undefined ? {} : { resetsAt: meta.resetsAt }),
        ...(meta.validationUrl === undefined
          ? {}
          : { validationUrl: meta.validationUrl }),
      };
      this.admitted.projection.setUsageLimit(limit);
    }
    if (
      meta.code === 'invalid-thinking-signature' ||
      meta.override.threadDisposition === 'broken'
    ) {
      this.admitted.projection.setThreadDisposition('broken');
    }
  }

  private clearStopUnresponsiveTimer(): void {
    if (this.stopUnresponsiveTimer !== null) {
      clearTimeout(this.stopUnresponsiveTimer);
      this.stopUnresponsiveTimer = null;
    }
  }

  private armStopUnresponsiveTimer(turnId: string): void {
    if (!this.admitted || this.activeTurnId !== turnId) return;
    this.clearStopUnresponsiveTimer();
    this.admitted.projection.setStopState('stopping');
    const delayMs = this.timers?.stopUnresponsiveMs ?? DEFAULT_STOP_UNRESPONSIVE_MS;
    const timer = setTimeout(() => {
      this.stopUnresponsiveTimer = null;
      if (this.abort.signal.aborted || !this.admitted) return;
      if (this.activeTurnId !== turnId) return;
      if (this.admitted.projection.setStopState('unresponsive')) {
        void this.publishNow().catch(() => undefined);
      }
    }, delayMs);
    timer.unref();
    this.stopUnresponsiveTimer = timer;
  }

  private async checkPromptWatchdog(): Promise<void> {
    if (!this.admitted || !this.promptWatchdog.armed || this.activeTurnId === null)
      return;
    const snap = this.admitted.projection.snapshot();
    const dataDir = this.dataDir ?? antigravitySessionDataDir(this.session, this.m);
    const sessionId = this.session.nativeSession?.id;
    const transcriptDone =
      sessionId !== undefined &&
      hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, this.turnBaselineStep);
    const paused =
      snap.pendingRequests.length > 0 ||
      (this.backgroundWait.hasOpenForegroundTools && !transcriptDone) ||
      this.admitted.projection.hasActiveBackgroundWork() ||
      this.activeCompactTurnId !== null;
    const verdict = this.promptWatchdog.evaluate({ paused });
    if (verdict.status !== 'timed-out') return;
    const turnId = verdict.turnId;
    this.promptWatchdog.disarm();
    if (transcriptDone) {
      log.warn({
        msg: 'antigravity prompt watchdog detected completed PLANNER_RESPONSE after quiet ACP prompt; closing turn as completed',
        name: this.session.name,
        turnId,
        idleMs: verdict.idleMs,
      });
      this.clearBackgroundWaitTimer();
      this.clearStopUnresponsiveTimer();
      this.flushPendingToolOutputs(true);
      this.liveUsage.clear();
      this.activeTurnId = null;
      this.turnText = '';
      this.hadToolCalls = false;
      this.backgroundWait.reset();
      this.admitted.projection.completeTurnForBackgroundWait(turnId);
      await this.inputReceipts.record(turnId, 'completed');
      this.admitted.content.publish();
      await this.admitted.content.writer.flushPending();
      await this.publishNow();
      return;
    }
    const timeoutError = new Error(
      `Antigravity prompt produced no progress for ${Math.round(verdict.idleMs / 1000)}s`,
    );
    log.warn({
      msg: 'antigravity prompt watchdog timed out; closing ACP session for supervisor restart',
      name: this.session.name,
      turnId,
      idleMs: verdict.idleMs,
    });
    this.failure = timeoutError;
    await this.report(timeoutError).catch(() => undefined);
    await this.acpSession?.close().catch(() => undefined);
  }

  private beginLogicalTurn(turnId: string, transcriptPath: string | null): void {
    this.clearBackgroundWaitTimer();
    this.clearStopUnresponsiveTimer();
    this.activeTurnId = turnId;
    this.turnText = '';
    this.hadToolCalls = false;
    this.retriedTransient404 = false;
    const dataDir = this.dataDir ?? antigravitySessionDataDir(this.session, this.m);
    const sessionId = this.session.nativeSession?.id;
    this.turnBaselineStep =
      sessionId !== undefined
        ? (readAntigravityLastStepIndex(dataDir, sessionId) ?? -1)
        : -1;
    this.promptWatchdog.arm(turnId);
    this.backgroundWait.beginLogicalTurn(transcriptPath);
    this.liveUsage.beginTurn(turnId, transcriptPath);
    this.toolOutputBackfill.beginTurn(transcriptPath);
  }

  private async maybeEnterBackgroundWait(): Promise<boolean> {
    if (this.abort.signal.aborted || !this.admitted) return false;
    if (this.activeTurn === null || this.activeTurnId === null) return false;
    if (this.activeCompactTurnId !== null) return false;
    const transcriptPath = antigravityTranscriptPath(this.session, this.m);
    this.syncBackgroundFromTranscript(transcriptPath);
    if (!this.backgroundWait.awaitingSettle) return false;
    const snap = this.admitted.projection.snapshot();
    if (snap.state !== 'working' || snap.pendingRequests.length > 0) return false;
    this.flushPendingToolOutputs(false);
    this.refreshSubagents(true);
    const dataDir = this.dataDir ?? antigravitySessionDataDir(this.session, this.m);
    const ready = this.backgroundWait.canEnterBackgroundWait({
      now: Date.now(),
      settleMs: this.autonomousSettleMs,
      hasActiveBackgroundWork: this.admitted.projection.hasActiveBackgroundWork(),
      transcriptPath,
      dataDir,
      conversationId: this.session.nativeSession?.id ?? null,
    });
    if (!ready) return false;
    const waitingTurnId = this.activeTurnId;
    this.clearBackgroundWaitTimer();
    this.clearStopUnresponsiveTimer();
    this.promptWatchdog.disarm();
    this.flushPendingToolOutputs(true);
    this.liveUsage.clear();
    this.activeTurnId = null;
    this.turnText = '';
    this.hadToolCalls = false;
    this.backgroundWait.reset();
    this.admitted.projection.completeTurnForBackgroundWait(waitingTurnId);
    await this.inputReceipts.record(waitingTurnId, 'completed');
    this.admitted.content.publish();
    await this.admitted.content.writer.flushPending();
    await this.publishNow();
    return true;
  }

  private async applyInput(): Promise<void> {
    const session = this.acpSession;
    if (!session || this.activeCompactTurnId !== null) return;
    if (this.activeTurn !== null && this.activeTurnId !== null) return;
    if (sleepBlocksStart(this.m, this.session) || delegationStopped(this.m, this.session))
      return;
    const input = readRuntimeInput(this.m, this.session);
    if (input?.phase !== 'queued' || input.nativeId === this.dispatched) return;
    if (this.observation.projection.hasOpenAutonomousTurn()) {
      this.clearAutonomousTimer();
      this.observation.projection.finalizeAutonomousTurn();
    }
    if (this.observation.projection.snapshot().state !== 'idle') return;

    this.dispatched = input.nativeId;
    const startedAt = new Date().toISOString();
    await applyAntigravitySelectionForTurn(this.mailboxes, input);
    const parts = await buildAntigravityTurnParts(this.mailboxes, input);

    await writeRuntimeInput(this.m, this.session, {
      ...input,
      phase: 'dispatching',
      dispatchedAt: startedAt,
    });
    const transcriptPath = antigravityTranscriptPath(this.session, this.m);
    this.beginLogicalTurn(input.nativeId, transcriptPath);
    this.observation.projection.startTurn(input.nativeId, startedAt);
    await this.publishNow();

    const failDispatchedTurn = async (error: unknown): Promise<never> => {
      this.activeTurnId = null;
      this.turnText = '';
      this.hadToolCalls = false;
      this.clearBackgroundWaitTimer();
      this.clearStopUnresponsiveTimer();
      this.promptWatchdog.disarm();
      this.backgroundWait.reset();
      this.liveUsage.clear();
      this.observation.projection.failTurn(
        input.nativeId,
        'failed',
        error instanceof Error ? error.message : String(error),
        'runtime_error',
      );
      await this.inputReceipts.record(input.nativeId, 'uncertain').catch(() => undefined);
      this.observation.content.publish();
      await this.observation.content.writer.flushPending().catch(() => undefined);
      await this.publishNow().catch(() => undefined);
      throw error;
    };

    const startFreshTurn = async (): Promise<void> => {
      try {
        const turn = await session.startTurn({
          turnId: input.nativeId,
          clientId: input.messageId,
          input: parts,
        });
        this.activeTurn = turn;
        void this.drainTurn(turn);
      } catch (error) {
        await failDispatchedTurn(error);
      }
    };

    if (this.activeTurn !== null) {
      try {
        await session.steerTurn({ input: parts });
      } catch (error) {
        if (this.activeTurn !== null) {
          await failDispatchedTurn(error);
        }
        await startFreshTurn();
      }
    } else {
      await startFreshTurn();
    }
    await this.inputReceipts.record(input.nativeId);
  }

  private async drainTurn(turn: AgentEngineTurn): Promise<void> {
    let sawTerminal = false;
    let lastCompletedTurnId: string | null = this.activeTurnId;
    try {
      const transcriptPath = antigravityTranscriptPath(this.session, this.m);
      for await (const rawDelta of turn.deltas) {
        if (this.abort.signal.aborted) return;
        const isTerminal = rawDelta.type === 'turn-end';
        if (isTerminal) {
          sawTerminal = true;
          this.clearBackgroundWaitTimer();
          this.clearStopUnresponsiveTimer();
          this.promptWatchdog.disarm();
          if (this.activeTurn === turn) {
            this.activeTurn = null;
          }
          this.midTurnSteerOp = null;
          const turnId = this.activeTurnId;
          this.activeTurnId = null;
          this.backgroundWait.reset();
          if (turnId === null) {
            if (rawDelta.threadDisposition === 'broken') {
              this.observation.projection.setThreadDisposition('broken');
            }
            this.flushPendingToolOutputs(true);
            this.liveUsage.clear();
            this.observation.projection.finishParkedBackgroundTurn();
            this.refreshSubagents(true);
            this.observation.content.publish();
            await this.observation.content.writer.flushPending();
            await this.publishNow();
            continue;
          }
          lastCompletedTurnId = turnId;
          const delta = { ...rawDelta, turnId };
          const quotaError =
            delta.outcome === 'completed'
              ? detectAntigravityQuotaError(this.turnText, this.hadToolCalls)
              : null;
          this.turnText = '';
          this.hadToolCalls = false;
          if (quotaError !== null) {
            if (this.observation.projection.snapshot().usageLimit === undefined) {
              this.observation.projection.setUsageLimit({
                reason: quotaError.slice(0, 512),
              });
            }
            this.observation.projection.failTurn(
              turnId,
              'failed',
              quotaError,
              'rate_limit',
            );
            await this.inputReceipts.record(turnId, 'failed');
            await this.settleCompactTurn(turnId, 'failed');
            this.liveUsage.clear();
            this.observation.content.publish();
            await this.observation.content.writer.flushPending();
            await this.publishNow();
            continue;
          }
          this.flushPendingToolOutputs(true);
          this.observation.projection.applyDelta(delta);
          await this.inputReceipts.record(turnId, delta.outcome);
          await this.settleCompactTurn(turnId, delta.outcome);
          this.liveUsage.clear();
          this.refreshSubagents(true);
          this.observation.content.publish();
          await this.observation.content.writer.flushPending();
          await this.publishNow();
          continue;
        }

        if (rawDelta.type === 'error' && rawDelta.itemId.startsWith('steer-refused:')) {
          if (
            this.midTurnSteerOp !== null &&
            this.midTurnSteerOp.turnId === this.activeTurnId
          ) {
            const op = this.midTurnSteerOp;
            this.midTurnSteerOp = null;
            const current = readRuntimeSteer(this.m, this.session);
            if (current !== null && current.operationId === op.operationId) {
              await writeRuntimeSteer(this.m, this.session, {
                ...current,
                phase: 'rejected',
                reason: rawDelta.message.slice(0, 256),
              }).catch(() => undefined);
            }
            continue;
          }
          this.clearBackgroundWaitTimer();
          this.clearStopUnresponsiveTimer();
          this.promptWatchdog.disarm();
          const refusedTurnId = this.activeTurnId;
          if (refusedTurnId !== null) {
            lastCompletedTurnId = refusedTurnId;
            this.activeTurnId = null;
            this.turnText = '';
            this.hadToolCalls = false;
            this.backgroundWait.reset();
            this.liveUsage.clear();
            this.observation.projection.failTurn(
              refusedTurnId,
              'failed',
              rawDelta.message,
              'runtime_error',
            );
            await this.inputReceipts.record(refusedTurnId, 'failed');
            this.observation.content.publish();
            await this.observation.content.writer.flushPending();
            await this.publishNow();
          }
          continue;
        }

        if (this.activeTurnId === null) {
          if (rawDelta.type === 'tool-result') {
            const fallbackTurnId =
              this.observation.projection.snapshot().turn?.id ?? 'post-settle';
            const delta = this.enrichToolDelta(
              { ...rawDelta, turnId: fallbackTurnId },
              transcriptPath,
            );
            this.observation.projection.applyPostSettleDelta(delta);
            if (
              delta.type === 'tool-result' &&
              SUBAGENT_REFRESH_TOOLS.has(delta.toolName)
            ) {
              this.refreshSubagents(true);
            }
            this.flushPendingToolOutputs(false);
            await this.publishNow();
            continue;
          }
          if (
            rawDelta.type === 'context-usage' ||
            rawDelta.type === 'usage' ||
            rawDelta.type === 'window' ||
            rawDelta.type === 'status'
          ) {
            const fallbackTurnId =
              this.observation.projection.snapshot().turn?.id ?? 'post-settle';
            this.observation.projection.applyDelta({
              ...rawDelta,
              turnId: fallbackTurnId,
            });
            await this.publishNow();
            continue;
          }
          const autoTurnId = this.observation.projection.openAutonomousTurnForWakeup();
          this.beginLogicalTurn(autoTurnId, transcriptPath);
        }

        const turnId = this.activeTurnId;
        if (turnId === null) continue;
        lastCompletedTurnId = turnId;
        const delta = this.enrichToolDelta({ ...rawDelta, turnId }, transcriptPath);
        this.promptWatchdog.resetProgress();
        if (delta.type === 'request' && readAcpElicitation(delta)?.fields === null) {
          await this.declineUnshownElicitation(delta);
          continue;
        }
        if (delta.type === 'text') this.turnText += delta.text;
        if (delta.type === 'tool-call' || delta.type === 'tool-result') {
          this.hadToolCalls = true;
        }
        this.backgroundWait.observeDelta(delta);
        this.observation.projection.applyDelta(delta);
        this.syncBackgroundFromTranscript(transcriptPath);
        if (this.toolOutputBackfill.hasPending()) {
          this.flushPendingToolOutputs(false);
        }
        if (delta.type === 'usage') {
          this.liveUsage.clear();
        } else if (
          delta.type === 'context-usage' ||
          delta.type === 'tool-call' ||
          delta.type === 'tool-result'
        ) {
          this.pollLiveTurnUsage();
        }
        if (delta.type === 'tool-result' && SUBAGENT_REFRESH_TOOLS.has(delta.toolName)) {
          this.refreshSubagents(true);
        }
        if (this.backgroundWait.awaitingSettle && this.activeCompactTurnId === null) {
          this.scheduleBackgroundWaitCheck();
        } else {
          this.clearBackgroundWaitTimer();
        }
        await this.publishNow();
      }
      if (!sawTerminal && !this.abort.signal.aborted) {
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        const turnId = this.activeTurnId;
        this.activeTurnId = null;
        if (turnId !== null) {
          this.observation.projection.failTurn(
            turnId,
            'failed',
            'Native Antigravity turn ended without a terminal result',
            'runtime_error',
          );
          await this.inputReceipts.record(turnId, 'failed');
          await this.settleCompactTurn(turnId, 'failed');
        } else {
          this.observation.projection.finishParkedBackgroundTurn();
        }
        this.observation.content.publish();
        await this.observation.content.writer.flushPending();
        await this.publishNow();
      }
    } catch (error) {
      if (this.abort.signal.aborted) return;
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      const turnId = this.activeTurnId;
      this.activeTurnId = null;
      const hadFailure = this.failure !== null;
      const effectiveError = this.failure ?? error;
      this.failure ??= error;
      if (!sawTerminal && turnId !== null && this.admitted !== null) {
        this.admitted.projection.failTurn(
          turnId,
          'failed',
          effectiveError instanceof Error
            ? effectiveError.message
            : String(effectiveError),
          'runtime_error',
        );
        await this.inputReceipts.record(turnId, 'failed').catch(() => undefined);
        await this.settleCompactTurn(turnId, 'failed');
        if (this.admitted !== null) {
          this.admitted.content.publish();
          await this.admitted.content.writer.flushPending().catch(() => undefined);
          await this.publishNow().catch(() => undefined);
        }
      }
      if (!hadFailure) {
        await this.report(error);
      }
    } finally {
      this.clearBackgroundWaitTimer();
      this.clearStopUnresponsiveTimer();
      this.promptWatchdog.disarm();
      this.backgroundWait.reset();
      this.liveUsage.clear();
      this.turnText = '';
      this.hadToolCalls = false;
      if (this.activeTurn === turn) {
        this.activeTurn = null;
        this.activeTurnId = null;
      }
      this.resolvedFiles.clear();
      if (this.acpSession && !this.abort.signal.aborted) {
        await this.syncConfigState(
          this.acpSession.configOptions,
          'settings',
          lastCompletedTurnId,
        ).catch(() => undefined);
      }
    }
  }
}
