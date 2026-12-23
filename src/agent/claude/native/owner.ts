import { randomUUID } from 'node:crypto';
import type { AgentEngineTurn } from 'stitchkit/agent-executor';
import {
  type ClaudeSdkDriver,
  type ClaudeSdkPermissionRequestMeta,
  type ClaudeSdkSession,
  type ClaudeSdkTurnUsage,
  createClaudeSdkDriver,
} from 'stitchkit/agent-executor/claude-sdk';
import type { AgentMessagePart } from 'stitchkit/agent-runtime';
import { verifyManagedLaunchRecipe } from '../../../config/launchRecipes.ts';
import { ContentProducer } from '../../../content/producer.ts';
import { claudeContextApi } from '../../../context/claude.ts';
import { readNativeForkIntent } from '../../../context/fork.ts';
import { applyContextCommands, NativeContextPump } from '../../../context/pump.ts';
import { contextMutationPending } from '../../../context/store.ts';
import { recordDelegationApplied } from '../../../delegation/evidence.ts';
import { tryNativeAdmission } from '../../../runtime/admission.ts';
import { assertInferenceFreeCreate } from '../../../runtime/creation.ts';
import { readEnvOverlayRecord } from '../../../runtime/envOverlay.ts';
import { readRuntimeInput } from '../../../runtime/input.ts';
import { registerRuntimeOwnership } from '../../../runtime/ownership.ts';
import { readSelection } from '../../../runtime/selection.ts';
import { ManagedRuntimeStatusWriter } from '../../../runtime/status.ts';
import { nativeContextWake } from '../../../runtime/wake.ts';
import { sleepBlocksStart } from '../../../session/sleep/store.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { recordClaudeSdkUsage } from '../../../usage/claudeSdk.ts';
import { linkAbortSignal, raceUnrefTimeout } from '../../../util/abort.ts';
import { log } from '../../../util/log.ts';
import { grantIdentity } from '../../launch/identityEnv.ts';
import { claudeLaunchEnv } from '../launch.ts';
import {
  ClaudeBackgroundTelemetry,
  type Discovery,
  loadAccount,
  loadCatalog,
  loadCommands,
  refreshContextUsage,
} from './discovery.ts';
import {
  claudeExecutorProfile,
  claudeSdkDriverConfig,
  loadAgentSdk,
  resolveClaudeSandboxWrapper,
} from './driver.ts';
import { adoptNativeFork } from './fork.ts';
import {
  applyInterrupt,
  applyMcpRequest,
  applyMode,
  applyResponse,
  applyRewind,
  applySteer,
  type Mailboxes,
  restoreMode,
} from './mailboxes.ts';
import { effortSettings } from './models.ts';
import { approvalRequest, askRequest, type PendingApproval } from './permission.ts';
import { TurnPickup } from './pickup.ts';
import { ClaudeNativeProjection } from './projection.ts';

/**
 * The single-writer owner for one native Claude conversation, driven through
 * `stitchkit/agent-executor/claude-sdk`.
 */
export class ClaudeNativeOwner {
  private writer: ManagedRuntimeStatusWriter;
  private driver: ClaudeSdkDriver | null = null;
  private sdkSession: ClaudeSdkSession | null = null;
  private activeTurn: AgentEngineTurn | null = null;
  private pickup = new TurnPickup();
  private failure: unknown = null;
  private pending = new Map<string, PendingApproval>();
  private resolvedFiles = new Map<string, Uint8Array>();
  private projection = new ClaudeNativeProjection();
  private providerPid = process.pid;
  private providerDiagnostic = '';
  private usageEpoch = crypto.randomUUID();
  private pendingInput = true;
  private sessionAbort = new AbortController();
  private contextAbort = new AbortController();
  private detachExternalAbort: (() => void) | null = null;
  private telemetry = new ClaudeBackgroundTelemetry();
  private contextPump: NativeContextPump = new NativeContextPump((error) => {
    void this.report(error);
  });

  private get mailboxes(): Mailboxes {
    return {
      m: this.m,
      session: this.session,
      sdkSession: this.sdkSession,
      activeTurn: () => this.activeTurn,
      projection: this.projection,
      discovery: this.discovery,
      pending: this.pending,
      resolvedFiles: this.resolvedFiles,
      publish: () => this.publish(),
      report: this.report,
      signal: this.sessionAbort.signal,
    };
  }

  private get discovery(): Discovery {
    return {
      m: this.m,
      session: this.session,
      sdkSession: this.sdkSession,
      projection: this.projection,
      report: this.report,
      signal: this.contextAbort.signal,
    };
  }

