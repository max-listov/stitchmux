import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { ContentBuffer } from '../../content/buffer.ts';
import { buildToolPayload } from '../../content/toolPayload.ts';
import { observedToolName } from '../../content/toolSchema.ts';
import {
  makeNativeTurnError,
  NATIVE_RUNTIME_MAX_EVENTS,
  NATIVE_RUNTIME_MAX_NATIVE_ITEMS,
  NATIVE_RUNTIME_TTL_MS,
  type NativePendingRequest,
  type NativeSnapshot,
  type NativeTurnError,
  type NativeTurnErrorCode,
  type NativeUsage,
  nativeEventTurn,
  nativeTurnErrorFromExecutorKind,
  type PermissionMode,
  type RuntimePlan,
  type RuntimeSubagent,
  type TurnWakeupReason,
} from '../../runtime/projectionSchema.ts';
import { type ManagedRuntimeSnapshot, ManagedRuntimeSnapshotSchema } from '../../runtime/schema.ts';
import type { NativeModelSelection } from '../../runtime/selectionSchema.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { clipUtf8, sanitizeRuntimeErrorMessage } from '../../util/redactText.ts';
import { VERSION } from '../../util/version.ts';
import {
  buildAcpContextUsage,
  buildAcpPendingRequest,
  buildAcpUsageRecord,
  extractAcpToolMeta,
} from './acpMeta.ts';
import { AntigravityBackgroundTracker, type LiveBackgroundProcess } from './background.ts';
import { extractPlanFromExecutorDelta, extractPlanFromUpdateSteps } from './plan.ts';
import { type SubagentInvocationMeta, SubagentMetaTracker } from './subagents.ts';

/**
 * Pure projection of `stitchkit/agent-executor/acp` deltas onto StitchMux's unified native snapshot
 * and bounded live content buffer.
 */
export class AntigravityProjection {
  private value: ManagedRuntimeSnapshot;
  private textItems = new Map<string, number>();
  private activeTextItem: { turnId: string; itemId: string } | null = null;
  private subagents = new SubagentMetaTracker();
  private background = new AntigravityBackgroundTracker();
  private sessionDir: string;
  private autonomousTurnId: string | null = null;
  private autonomousSeq = 0;
  private turnError: NativeTurnError | null = null;

  constructor(
    m: MachineConfig,
    session: Session & { nativeSession: NonNullable<Session['nativeSession']> },
    private content: ContentBuffer,
    generation: string,
    providerPid = process.pid,
  ) {
    this.sessionDir = session.dir;
    const at = new Date().toISOString();
    this.value = {
      protocol: 1,
      provider: 'antigravity',
      machine: m.rcPrefix,
      session: session.name,
      threadId: session.uuid,
      generation,
      registrationGeneration: session.registrationGeneration,
      nativeSession: session.nativeSession,
      nativeSelection: null,
      permissionMode: 'default',
      sequence: 0,
      pid: process.pid,
      providerPid,
      version: VERSION,
      connected: false,
      state: 'unknown',
      reason: 'starting',
      observedAt: at,
      expiresAt: at,
      turn: null,
      events: [],
      nativeSequence: 0,
      nativeItems: [],
      pendingRequests: [],
    };
  }

  snapshot(): ManagedRuntimeSnapshot {
    return ManagedRuntimeSnapshotSchema.parse(structuredClone(this.value));
  }

  get knownSubagents(): ReadonlyMap<string, SubagentInvocationMeta> {
    return this.subagents.all;
  }

  seedSubagentMeta(entries: ReadonlyMap<string, SubagentInvocationMeta>): void {
    this.subagents.seed(entries);
  }

  setPlan(plan: RuntimePlan | null): boolean {
    if (JSON.stringify(this.value.plan ?? null) === JSON.stringify(plan)) return false;
    this.value.plan = plan;
    this.touch();
    return true;
  }

