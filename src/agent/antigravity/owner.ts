import type { AgentEngineTurn } from 'stitchkit/agent-executor';
import {
  type AcpConfigOption,
  type AcpDriver,
  type AcpSession,
  type AcpSessionUpdate,
  type AcpUpdateEvent,
  createAcpDriver,
} from 'stitchkit/agent-executor/acp';
import { isAntigravityProfileBinding } from '../../config/antigravityProfileSchema.ts';
import { verifyManagedLaunchRecipe } from '../../config/launchRecipes.ts';
import { ContentProducer } from '../../content/producer.ts';
import { antigravityContextApi } from '../../context/antigravity.ts';
import { applyContextCommands, NativeContextPump } from '../../context/pump.ts';
import { contextMutationPending } from '../../context/store.ts';
import { delegatedAntigravityOptions } from '../../delegation/antigravity.ts';
import { delegationStopped } from '../../delegation/cancel.ts';
import { recordDelegationApplied } from '../../delegation/evidence.ts';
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
import { mergeStricterSandboxPolicy } from '../../runtime/sandboxSchema.ts';
import { seedNativeSelection } from '../../runtime/selection.ts';
import {
  ManagedRuntimeStatusWriter,
  readPriorManagedRuntimeSnapshot,
} from '../../runtime/status.ts';
import { nativeContextWake } from '../../runtime/wake.ts';
import { sleepBlocksStart } from '../../session/sleep/store.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { linkAbortSignal } from '../../util/abort.ts';
import { HOME } from '../../util/home.ts';
import { log } from '../../util/log.ts';
import { verifySessionProfile } from '../claude/namedProfiles.ts';
import type { ControlCommand } from '../claude/native/commandSchema.ts';
import {
  claudeCommands,
  type SupportedCommand,
  writeClaudeCommands,
} from '../claude/native/commands.ts';
import { grantIdentity } from '../launch/identityEnv.ts';
import { buildAntigravityDriverConfig } from './acpMeta.ts';
import { detectAntigravityQuotaError } from './background.ts';
import { retiredModelRefusal, writeAntigravityCatalog } from './catalog.ts';
import { LiveTurnUsageTracker } from './liveUsage.ts';
import {
  type AntigravityMailboxes,
  applyAntigravityInterrupt,
  applyAntigravityMode,
  applyAntigravityResponse,
  applyAntigravitySelectionForTurn,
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
import { syncAntigravitySubagents } from './subagentDiscovery.ts';
import {
  antigravitySessionDataDir,
  extractSubagentInvocationsFromTranscript,
  subagentTranscriptStamp,
} from './subagents.ts';
import { SubagentTelemetryCache } from './subagentTelemetry.ts';
import { antigravityTranscriptPath } from './transcript.ts';

/**
 * The single-writer owner of one Antigravity ACP session, built on `stitchkit/agent-executor/acp`.
 *
 * All ACP v1 protocol framing, JSON-RPC correlation, turn deltas, permission replies and
 * `session/load` resume live in `stitchkit/agent-executor/acp`. This owner bridges StitchMux's
 * durable mailboxes (`input`, `response`, `interrupt`, `permission-mode`, `selection`, `history`)
 * onto that driver without duplicating any ACP transport code.
 */
const DEFAULT_AUTONOMOUS_SETTLE_MS = 1_500;
const BG_PROCESS_RECONCILE_MS = 2_000;

/** Extract normalized slash commands from an ACP `available_commands_update` notification. */
export function extractAcpAvailableCommands(update: AcpSessionUpdate): ControlCommand[] | null {
  if (update.sessionUpdate !== 'available_commands_update') return null;
  if (!Array.isArray(update.availableCommands)) return null;
  const list: SupportedCommand[] = [];
  const seen = new Set<string>();
  for (const raw of update.availableCommands) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as {
      name?: unknown;
      description?: unknown;
      input?: { hint?: unknown } | null;
    };
    const normalized = typeof entry.name === 'string' ? entry.name.trim().replace(/^\/+/, '') : '';
    if (normalized.length === 0) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = typeof entry.description === 'string' ? entry.description : undefined;
    const argumentHint =
      entry.input && typeof entry.input === 'object' && typeof entry.input.hint === 'string'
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
  private admitted: { content: ContentProducer; projection: AntigravityProjection } | null = null;
  private writer: ManagedRuntimeStatusWriter;
  private driver: AcpDriver | null = null;
  private acpSession: AcpSession | null = null;
  private activeTurn: AgentEngineTurn | null = null;
  private availableCommands: ControlCommand[] | null = null;
  private failure: unknown = null;
  private dispatched: string | null = null;
  private lastPublished = 0;
  private lastSequence = -1;
  private lastBgReconcile = 0;
  private autonomousTimer: ReturnType<typeof setTimeout> | null = null;
  private subagentStamps: {
    db: string;
    transcript: string;
    children?: string;
    parentContext?: string;
  } = { db: '', transcript: '' };
  private subagentTelemetry = new SubagentTelemetryCache();
  private liveUsage = new LiveTurnUsageTracker();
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
  ) {
    this.generation = session.registrationGeneration ?? crypto.randomUUID();
    this.writer = new ManagedRuntimeStatusWriter(m, session);
    this.contextPump = new NativeContextPump((error) => {
      void this.report(error);
    });
  }

  private get observation() {
    if (!this.admitted) throw new Error('Antigravity content requires an admitted ACP session');
    return this.admitted;
  }

  private get mailboxes(): AntigravityMailboxes {
    return {
      m: this.m,
      session: this.session,
      generation: this.generation,
      acpSession: this.acpSession,
      activeTurn: () => this.activeTurn,
      projection: this.observation.projection,
      resolvedFiles: this.resolvedFiles,
      syncConfigState: (options, source, turnId) => this.syncConfigState(options, source, turnId),
      publishNow: () => this.publishNow(),
      report: this.report,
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
          ['STITCHMUX_CONFIG', 'STITCHMUX_CACHE_DIR', 'STITCHMUX_DATA_DIR'].flatMap((name) =>
            process.env[name] === undefined ? [] : [[name, process.env[name]]],
          ),
        ),
        STITCHMUX_STATE_DIR: this.m.stateDir,
      };
      if (this.session.delegation === undefined) {
        const envOverlay = readEnvOverlayRecord(this.m, this.session);
        if (envOverlay !== null) Object.assign(sessionEnv, envOverlay);
      }
      grantIdentity(sessionEnv, this.m, this.session);

      this.driver = this.driverFactory(
        buildAntigravityDriverConfig({
          m: this.m,
          session: this.session,
          executable,
          dirFlags: launch.dirFlags,
          dataDir: launch.dataDir,
          extraEnv: sessionEnv,
          delegated,
          sandboxProfile,
          resolveFile: async (reference) => {
            const bytes = this.resolvedFiles.get(reference);
            if (bytes === undefined)
              throw new Error(`Attached image ${reference} is not retained for this turn`);
            return bytes;
          },
          onUpdate: (event) => this.handleAcpUpdate(event),
        }),
      );

      const resumedId =
        this.session.nativeSession?.runtime === 'antigravity'
          ? this.session.nativeSession.id
          : undefined;
      const acpSession = await this.driver
        .open({
          profile: {
            engine: 'acp',
            profileId: launch.profileId,
            home: HOME,
            env: sessionEnv,
          },
          cwd: this.session.dir,
          ...(resumedId === undefined ? {} : { nativeThreadId: resumedId }),
          signal: this.abort.signal,
        })
        .catch((error: unknown) => {
          throw retiredModelRefusal(error) ?? error;
        });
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
        await registerRuntimeOwnership(this.m, admitted, acpSession.providerPid).catch((error) => {
          log.warn({
            msg: 'native antigravity ownership registration skipped',
            name: admitted.name,
            err: String(error),
          });
        });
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
        await writeRuntimeInput(this.m, this.session, { ...priorInput, phase: 'uncertain' });
      } else if (priorInput?.phase === 'accepted' && priorInput.terminal === undefined) {
        const priorTurnId = inputTurnId(priorInput);
        const priorSnapshot = readPriorManagedRuntimeSnapshot(this.m, admitted);
        if (priorSnapshot?.turn?.id === priorTurnId && priorSnapshot.turn.status !== 'inProgress') {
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
            this.observation.projection.failTurn(priorTurnId, 'interrupted', 'owner-restarted');
            this.observation.content.publish();
            await content.writer.flushPending();
          }
        }
      }

      const transcriptPath = antigravityTranscriptPath(admitted, this.m);
      const restoredPlan = restoreAntigravityPlanFromTranscript(transcriptPath);
      if (restoredPlan !== null) this.observation.projection.setPlan(restoredPlan);
      this.subagentStamps.transcript = subagentTranscriptStamp(transcriptPath);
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
    if (this.hasPendingInput()) {
      await tryNativeAdmission(this.m, this.session, async () => {
        await this.applyInput();
      });
    }
    this.applyBackgroundStopHint();
    await this.reconcileBackgroundTasks();
    this.pollLiveTurnUsage();
    this.refreshSubagents(false);
    const snap = this.observation.projection.snapshot();
    if (Date.now() - this.lastPublished >= 1_000 || snap.sequence !== this.lastSequence) {
      this.observation.projection.touch();
      await this.publishNow();
    }
    this.observation.content.publish();
  }

  private hasPendingInput(): boolean {
    if (!this.acpSession || this.activeTurn !== null) return false;
    if (this.observation.projection.snapshot().state !== 'idle') return false;
    const input = readRuntimeInput(this.m, this.session);
    return input?.phase === 'queued' && input.nativeId !== this.dispatched;
  }

  async close(): Promise<void> {
    this.detachExternalAbort?.();
    this.clearAutonomousTimer();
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
    // Never publish a terminal turn status to status.json before content.json is durably flushed,
    // so any caller waking on turn completion always observes the turn's final content records.
    if (snap.turn !== null && snap.turn.status !== 'inProgress') {
      await this.observation.content.writer.flushPending();
    }
    this.lastPublished = Date.now();
    this.lastSequence = snap.sequence;
    await this.writer.write(snap);
  }

  private serveContext(signal: AbortSignal): void {
    this.contextPump.start(signal, async (contextSignal) => {
      const api = antigravityContextApi(this.m, this.session, (inner) => this.compactTurn(inner));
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
    this.liveUsage.beginTurn(nativeId, antigravityTranscriptPath(this.session, this.m));
    this.observation.projection.startTurn(nativeId, startedAt);
    await this.publishNow();
    let turn: AgentEngineTurn;
    try {
      turn = await session.startTurn({
        turnId: nativeId,
        clientId: crypto.randomUUID(),
        input: [{ type: 'text', text: '/compact' }],
      });
    } catch (error) {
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
    await this.drainTurn(turn, nativeId);
    signal.throwIfAborted();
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
            model: snap.nativeSelection?.model.model ?? this.session.modelSelection?.model ?? null,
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

  private async seedInitialSelection(configOptions: readonly AcpConfigOption[]): Promise<void> {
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
        void writeClaudeCommands(this.m, this.session, advertisedCommands).catch(() => undefined);
      }
    }
    if (event.duringActiveTurn || !this.admitted) return;
    if (event.deltas.length === 0) return;
    const projection = this.admitted.projection;
    let touchedAutonomous = false;
    for (const delta of event.deltas) {
      const result = projection.applyPostSettleDelta(delta);
      if (result.openedAutonomousTurn || projection.hasOpenAutonomousTurn()) {
        touchedAutonomous = true;
      }
      if (
        delta.type === 'tool-result' &&
        (delta.toolName === 'invoke_subagent' ||
          delta.toolName === 'manage_subagents' ||
          delta.toolName === 'send_message')
      ) {
        this.refreshSubagents(true);
      }
    }
    if (touchedAutonomous) this.scheduleAutonomousFinalize();
    void this.publishNow().catch(() => undefined);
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

  private async applyInput(): Promise<void> {
    const session = this.acpSession;
    if (!session || this.activeTurn !== null) return;
    if (sleepBlocksStart(this.m, this.session) || delegationStopped(this.m, this.session)) return;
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
    this.liveUsage.beginTurn(input.nativeId, antigravityTranscriptPath(this.session, this.m));
    this.observation.projection.startTurn(input.nativeId, startedAt);
    await this.publishNow();

    const turn = await session.startTurn({
      turnId: input.nativeId,
      clientId: input.messageId,
      input: parts,
    });
    this.activeTurn = turn;
    await writeRuntimeInput(this.m, this.session, {
      ...input,
      phase: 'accepted',
      turnId: input.nativeId,
    });
    void this.drainTurn(turn, input.nativeId);
  }

  private async drainTurn(turn: AgentEngineTurn, turnId: string): Promise<void> {
    let sawTerminal = false;
    let turnText = '';
    let hadToolCalls = false;
    try {
      for await (const delta of turn.deltas) {
        if (this.abort.signal.aborted) return;
        if (delta.type === 'text') turnText += delta.text;
        if (delta.type === 'tool-call' || delta.type === 'tool-result') hadToolCalls = true;
        const isTerminal = delta.type === 'turn-end';
        if (isTerminal) {
          sawTerminal = true;
          if (this.activeTurn === turn) {
            this.activeTurn = null;
          }
          const quotaError =
            delta.outcome === 'completed'
              ? detectAntigravityQuotaError(turnText, hadToolCalls)
              : null;
          if (quotaError !== null) {
            this.observation.projection.failTurn(turnId, 'failed', quotaError, 'rate_limit');
            await this.markInputTerminal(turnId, 'failed');
            this.observation.content.publish();
            await this.observation.content.writer.flushPending();
            await this.publishNow();
            continue;
          }
        }
        this.observation.projection.applyDelta(delta);
        if (isTerminal) {
          await this.markInputTerminal(turnId, delta.outcome);
        }
        if (delta.type === 'usage' || isTerminal) {
          this.liveUsage.clear();
        } else if (
          delta.type === 'context-usage' ||
          delta.type === 'tool-call' ||
          delta.type === 'tool-result'
        ) {
          this.pollLiveTurnUsage();
        }
        if (
          isTerminal ||
          (delta.type === 'tool-result' &&
            (delta.toolName === 'invoke_subagent' ||
              delta.toolName === 'manage_subagents' ||
              delta.toolName === 'send_message'))
        ) {
          this.refreshSubagents(true);
        }
        if (isTerminal) {
          this.observation.content.publish();
          await this.observation.content.writer.flushPending();
        }
        await this.publishNow();
      }
      if (!sawTerminal && !this.abort.signal.aborted) {
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
        this.observation.projection.failTurn(
          turnId,
          'failed',
          'Native Antigravity turn ended without a terminal result',
          'runtime_error',
        );
        await this.markInputTerminal(turnId, 'failed');
        this.observation.content.publish();
        await this.observation.content.writer.flushPending();
        await this.publishNow();
      }
    } catch (error) {
      if (this.abort.signal.aborted) return;
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      if (!sawTerminal) {
        this.observation.projection.failTurn(
          turnId,
          'failed',
          error instanceof Error ? error.message : String(error),
          'runtime_error',
        );
        await this.markInputTerminal(turnId, 'failed').catch(() => undefined);
        this.observation.content.publish();
        await this.observation.content.writer.flushPending().catch(() => undefined);
        await this.publishNow().catch(() => undefined);
      }
      this.failure = error;
      await this.report(error);
    } finally {
      this.liveUsage.clear();
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      this.resolvedFiles.clear();
      if (this.acpSession && !this.abort.signal.aborted) {
        await this.syncConfigState(this.acpSession.configOptions, 'settings', turnId).catch(
          () => undefined,
        );
      }
    }
  }

  private async markInputTerminal(
    turnId: string,
    terminal: 'completed' | 'interrupted' | 'failed',
  ): Promise<void> {
    const current = readRuntimeInput(this.m, this.session);
    if (
      current?.phase === 'accepted' &&
      inputTurnId(current) === turnId &&
      current.terminal === undefined
    ) {
      await writeRuntimeInput(this.m, this.session, { ...current, terminal });
    }
  }
}
