import type { MachineConfig } from '../../types.ts';
import { SnapshotPublisher } from '../../util/snapshotPublisher.ts';
import { VERSION } from '../../util/version.ts';
import { findActiveAppGrantById } from '../grants/store.ts';
import { projectLocalAccounts } from './accounts.ts';
import {
  ACCOUNT_WATCH_MAX_READERS,
  type AccountWatchSnapshot,
  AccountWatchSnapshotSchema,
} from './schema.ts';

/**
 * Resident local account & plan-limit snapshot publisher for `watchAccounts`.
 *
 * Owner subscribers see all local profiles and sessions; App Grant subscribers receive a
 * per-grant projection computed strictly from in-scope sessions and allowed profiles, skipping
 * ticks where nothing visible to that grant changed and terminating immediately on revocation.
 */
export class AccountPublisher extends SnapshotPublisher<AccountWatchSnapshot> {
  private unavailableReason: string | null = null;
  private latestMachine: MachineConfig;

  constructor(
    initial: MachineConfig,
    private readonly currentMachine: () => MachineConfig = () => initial,
  ) {
    const now = new Date().toISOString();
    super(
      {
        protocol: 1,
        version: VERSION,
        machine: initial.rcPrefix,
        generation: crypto.randomUUID(),
        sequence: 0,
        status: 'live',
        reason: null,
        observedAt: now,
        accounts: [],
        problems: [],
      },
      { label: 'Accounts', limit: ACCOUNT_WATCH_MAX_READERS },
    );
    this.latestMachine = initial;
  }

  private resolveMachine(): MachineConfig {
    try {
      this.latestMachine = this.currentMachine();
    } catch {
      // Keep last known valid machine config if disk config is transiently unreadable.
    }
    return this.latestMachine;
  }

  read(now = Date.now()): AccountWatchSnapshot {
    const m = this.resolveMachine();
    if (this.unavailableReason !== null) {
      return AccountWatchSnapshotSchema.parse({
        ...this.snapshot,
        machine: m.rcPrefix,
        status: 'unavailable',
        reason: this.unavailableReason,
        observedAt: new Date(now).toISOString(),
        accounts: [],
        problems: [],
      });
    }
    const projected = projectLocalAccounts(m, null, { now });
    return AccountWatchSnapshotSchema.parse({
      ...this.snapshot,
      machine: m.rcPrefix,
      status: 'live',
      reason: null,
      observedAt: projected.observedAt,
      accounts: projected.accounts,
      problems: projected.problems,
    });
  }

  /** Push a fresh revision to all active `watchAccounts` subscribers. */
  refresh(machine?: MachineConfig): void {
    if (this.readers.closed) return;
    if (machine !== undefined) this.latestMachine = machine;
    this.unavailableReason = null;
    this.snapshot = {
      ...this.snapshot,
      machine: this.latestMachine.rcPrefix,
      sequence: this.snapshot.sequence + 1,
      status: 'live',
      reason: null,
    };
    this.notify();
  }

  unavailable(reason: 'daemon-stopped' | string): void {
    this.unavailableReason = reason;
    this.snapshot = {
      ...this.snapshot,
      sequence: this.snapshot.sequence + 1,
      status: 'unavailable',
      reason,
    };
    this.notify();
  }

  /**
   * Per-grant projected stream: filters sessions & profiles before `fleetAccounts()`, suppresses
   * idle ticks caused by foreign apps/profiles, and terminates immediately if the grant is revoked.
   */
  subscribeForGrant(
    m: MachineConfig,
    grantId: string,
    signal: AbortSignal,
  ): AsyncIterable<AccountWatchSnapshot> {
    const base = this.subscribe(signal);
    const self = this;
    return (async function* () {
      let lastDigest: string | null = null;
      for await (const snapshot of base) {
        if (signal.aborted) break;
        const grant = findActiveAppGrantById(m, grantId);
        if (grant === null) break;
        if (snapshot.status === 'unavailable') {
          const unavailableFrame = AccountWatchSnapshotSchema.parse({
            ...snapshot,
            accounts: [],
            problems: [],
          });
          const digest = JSON.stringify([
            unavailableFrame.status,
            unavailableFrame.reason,
          ]);
          if (digest === lastDigest) continue;
          lastDigest = digest;
          yield unavailableFrame;
          continue;
        }
        const current = self.resolveMachine();
        const projected = projectLocalAccounts(current, grant);
        const frame = AccountWatchSnapshotSchema.parse({
          ...snapshot,
          machine: current.rcPrefix,
          status: 'live',
          reason: null,
          observedAt: projected.observedAt,
          accounts: projected.accounts,
          problems: projected.problems,
        });
        const digest = JSON.stringify([
          frame.status,
          frame.reason,
          frame.accounts,
          frame.problems,
        ]);
        if (digest === lastDigest) continue;
        lastDigest = digest;
        yield frame;
      }
    })();
  }
}