  setSubagents(subagents: RuntimeSubagent[]): boolean {
    const prev = this.value.subagents ?? [];
    if (JSON.stringify(prev) === JSON.stringify(subagents)) return false;
    this.value.subagents = subagents;
    this.touch();
    return true;
  }

  /** Publish an intermediate or authoritative usage record onto `${turnId}:usage`. */
  recordTurnUsage(turnId: string, body: Record<string, unknown>, usage: NativeUsage): void {
    this.content.lifecycle('usage', turnId, `${turnId}:usage`, 'updated', JSON.stringify(body));
    this.appendItem({
      kind: 'usage',
      stage: 'updated',
      nativeId: `${turnId}:usage`,
      turnId,
      requestId: null,
      status: 'updated',
      text: null,
      tool: null,
      usage,
    });
    this.touch();
  }

  hasRunningBackgroundTasks(): boolean {
    return this.background.hasRunningTasks();
  }

  hasOpenAutonomousTurn(): boolean {
    return this.autonomousTurnId !== null;
  }

  reconcileBackgroundProcesses(
    liveProcesses: readonly LiveBackgroundProcess[],
    nowMs = Date.now(),
  ): boolean {
    if (!this.background.reconcileProcesses(liveProcesses, nowMs)) return false;
    this.syncBackgroundFields(true, false);
    this.touch();
    return true;
  }

  markBackgroundTaskStopped(
    selector: { callId?: string | null; taskId?: string | null },
    nowIso = new Date().toISOString(),
  ): boolean {
    if (!this.background.markStopped(selector, nowIso)) return false;
    this.syncBackgroundFields(true, false);
    this.touch();
    return true;
  }

  /** Apply one post-settle delta arriving between turns (no active `startTurn`). */
  applyPostSettleDelta(delta: ExecutorDelta): { openedAutonomousTurn: boolean } {
    if (delta.type === 'tool-result') {
      const turnId = this.autonomousTurnId ?? this.value.turn?.id ?? 'post-settle';
      this.applyDelta({ ...delta, turnId });
      return { openedAutonomousTurn: false };
    }
    if (
      delta.type === 'text' ||
      delta.type === 'reasoning' ||
      delta.type === 'tool-call' ||
      delta.type === 'usage' ||
      delta.type === 'plan'
    ) {
      let opened = false;
      if (this.autonomousTurnId === null) {
        const reason = this.background.consumeWakeupReason(Date.now());
        this.startAutonomousTurn(reason);
        opened = true;
      }
      const turnId = this.autonomousTurnId ?? 'post-settle';
      this.applyDelta({ ...delta, turnId });
      return { openedAutonomousTurn: opened };
    }
    this.applyDelta(delta);
    return { openedAutonomousTurn: false };
  }

  /** Close an open autonomous between-turns turn once post-settle output stops arriving. */
  finalizeAutonomousTurn(): boolean {
    const turnId = this.autonomousTurnId;
    if (turnId === null) return false;
    this.autonomousTurnId = null;
    this.turnError = null;
    this.value.reason = null;
    this.finishActiveText();
    this.content.completeText(turnId);
    this.markTurnTextItemsCompleted(turnId);
    if (this.background.onTurnEnd()) this.syncBackgroundFields(true, false);
    this.value.turn = {
      id: turnId,
      status: 'completed',
      startedAt: this.value.turn?.startedAt ?? new Date().toISOString(),
      autonomous: true,
      ...(this.value.turn?.wakeupReason === undefined
        ? {}
        : { wakeupReason: this.value.turn.wakeupReason }),
    };
    this.value.pendingRequests = [];
    this.content.lifecycle('terminal', turnId, `${turnId}:end`, 'completed');
    this.appendItem({
      kind: 'terminal',
      stage: 'completed',
      nativeId: `${turnId}:end`,
      turnId,
      requestId: null,
      status: 'completed',
      text: null,
      tool: null,
      usage: null,
    });
    this.syncState();
    this.touch('turn-end');
    return true;
  }

