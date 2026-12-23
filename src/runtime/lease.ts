import { NATIVE_RUNTIME_EXPIRED_GRACE_MS } from './projectionSchema.ts';

export interface RuntimeLease {
  pid: number;
  providerPid: number;
  connected: boolean;
  reason: string | null;
  observedAt: string;
  expiresAt: string;
}

export interface RuntimeLeaseVerdict {
  status: 'live' | 'stale' | 'unavailable';
  reason: string | null;
  /** True only when both runtime PIDs are alive, connected, and expiry is within the transient grace window. */
  transient: boolean;
}

/** Process evidence and a bounded lease are shared; provider identity is never rewritten. */
export function readRuntimeLease(
  snapshot: RuntimeLease,
  now: number,
  ttlMs: number,
  expiredGraceMs = NATIVE_RUNTIME_EXPIRED_GRACE_MS,
): RuntimeLeaseVerdict {
  for (const pid of [snapshot.pid, snapshot.providerPid]) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EPERM') continue;
      return { status: 'unavailable', reason: 'producer-stopped', transient: false };
    }
  }
  if (!snapshot.connected)
    return {
      status: 'unavailable',
      reason: snapshot.reason ?? 'disconnected',
      transient: false,
    };
  const observed = Date.parse(snapshot.observedAt);
  const expires = Date.parse(snapshot.expiresAt);
  if (
    !Number.isFinite(observed) ||
    !Number.isFinite(expires) ||
    now < observed ||
    expires < observed ||
    expires - observed > ttlMs
  )
    return { status: 'unavailable', reason: 'clock-skew', transient: false };
  if (now >= expires) {
    return {
      status: 'stale',
      reason: 'expired',
      transient: now - expires < expiredGraceMs,
    };
  }
  return { status: 'live', reason: null, transient: false };
}
