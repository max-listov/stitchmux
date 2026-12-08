import { managedPeer } from '../chat/identity.ts';
import { chatEnabledFor } from '../config/chat.ts';
import { delegationStopped } from '../delegation/cancel.ts';
import { readDelegationEvidence } from '../delegation/evidence.ts';
import type { MonitoringRow, MonitoringSnapshot } from '../monitoring/schema.ts';
import { sessionApplicationPolicy } from '../policy/projection.ts';
import { runtimeCapabilities } from '../runtime/capabilities.ts';
import { hasNativeRuntime, runtimeModes } from '../runtime/modes.ts';
import { readSelectionSafe } from '../runtime/selection.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { loadSessions } from '../session/registry.ts';
import { readSleepSafe, showsAsSleepingForRecord } from '../session/sleep/store.ts';
import { readDeliveryHold } from '../session/status.ts';
import type { MachineConfig } from '../types.ts';
import { SnapshotPublisher } from '../util/snapshotPublisher.ts';
import { VERSION } from '../util/version.ts';
import { filterControlSnapshotForGrant } from './grants/policy.ts';
import { findActiveAppGrantById } from './grants/store.ts';
import {
  CONTROL_MAX_BYTES,
  CONTROL_MAX_READERS,
  type ControlRow,
  ControlRowSchema,
  type ControlSnapshot,
  ControlSnapshotSchema,
} from './schema/core.ts';
import { currentControlSnapshot } from './schema/runtimeOps.ts';

type ObservedRowInput = {
  running: boolean;
  state: ControlRow['state'] | MonitoringRow['state'];
  model: string | null;
  observedAt: string;
  memoryBytes?: number | null | undefined;
};

function projectControlRow(
  m: MachineConfig,
  session: import('../types.ts').Session,
  item: ObservedRowInput,
  maxAgeMs: number,
  preReadNative?: ReturnType<typeof readManagedRuntimeStatus> | null,
): ControlRow {
  const owned = hasNativeRuntime(session);
  const sleep = session.archived ? null : readSleepSafe(m, session);
  const stopped = delegationStopped(m, session);
  // Archived always takes precedence over any historical sleep receipt; while the process is
  // still tearing down (`item.running`), keep reporting live state rather than premature stopped.
  const sleeping = showsAsSleepingForRecord(session, item.running, sleep);
  const native =
    preReadNative !== undefined
      ? preReadNative
      : owned
        ? readManagedRuntimeStatus(m, session)
        : null;
  const deliveryHold =
    !session.archived && !stopped && (item.running || sleeping)
      ? readDeliveryHold(session.name)
      : null;
  const expiry = new Date(Date.parse(item.observedAt) + maxAgeMs).toISOString();
  return {
    ...(session.delegation === undefined ? {} : { delegation: readDelegationEvidence(m, session) }),
    identity: managedPeer(m.rcPrefix, session),
    registrationGeneration: session.registrationGeneration ?? null,
    // The mode the session runs in, from the one table that knows them; `cli` is what the
    // control row calls an interactive mode.
    runtime: owned ? runtimeModes[session.agent].native : 'cli',
    pinned: session.pinned === true,
    ...(item.memoryBytes === undefined ? {} : { memoryBytes: item.memoryBytes }),
    state:
      sleeping || stopped
        ? 'stopped'
        : native === null
          ? item.state === 'starting'
            ? 'unknown'
            : item.state
          : native.status === 'live' && native.snapshot
            ? native.snapshot.state
            : 'unknown',
    availability: native?.status ?? 'live',
    reason: sleeping ? 'sleeping' : stopped ? 'delegation-ended' : (native?.reason ?? null),
    ...(sleep === null || session.archived
      ? {}
      : {
          sleep: {
            phase: sleep.phase,
            operationId: sleep.operationId,
            updatedAt: sleep.updatedAt,
          },
        }),
    observedAt: native?.snapshot?.observedAt ?? item.observedAt,
    expiresAt: native?.snapshot?.expiresAt ?? expiry,
    turn: native?.snapshot?.turn ?? null,
    model: native?.snapshot?.nativeSelection?.model.model ?? item.model,
    driverCapabilities: runtimeCapabilities(session),
    ...(session.nativeSession === undefined
      ? {}
      : { nativeSession: native?.snapshot?.nativeSession ?? session.nativeSession }),
    ...(session.launchRecipe === undefined ? {} : { launchRecipe: session.launchRecipe }),
    selection: owned && !session.archived ? readSelectionSafe(m, session) : null,
    nativeSelection: native?.snapshot?.nativeSelection ?? null,
    ...(native?.snapshot?.nativeProfile === undefined
      ? {}
      : { nativeProfile: native.snapshot.nativeProfile }),
    ...(session.appNamespace === undefined ? {} : { appNamespace: session.appNamespace }),
    ...(session.appBindings === undefined || session.appBindings.length === 0
      ? {}
      : { appBindings: session.appBindings }),
    ...(deliveryHold === null ? {} : { deliveryHold }),
    ...sessionApplicationPolicy(m, session, session.applicationPolicy, native),
    capabilities: {
      message: chatEnabledFor(session, m),
      start: !session.archived,
      interrupt: owned,
      wait: owned,
    },
  };
}