  private startAutonomousTurn(wakeupReason: TurnWakeupReason): void {
    this.autonomousSeq += 1;
    const turnId = `auto:${this.value.generation.slice(0, 8)}:${this.autonomousSeq}`;
    const startedAt = new Date().toISOString();
    this.autonomousTurnId = turnId;
    this.activeTextItem = null;
    this.turnError = null;
    this.value.reason = null;
    this.value.turn = {
      id: turnId,
      status: 'inProgress',
      startedAt,
      autonomous: true,
      wakeupReason,
    };
    this.syncState();
    this.touch('turn-start');
  }

  setSelection(
    model: NativeModelSelection,
    effort: string | undefined,
    source: 'admission' | 'settings',
    turnId: string | null,
  ): void {
    this.value.nativeSelection = {
      model,
      options: {
        runtime: 'antigravity',
        model,
        ...(effort === undefined ? {} : { effort }),
      },
      source,
      turnId,
    };
  }

  setPermissionMode(mode: PermissionMode): void {
    this.value.permissionMode = mode;
  }

  ready(): void {
    this.value.connected = true;
    this.value.reason = null;
    this.syncState();
    this.touch();
  }

  unavailable(reason: string): void {
    this.value.connected = false;
    this.value.state = 'unknown';
    this.value.reason = reason;
    this.value.pendingRequests = [];
    this.touch('unavailable');
  }

  startTurn(turnId: string, startedAt: string): void {
    this.finalizeAutonomousTurn();
    this.activeTextItem = null;
    this.turnError = null;
    this.value.reason = null;
    this.value.turn = { id: turnId, status: 'inProgress', startedAt };
    this.syncState();
    this.touch('turn-start');
  }

  failTurn(
    turnId: string,
    status: 'failed' | 'interrupted',
    reason?: string,
    code: NativeTurnErrorCode = 'runtime_error',
  ): void {
    this.activeTextItem = null;
    const cleanedReason =
      reason === undefined
        ? undefined
        : code === 'runtime_error'
          ? sanitizeRuntimeErrorMessage(reason)
          : reason;
    const terminalError =
      status === 'failed'
        ? (this.turnError ?? (cleanedReason ? makeNativeTurnError(code, cleanedReason) : null))
        : null;
    this.turnError = null;
    const terminalText = status === 'failed' ? (terminalError?.message ?? null) : null;
    this.value.turn = {
      id: turnId,
      status,
      startedAt: this.value.turn?.startedAt ?? new Date().toISOString(),
      ...(terminalError === null ? {} : { error: terminalError }),
    };
    if (status === 'failed' && terminalError !== null) {
      this.value.reason = clipUtf8(`${terminalError.code}: ${terminalError.message}`, 256).text;
    } else if (reason !== undefined) {
      this.value.reason = clipUtf8(reason, 256).text;
    } else {
      this.value.reason = null;
    }
    this.value.pendingRequests = [];
    this.content.lifecycle(
      'terminal',
      turnId,
      `${turnId}:end`,
      status,
      terminalText,
      terminalError ?? undefined,
    );
    this.appendItem({
      kind: 'terminal',
      stage: 'completed',
      nativeId: `${turnId}:end`,
      turnId,
      requestId: null,
      status,
      text: terminalText,
      ...(terminalError === null ? {} : { error: terminalError }),
      tool: null,
      usage: null,
    });
    this.syncState();
    this.touch('turn-end');
  }

