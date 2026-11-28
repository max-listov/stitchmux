import { existsSync, type FSWatcher, watch } from 'node:fs';
import { dirname } from 'node:path';
import type { MachineConfig } from '../../types.ts';
import { findActiveAppGrantById, grantsStorePath } from './store.ts';

/**
 * Tracks active streaming subscriptions (`watch`, `watchNative`) keyed by `grantId` so revoking
 * an App Grant immediately aborts every stream that grant opened — whether revoked via IPC or by
 * an external CLI modifying `grants.json`.
 */
export class GrantStreamRegistry {
  private readonly active = new Map<string, Set<AbortController>>();
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncSuppressionDepth = 0;

  constructor(private readonly m: Pick<MachineConfig, 'stateDir'>) {}

  /** Register one active stream under `grantId` and return a composite signal + release hook. */
  track(grantId: string, upstream: AbortSignal): { signal: AbortSignal; release: () => void } {
    upstream.throwIfAborted();
    const controller = new AbortController();
    let bucket = this.active.get(grantId);
    if (bucket === undefined) {
      bucket = new Set();
      this.active.set(grantId, bucket);
    }
    bucket.add(controller);
    const onUpstreamAbort = () => controller.abort(upstream.reason);
    upstream.addEventListener('abort', onUpstreamAbort, { once: true });
    this.ensureWatcher();
    const release = () => {
      upstream.removeEventListener('abort', onUpstreamAbort);
      const current = this.active.get(grantId);
      if (current !== undefined) {
        current.delete(controller);
        if (current.size === 0) this.active.delete(grantId);
      }
      if (this.active.size === 0) this.stopWatcher();
    };
    return { signal: controller.signal, release };
  }

  /** Immediately abort all live streams for `grantId`; returns how many streams were aborted. */
  revoke(grantId: string): number {
    const bucket = this.active.get(grantId);
    if (bucket === undefined || bucket.size === 0) return 0;
    const controllers = [...bucket];
    this.active.delete(grantId);
    for (const controller of controllers) controller.abort(new Error('App grant revoked'));
    if (this.active.size === 0) this.stopWatcher();
    return controllers.length;
  }

  /**
   * Run an in-process grant mutation while suppressing async `fs.watch` / poll `syncFromDisk`
   * callbacks (Linux `inotify` fires immediately on `grants.json` rename and would otherwise
   * drain `active` before `grant.revoke` counts `abortedStreams`). Re-syncs on exit.
   */
  async withSuppressedSync<T>(fn: () => Promise<T>): Promise<T> {
    this.syncSuppressionDepth += 1;
    try {
      return await fn();
    } finally {
      this.syncSuppressionDepth -= 1;
      if (this.syncSuppressionDepth === 0) this.syncFromDisk();
    }
  }

  /** Re-check all currently tracked grant IDs against `grants.json` and abort any revoked/expired. */
  syncFromDisk(): number {
    if (this.syncSuppressionDepth > 0 || this.active.size === 0) return 0;
    let aborted = 0;
    for (const grantId of [...this.active.keys()]) {
      try {
        if (findActiveAppGrantById(this.m, grantId) === null) aborted += this.revoke(grantId);
      } catch {
        aborted += this.revoke(grantId);
      }
    }
    return aborted;
  }

  get activeCount(): number {
    let total = 0;
    for (const bucket of this.active.values()) total += bucket.size;
    return total;
  }

  close(): void {
    this.stopWatcher();
    for (const bucket of this.active.values()) {
      for (const controller of bucket) controller.abort(new Error('Control server closed'));
    }
    this.active.clear();
  }

  private ensureWatcher(): void {
    if (this.watcher === null) {
      const dir = dirname(grantsStorePath(this.m));
      if (existsSync(dir)) {
        try {
          this.watcher = watch(dir, (_event, filename) => {
            if (filename === null || filename === 'grants.json') this.syncFromDisk();
          });
          this.watcher.unref();
        } catch {
          this.watcher = null;
        }
      }
    }
    if (this.pollTimer === null) {
      // Fallback for filesystems or atomic renames where fs.watch misses an event.
      this.pollTimer = setInterval(() => this.syncFromDisk(), 500);
      this.pollTimer.unref();
    }
  }

  private stopWatcher(): void {
    if (this.watcher !== null) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