/** One producer; readers retain revision notices, never an unbounded queue of snapshots. */
export class ControlPublisher extends SnapshotPublisher<ControlSnapshot> {
  private freshness = '';

  constructor(m: MachineConfig) {
    const now = new Date().toISOString();
    super(
      {
        protocol: 1,
        version: VERSION,
        machine: m.rcPrefix,
        generation: crypto.randomUUID(),
        sequence: 0,
        status: 'unavailable',
        reason: 'observation-pending',
        observedAt: now,
        expiresAt: now,
        omitted: 0,
        sessions: [],
      },
      { label: 'Control', limit: CONTROL_MAX_READERS },
    );
  }

  publish(m: MachineConfig, source: MonitoringSnapshot): void {
    if (this.readers.closed) return;
    const sessions = new Map(loadSessions(m).map((s) => [s.name, s]));
    const rows: ControlRow[] = [];
    let omitted = source.omitted;
    let bytes = 4096;
    for (const item of source.sessions) {
      const session = sessions.get(item.name);
      if (!session || session.uuid !== item.uuid || session.agent !== item.agent) {
        omitted++;
        continue;
      }
      const row = projectControlRow(m, session, item, source.maxAgeMs);
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes + size > CONTROL_MAX_BYTES) {
        omitted++;
        continue;
      }
      bytes += size;
      rows.push(row);
    }
    this.snapshot = ControlSnapshotSchema.parse({
      ...this.snapshot,
      sequence: this.snapshot.sequence + 1,
      status: 'live',
      reason: null,
      observedAt: source.observedAt,
      expiresAt: new Date(Date.parse(source.observedAt) + source.maxAgeMs).toISOString(),
      omitted,
      sessions: rows,
    });
    this.notify();
  }

  /**
   * Immediately project a freshly promoted native session whose own status file is already `live`,
   * so `session.get` and `watch` do not wait for the next periodic daemon observation pass.
   */
  upsertNativeSession(m: MachineConfig, session: import('../types.ts').Session): boolean {
    if (this.readers.closed || this.snapshot.status !== 'live' || !hasNativeRuntime(session))
      return false;
    const native = readManagedRuntimeStatus(m, session);
    if (native.status !== 'live' || native.snapshot === null) return false;
    const row = ControlRowSchema.parse(
      projectControlRow(
        m,
        session,
        {
          running: true,
          state: native.snapshot.state,
          model: native.snapshot.nativeSelection?.model.model ?? null,
          observedAt: native.snapshot.observedAt,
        },
        0,
        native,
      ),
    );
    const remaining = this.snapshot.sessions.filter(
      (existing) => existing.identity.session !== row.identity.session,
    );
    const nextSessions = [...remaining, row];
    const next = ControlSnapshotSchema.safeParse({
      ...this.snapshot,
      sequence: this.snapshot.sequence + 1,
      sessions: nextSessions,
    });
    if (!next.success || Buffer.byteLength(JSON.stringify(next.data)) > CONTROL_MAX_BYTES)
      return false;
    this.snapshot = next.data;
    this.notify();
    return true;
  }

  read(now = Date.now()): ControlSnapshot {
    return currentControlSnapshot(this.snapshot, now);
  }

  /**
   * Lazily filtered stream for one App Grant: projects only in-scope rows, recomputes `omitted`
   * strictly inside that scope, skips idle ticks where nothing visible to the grant changed, and
   * terminates immediately if the grant is revoked or expires.
   */
  subscribeForGrant(
    m: MachineConfig,
    grantId: string,
    signal: AbortSignal,
  ): AsyncIterable<ControlSnapshot> {
    const base = this.subscribe(signal);
    return (async function* () {
      let lastDigest: string | null = null;
      let lastExpiresMs: number | null = null;
      for await (const snapshot of base) {
        if (signal.aborted) break;
        const grant = findActiveAppGrantById(m, grantId);
        if (grant === null) break;
        const filtered = filterControlSnapshotForGrant(m, grant, snapshot);
        const stableRows = filtered.sessions.map(
          ({ observedAt: _o, expiresAt: _e, ...rest }) => rest,
        );
        const digest = JSON.stringify([
          filtered.status,
          filtered.reason,
          filtered.omitted,
          stableRows,
        ]);
        const expiresMs = Date.parse(filtered.expiresAt);
        const renewalDue =
          lastExpiresMs !== null &&
          Number.isFinite(lastExpiresMs) &&
          Date.now() >= lastExpiresMs - 2_000;
        if (digest === lastDigest && !renewalDue) continue;
        lastDigest = digest;
        lastExpiresMs = Number.isFinite(expiresMs) ? expiresMs : null;
        yield filtered;
      }
    })();
  }

  expire(now = Date.now()): void {
    if (this.readers.closed) return;
    const state = this.read(now);
    const freshness = JSON.stringify([state.status, state.sessions.map((s) => s.availability)]);
    if (freshness === this.freshness) return;
    this.freshness = freshness;
    this.snapshot.sequence++;
    this.notify();
  }

  unavailable(reason: string): void {
    this.snapshot = {
      ...this.snapshot,
      sequence: this.snapshot.sequence + 1,
      status: 'unavailable',
      reason,
    };
    this.notify();
  }
}