  /** Apply one normalized delta emitted by `stitchkit/agent-executor/acp`. */
  applyDelta(delta: ExecutorDelta): void {
    switch (delta.type) {
      case 'text': {
        const itemId = `${delta.turnId}:${delta.itemId}`;
        const stopped = this.background.observeSystemText(delta.text, new Date().toISOString());
        if (stopped.changedTasks || stopped.changedWaits) {
          this.syncBackgroundFields(stopped.changedTasks, stopped.changedWaits);
        }
        this.switchTextSegment(delta.turnId, itemId);
        this.content.text('assistant', delta.turnId, itemId, delta.text, 'append');
        this.appendTextItem('assistant', delta.turnId, itemId, delta.text);
        return;
      }
      case 'reasoning': {
        const itemId = `${delta.turnId}:${delta.itemId}`;
        this.switchTextSegment(delta.turnId, itemId);
        this.content.text('reasoning-summary', delta.turnId, itemId, delta.text, 'append');
        this.appendTextItem('reasoning', delta.turnId, itemId, delta.text);
        return;
      }
      case 'tool-call':
        this.finishActiveText();
        this.applyToolCall(delta);
        return;
      case 'tool-result':
        this.finishActiveText();
        this.applyToolResult(delta);
        return;
      case 'plan': {
        const planUpdate = extractPlanFromExecutorDelta(delta, new Date().toISOString());
        if (planUpdate !== null) {
          this.setPlan(planUpdate.kind === 'remove' ? null : planUpdate.plan);
        }
        return;
      }
      case 'request': {
        const request = buildAcpPendingRequest(delta);
        if (this.value.pendingRequests.length < 16) {
          this.value.pendingRequests = [
            ...this.value.pendingRequests.filter((item) => item.requestId !== request.requestId),
            request,
          ];
        }
        this.content.lifecycle(
          'request',
          delta.turnId,
          request.requestId,
          'requested',
          request.reason,
        );
        this.syncState();
        this.touch();
        return;
      }
      case 'request-resolved': {
        this.value.pendingRequests = this.value.pendingRequests.filter(
          (item) => item.requestId !== delta.interactionId,
        );
        this.content.lifecycle('request', delta.turnId, delta.interactionId, 'resolved');
        this.syncState();
        this.touch();
        return;
      }
      case 'usage': {
        const { body, usage } = buildAcpUsageRecord(delta);
        this.recordTurnUsage(delta.turnId, body, usage);
        return;
      }
      case 'context-usage': {
        const usage = buildAcpContextUsage(delta);
        if (usage !== null) {
          this.value.contextUsage = usage;
          this.touch();
        }
        return;
      }
      case 'turn-end': {
        if (delta.outcome === 'completed') {
          this.finishActiveText();
          this.content.completeText(delta.turnId);
          this.markTurnTextItemsCompleted(delta.turnId);
        } else {
          this.activeTextItem = null;
        }
        if (this.background.onTurnEnd()) {
          this.syncBackgroundFields(true, false);
        }
        const terminalError = delta.outcome === 'failed' ? this.turnError : null;
        this.turnError = null;
        this.value.reason =
          terminalError === null
            ? null
            : clipUtf8(`${terminalError.code}: ${terminalError.message}`, 256).text;
        this.value.turn = {
          id: delta.turnId,
          status: delta.outcome,
          startedAt: this.value.turn?.startedAt ?? new Date().toISOString(),
          ...(terminalError === null ? {} : { error: terminalError }),
        };
        this.value.pendingRequests = [];
        this.content.lifecycle(
          'terminal',
          delta.turnId,
          `${delta.turnId}:end`,
          delta.outcome,
          terminalError?.message ?? null,
          terminalError ?? undefined,
        );
        this.appendItem({
          kind: 'terminal',
          stage: 'completed',
          nativeId: `${delta.turnId}:end`,
          turnId: delta.turnId,
          requestId: null,
          status: delta.outcome,
          text: terminalError?.message ?? null,
          ...(terminalError === null ? {} : { error: terminalError }),
          tool: null,
          usage: null,
        });
        this.syncState();
        this.touch('turn-end');
        return;
      }
      case 'error': {
        if (
          delta.kind !== 'unhandled' &&
          (this.value.turn === null || this.value.turn.status === 'inProgress')
        ) {
          this.turnError = nativeTurnErrorFromExecutorKind(delta.kind, delta.message);
          this.value.reason = clipUtf8(
            `${this.turnError.code}: ${this.turnError.message}`,
            256,
          ).text;
        }
        this.touch();
        return;
      }
      case 'window':
      case 'status':
        return;
    }
  }