  constructor(
    private m: MachineConfig,
    private session: Session,
    private report: (error: unknown) => Promise<void>,
  ) {
    this.writer = new ManagedRuntimeStatusWriter(m, session);
  }

  /** The session as this owner resolved it — a fork changes the conversation it points at. */
  get identity(): Session {
    return this.session;
  }

  /** Whatever ended the runtime, so the supervising loop can stop rather than publish a corpse. */
  get failed(): unknown {
    return this.failure;
  }

  async open(signal?: AbortSignal): Promise<void> {
    this.detachExternalAbort = linkAbortSignal(
      signal,
      this.contextAbort,
      this.sessionAbort,
    );
    try {
      this.sessionAbort.signal.throwIfAborted();
      verifyManagedLaunchRecipe(this.m, this.session);
      assertInferenceFreeCreate(this.session);
      const generation = this.session.registrationGeneration;
      if (!generation || !this.session.nativeSession)
        throw new Error('Native Claude requires a managed registration');
      this.projection.content = new ContentProducer(this.m, this.session, generation);
      const env = claudeLaunchEnv(this.m, this.session);
      const sdk = await loadAgentSdk(this.m);
      this.sessionAbort.signal.throwIfAborted();
      if (readNativeForkIntent(this.m, this.session) !== null) {
        this.session = await adoptNativeFork(
          this.m,
          this.session,
          sdk,
          this.sessionAbort.signal,
        );
      }
      this.sessionAbort.signal.throwIfAborted();
      if (this.session.delegation === undefined) {
        const envOverlay = readEnvOverlayRecord(this.m, this.session);
        if (envOverlay !== null) Object.assign(env, envOverlay);
      }
      grantIdentity(env, this.m, this.session);
      const profile = claudeExecutorProfile(this.m, this.session, env);
      this.usageEpoch = crypto.randomUUID();
      const recordStderr = (chunk: string) => {
        this.providerDiagnostic = (this.providerDiagnostic + chunk).slice(-8192);
      };
      const wrapCommand = await resolveClaudeSandboxWrapper(
        this.m,
        this.session,
        profile.home,
        this.sessionAbort.signal,
      );

      this.driver = createClaudeSdkDriver(
        claudeSdkDriverConfig({
          m: this.m,
          session: this.session,
          sdk,
          ...(wrapCommand === undefined ? {} : { wrapCommand }),
          onProviderPid: (pid) => {
            this.providerPid = pid;
          },
          stderr: recordStderr,
          onQueryExit: (error) => {
            this.handleQueryExit(error);
          },
          onPermissionRequest: (meta) => {
            this.handlePermissionRequest(meta);
          },
          onTurnUsage: (usage) => {
            this.handleTurnUsage(usage);
          },
          onEvent: (event) => {
            this.projection.applyRuntimeEvent(event);
            void this.publish().catch(() => undefined);
          },
          resolveFile: async (reference) => {
            const bytes = this.resolvedFiles.get(reference);
            if (bytes === undefined)
              throw new Error(
                `Attached image ${reference} is not retained for this turn`,
              );
            return bytes;
          },
        }),
      );

      const nativeId = this.session.nativeSession?.id;
      if (!nativeId) throw new Error('Native Claude requires a managed registration');
      this.sdkSession = await this.driver.open({
        profile,
        cwd: this.session.dir,
        nativeThreadId: nativeId,
        signal: this.sessionAbort.signal,
      });
      // Ensure the underlying query process spawns eagerly at open (verifyDelegation already starts
      // it for delegated sessions; for ordinary sessions initializationResult starts the loop now).
      if (this.session.delegation === undefined) {
        try {
          await this.sdkSession.initializationResult();
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              /does not support initializationResult/i.test(error.message)
            )
          )
            throw error;
        }
      }
      this.sessionAbort.signal.throwIfAborted();
      if (this.sdkSession.providerPid !== undefined)
        this.providerPid = this.sdkSession.providerPid;
      this.projection.connected = true;
      await restoreMode(this.mailboxes);
      await loadCatalog(this.discovery);
      const initialOptions = this.projection.selection?.options;
      const stored = readSelection(this.m, this.session);
      const initialEffort =
        initialOptions?.runtime === 'claude'
          ? initialOptions.effort
          : stored?.options.runtime === 'claude'
            ? stored.options.effort
            : this.session.modelSelection?.effort;
      if (initialEffort !== undefined) {
        await this.sdkSession.applyFlagSettings(effortSettings(initialEffort));
      }
      // Both read the already-cached initialization response in the SDK (0 ms); keeping them before
      // `publish()` preserves immediate `command.list`/`account` availability after `session.create`.
      await loadCommands(this.discovery);
      await loadAccount(this.discovery);
      this.sessionAbort.signal.throwIfAborted();
      if (this.session.delegation !== undefined) {
        await registerRuntimeOwnership(this.m, this.session, this.providerPid);
      } else if (this.session.registrationGeneration !== undefined) {
        await registerRuntimeOwnership(this.m, this.session, this.providerPid).catch(
          (error) => {
            log.warn({
              msg: 'native claude ownership registration skipped',
              name: this.session.name,
              err: String(error),
            });
          },
        );
      }
      this.sessionAbort.signal.throwIfAborted();
      await recordDelegationApplied(this.m, this.session);
      this.sessionAbort.signal.throwIfAborted();
      await this.publish();
      // Background tasks start only after initial admission/delegation status is published so
      // `refreshPlanLimits` and `refreshMcpServers` never block `promotePendingSession()`.
      this.serveContext(this.contextAbort.signal);
      this.telemetry.start({
        signal: this.contextAbort.signal,
        getDiscovery: () => this.discovery,
        publish: () => this.publish(),
      });
    } catch (error) {
      this.detachExternalAbort?.();
      throw error;
    }
  }

  private handleQueryExit(error: unknown): void {
    if (this.sessionAbort.signal.aborted) return;
    this.failure ??= new Error('Native Claude stream failed', {
      cause: { error, stderr: this.providerDiagnostic },
    });
    this.projection.connected = false;
    this.pending.clear();
    if (this.projection.turn.status === 'inProgress') {
      this.projection.failActiveTurn(
        error ?? 'Native Claude query exited before completing the turn',
      );
    }
    void this.report(error);
    void this.publish().catch(() => undefined);
  }

  private handlePermissionRequest(meta: ClaudeSdkPermissionRequestMeta): void {
    const turnId = this.projection.turnId ?? meta.turnId;
    const request =
      askRequest(meta.interactionId, meta.toolName, meta.input, turnId) ??
      approvalRequest(meta.interactionId, meta.toolName, meta.input, turnId);
    this.pending.set(meta.interactionId, {
      request,
      toolName: meta.toolName,
      input: meta.input,
    });
    this.projection.content?.buffer.lifecycle(
      'request',
      request.turnId,
      meta.interactionId,
      'requested',
      request.reason,
    );
    this.projection.content?.publish();
    void this.publish().catch(() => undefined);
  }

  private handleTurnUsage(usage: ClaudeSdkTurnUsage): void {
    recordClaudeSdkUsage(this.m, this.session.uuid, this.usageEpoch, usage);
    this.projection.applyTurnUsage(usage);
  }

  /** Change the model for subsequent turns, keeping the published evidence in step. */
  async selectModel(model: string, turnId: string | null): Promise<void> {
    await this.sdkSession?.setModel(model);
    this.projection.selection = {
      model: { provider: 'claude', model },
      options: { runtime: 'claude', model: { provider: 'claude', model } },
      source: 'settings',
      turnId,
    };
    await this.publish();
  }

  private async startAndDrainTurn(input: {
    turnId: string;
    clientId: string;
    parts: AgentMessagePart[];
  }): Promise<void> {
    const sdkSession = this.sdkSession;
    if (sdkSession === null) throw new Error('Native Claude session is not open');
    const turn = await sdkSession.startTurn({
      turnId: input.turnId,
      clientId: input.clientId,
      input: input.parts,
    });
    this.activeTurn = turn;
    void this.drainTurn(turn);
  }

  private async drainTurn(turn: AgentEngineTurn): Promise<void> {
    let sawTerminal = false;
    try {
      for await (const delta of turn.deltas) {
        if (delta.type === 'turn-end') sawTerminal = true;
        if (delta.type === 'request-resolved') {
          this.pending.delete(delta.interactionId);
        }
        this.projection.applyDelta(delta);
        const turnEnded =
          this.projection.turn.status !== null &&
          this.projection.turn.status !== 'inProgress';
        if (turnEnded) {
          await this.projection.content?.writer.flushPending();
          await refreshContextUsage(this.discovery);
        }
        await this.publish();
        if (turnEnded) {
          this.telemetry.requestPlanLimits({
            signal: this.contextAbort.signal,
            getDiscovery: () => this.discovery,
            publish: () => this.publish(),
            followUp: true,
          });
        }
      }
      if (
        !sawTerminal &&
        !this.sessionAbort.signal.aborted &&
        this.projection.turn.status === 'inProgress'
      ) {
        this.projection.failActiveTurn(
          'Native Claude turn ended without a terminal result',
        );
        await this.projection.content?.writer.flushPending().catch(() => undefined);
        await this.publish().catch(() => undefined);
      }
    } catch (error) {
      if (!this.sessionAbort.signal.aborted) {
        this.failure ??= new Error('Native Claude stream failed', {
          cause: { error, stderr: this.providerDiagnostic },
        });
        if (this.projection.turn.status === 'inProgress') {
          this.projection.failActiveTurn(error);
          await this.projection.content?.writer.flushPending().catch(() => undefined);
        }
        await this.report(error);
      }
    } finally {
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      this.resolvedFiles.clear();
      this.pending.clear();
      await this.publish().catch(() => undefined);
    }
  }

  private serveContext(signal: AbortSignal): void {
    const generation = this.session.registrationGeneration;
    if (!generation) return;
    this.contextPump.start(signal, async (contextSignal) => {
      const api = claudeContextApi(this.m, this.session, (inner) =>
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
              generation,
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
    const nativeId = `compact-${Date.now()}`;
    this.projection.beginTurn(nativeId, new Date().toISOString());
    this.resolvedFiles.clear();
    try {
      await this.startAndDrainTurn({
        turnId: nativeId,
        clientId: randomUUID(),
        parts: [{ type: 'text', text: '/compact' }],
      });
    } catch (error) {
      if (this.projection.isTurnInProgress()) {
        this.projection.failActiveTurn(error);
        await this.publish().catch(() => undefined);
      }
      throw error;
    }
    await this.publish();
    signal.throwIfAborted();
  }

  private async publishContextBoundary(): Promise<void> {
    this.projection.content?.buffer.resetContext();
    this.projection.content?.publish();
    await this.projection.content?.writer.flushPending();
  }

  async tick(commandsChanged = true): Promise<void> {
    if (commandsChanged) {
      await applyInterrupt(this.mailboxes);
      await applyMode(this.mailboxes);
      await applyRewind(this.mailboxes);
      await applyMcpRequest(this.mailboxes);
      await applyResponse(this.mailboxes);
      await applySteer(this.mailboxes);
      this.pendingInput = true;
    }
    const input = this.pendingInput ? readRuntimeInput(this.m, this.session) : null;
    this.pendingInput = input !== null && input.phase !== 'accepted';
    if (
      input !== null &&
      input.phase !== 'accepted' &&
      (input.phase !== 'queued' || this.projection.turn.status !== 'inProgress')
    )
      await tryNativeAdmission(this.m, this.session, async () => {
        if (sleepBlocksStart(this.m, this.session)) return;
        await this.pickup.run({
          m: this.m,
          session: this.session,
          projection: this.projection,
          sdkSession: this.sdkSession,
          selectModel: (model, turnId) => this.selectModel(model, turnId),
          setResolvedFiles: (files) => {
            this.resolvedFiles = files;
          },
          startTurn: (turnInput) => this.startAndDrainTurn(turnInput),
          publish: () => this.publish(),
        });
      });
    await this.publish();
  }

  private async publish(): Promise<void> {
    const generation = this.session.registrationGeneration;
    const threadId = this.session.nativeSession?.id;
    if (!generation || !threadId) return;
    // Preserve causal order: whenever a turn has reached a terminal state, flush `content.json`
    // (including the `terminal` record) before publishing `status.json`, regardless of caller.
    if (
      this.projection.turn.status !== null &&
      this.projection.turn.status !== 'inProgress'
    ) {
      await this.projection.content?.writer.flushPending().catch(() => undefined);
    }
    await this.writer.write({
      ...this.projection.snapshot(
        {
          machine: this.m.rcPrefix,
          session: this.session.name,
          threadId,
          generation,
          pid: process.pid,
          providerPid: this.providerPid,
          version: this.session.nativeSession?.version ?? 'unknown',
        },
        [...this.pending.values()].map((entry) => entry.request),
        this.session.fileCheckpoints === true,
      ),
      registrationGeneration: generation,
      nativeSession: this.session.nativeSession,
    });
  }

  async close(): Promise<void> {
    this.detachExternalAbort?.();
    this.contextAbort.abort();
    this.sessionAbort.abort();
    await this.contextPump.close();
    this.pending.clear();
    this.resolvedFiles.clear();
    this.projection.connected = false;
    try {
      await raceUnrefTimeout(this.sdkSession?.close() ?? Promise.resolve(), 2_000);
    } catch {
      // Best effort at shutdown; the session is going away either way.
    }
    this.activeTurn = null;
    this.sdkSession = null;
    await this.publish().catch(() => undefined);
    await this.projection.content?.close().catch(() => undefined);
  }
}