  pendingRequest(requestId: string): NativePendingRequest | null {
    return this.value.pendingRequests.find((item) => item.requestId === requestId) ?? null;
  }

  resolvePending(requestId: string, decision: string): void {
    const existing = this.pendingRequest(requestId);
    this.value.pendingRequests = this.value.pendingRequests.filter(
      (item) => item.requestId !== requestId,
    );
    if (existing !== null) {
      this.content.lifecycle('request', existing.turnId, requestId, decision);
    }
    this.syncState();
    this.touch();
  }

  touch(kind: ManagedRuntimeSnapshot['events'][number]['kind'] = 'state'): void {
    const now = Date.now();
    this.value.observedAt = new Date(now).toISOString();
    this.value.expiresAt = new Date(now + NATIVE_RUNTIME_TTL_MS).toISOString();
    this.value.events.push({
      sequence: ++this.value.sequence,
      at: this.value.observedAt,
      kind,
      state: this.value.state,
      turn: nativeEventTurn(this.value.turn),
    });
    if (this.value.events.length > NATIVE_RUNTIME_MAX_EVENTS) this.value.events.shift();
  }

  private applyToolCall(delta: Extract<ExecutorDelta, { type: 'tool-call' }>): void {
    const name = observedToolName(delta.toolName.slice(0, 128));
    const meta = extractAcpToolMeta(delta.provider);
    const rawInput = delta.input;
    const nowIso = new Date().toISOString();
    if (name === 'update_steps') {
      const plan = extractPlanFromUpdateSteps(rawInput, nowIso);
      if (plan !== null) this.value.plan = plan;
    }
    if (name === 'invoke_subagent') this.subagents.recordCall(delta.callId, rawInput);
    const tracked = this.background.recordToolCall(
      delta.callId,
      name,
      rawInput,
      this.sessionDir,
      nowIso,
    );
    if (tracked.changedTasks || tracked.changedWaits) {
      this.syncBackgroundFields(tracked.changedTasks, tracked.changedWaits);
    }
    const lifecycle = meta?.status?.toLowerCase() === 'pending' ? 'pending' : 'running';
    const payload = buildToolPayload({
      toolName: name ?? 'tool',
      title: meta?.title,
      kind: meta?.kind,
      locations: meta?.locations,
      input: rawInput,
    });
    this.recordTool(delta.turnId, delta.callId, name, lifecycle, 'unknown', 'started', payload);
  }

  private applyToolResult(delta: Extract<ExecutorDelta, { type: 'tool-result' }>): void {
    const name = observedToolName(delta.toolName.slice(0, 128));
    const meta = extractAcpToolMeta(delta.provider);
    const rawOutput = delta.output;
    if (name === 'invoke_subagent') this.subagents.recordResult(delta.callId, rawOutput);
    const outcome =
      delta.outcome === 'success'
        ? 'succeeded'
        : delta.outcome === 'interrupted'
          ? 'interrupted'
          : 'failed';
    const tracked = this.background.recordToolResult(
      delta.callId,
      name,
      rawOutput,
      outcome,
      new Date().toISOString(),
      this.value.subagents ?? [],
    );
    if (tracked.changedTasks || tracked.changedWaits) {
      this.syncBackgroundFields(tracked.changedTasks, tracked.changedWaits);
    }
    const payload = buildToolPayload({
      toolName: name ?? 'tool',
      title: meta?.title,
      kind: meta?.kind,
      locations: meta?.locations,
      output: tracked.enrichedOutput,
    });
    this.recordTool(delta.turnId, delta.callId, name, 'completed', outcome, 'completed', payload);
  }

  private syncBackgroundFields(changedTasks: boolean, changedWaits: boolean): void {
    if (changedTasks) {
      this.value.backgroundTasks = this.background.backgroundTasks;
    }
    if (changedWaits) {
      this.value.scheduledWaits = this.background.scheduledWaits;
    }
  }

  private recordTool(
    turnId: string,
    callId: string,
    name: string | null,
    lifecycle: 'pending' | 'running' | 'completed',
    outcome: 'unknown' | 'succeeded' | 'interrupted' | 'failed',
    stage: 'started' | 'completed',
    payload: ReturnType<typeof buildToolPayload>,
  ): void {
    this.content.tool(turnId, callId, {
      callId,
      name,
      lifecycle,
      outcome,
      exitCode: null,
      ...payload,
    });
    this.appendItem({
      kind: 'tool',
      stage,
      nativeId: callId.slice(0, 256),
      turnId,
      requestId: null,
      status: lifecycle,
      text: payload.summary ?? payload.title ?? null,
      tool: name ?? 'tool',
      usage: null,
    });
    this.touch();
  }

  private syncState(): void {
    if (!this.value.connected) {
      this.value.state = 'unknown';
      return;
    }
    const waiting = this.value.pendingRequests[0];
    if (waiting !== undefined) {
      this.value.state = waiting.kind === 'input' ? 'waiting-input' : 'waiting-approval';
      return;
    }
    this.value.state = this.value.turn?.status === 'inProgress' ? 'working' : 'idle';
  }

  private switchTextSegment(turnId: string, itemId: string): void {
    if (
      this.activeTextItem !== null &&
      (this.activeTextItem.turnId !== turnId || this.activeTextItem.itemId !== itemId)
    ) {
      this.finishActiveText();
    }
    this.activeTextItem = { turnId, itemId };
  }

  private finishActiveText(): void {
    if (this.activeTextItem === null) return;
    const { turnId, itemId } = this.activeTextItem;
    this.activeTextItem = null;
    this.content.completeText(turnId, itemId);
    const index = this.textItems.get(itemId);
    if (index !== undefined) {
      const existing = this.value.nativeItems[index];
      if (existing && existing.stage === 'updated') {
        this.value.nativeItems[index] = { ...existing, stage: 'completed' };
      }
    }
  }

  private markTurnTextItemsCompleted(turnId: string): void {
    for (let i = 0; i < this.value.nativeItems.length; i++) {
      const item = this.value.nativeItems[i];
      if (
        item &&
        item.turnId === turnId &&
        (item.kind === 'assistant' || item.kind === 'reasoning') &&
        item.stage === 'updated'
      ) {
        this.value.nativeItems[i] = { ...item, stage: 'completed' };
      }
    }
  }

  private appendTextItem(
    kind: 'assistant' | 'reasoning',
    turnId: string,
    itemId: string,
    text: string,
  ): void {
    const index = this.textItems.get(itemId);
    if (index === undefined) {
      this.textItems.set(
        itemId,
        this.appendItem({
          kind,
          stage: 'updated',
          nativeId: itemId.slice(0, 256),
          turnId,
          requestId: null,
          status: null,
          text: text.slice(-8_192),
          tool: null,
          usage: null,
        }),
      );
      return;
    }
    const existing = this.value.nativeItems[index];
    if (existing) {
      this.value.nativeItems[index] = {
        ...existing,
        text: `${existing.text ?? ''}${text}`.slice(-8_192),
      };
    }
  }

  private appendItem(item: Omit<NativeSnapshot['nativeItems'][number], 'sequence' | 'at'>): number {
    this.value.nativeSequence += 1;
    this.value.nativeItems.push({
      ...item,
      sequence: this.value.nativeSequence,
      at: new Date().toISOString(),
    });
    if (this.value.nativeItems.length > NATIVE_RUNTIME_MAX_NATIVE_ITEMS) {
      const dropped = this.value.nativeItems.length - NATIVE_RUNTIME_MAX_NATIVE_ITEMS;
      this.value.nativeItems.splice(0, dropped);
      for (const [key, at] of this.textItems) {
        if (at < dropped) this.textItems.delete(key);
        else this.textItems.set(key, at - dropped);
      }
    }
    return this.value.nativeItems.length - 1;
  }
}
