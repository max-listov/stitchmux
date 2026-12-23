import { nativeContextInfo } from '../agent/claude/native/context.ts';
import type { PaneScan } from '../agent/index.ts';
import type { MachineConfig, Session, TranscriptMessage } from '../types.ts';
import {
  NATIVE_RUNTIME_STARTUP_GRACE_MS,
  type NativeSnapshot,
} from './projectionSchema.ts';
import type { ManagedRuntimeRead } from './schema.ts';
import { readManagedRuntimeStatus } from './status.ts';

export type NativeStep = Pick<
  TranscriptMessage,
  'kind' | 'role' | 'toolName' | 'createdAt'
>;

export interface NativeActivity {
  atMs: number | null;
  step: NativeStep | null;
}

/** Combine file-backed and live native conversation timestamps without fabricating either. */
export function latestActivityMs(
  transcriptMs: number | null,
  nativeMs: number | null,
): number | null {
  if (transcriptMs !== null && nativeMs !== null) return Math.max(transcriptMs, nativeMs);
  return transcriptMs ?? nativeMs;
}

/**
 * Latest conversation activity from a live native runtime snapshot.
 *
 * Native runtimes that keep no JSONL transcript on disk report their conversation items in
 * `nativeItems`; picking the newest user/assistant/reasoning/tool item yields both `lastActivityAt`
 * and structural `step`, falling back to `turn.startedAt` when a turn is active before any item
 * has landed.
 */
function nativeLastActivity(snapshot: NativeSnapshot | null): NativeActivity {
  if (snapshot === null) return { atMs: null, step: null };
  for (let i = snapshot.nativeItems.length - 1; i >= 0; i--) {
    const item = snapshot.nativeItems[i];
    if (
      item === undefined ||
      (item.kind !== 'user' &&
        item.kind !== 'assistant' &&
        item.kind !== 'reasoning' &&
        item.kind !== 'tool')
    )
      continue;
    const parsed = Date.parse(item.at);
    return {
      atMs: Number.isFinite(parsed) ? parsed : null,
      step: {
        kind:
          item.kind === 'tool'
            ? 'tool_call'
            : item.kind === 'reasoning'
              ? 'thinking'
              : 'message',
        role: item.kind === 'user' ? 'user' : 'assistant',
        toolName: item.kind === 'tool' ? item.tool : null,
        createdAt: item.at,
      },
    };
  }
  const turnAt = snapshot.turn?.startedAt
    ? Date.parse(snapshot.turn.startedAt)
    : Number.NaN;
  return { atMs: Number.isFinite(turnAt) ? turnAt : null, step: null };
}

/** Unavailable reasons expected while a freshly spawned native supervisor is still booting. */
const NATIVE_STARTUP_UNAVAILABLE_REASONS = new Set([
  'missing',
  'producer-stopped',
  'disconnected',
  'starting',
  'identity-mismatch',
]);

/**
 * True when a running native session host is within its bounded startup window and its status
 * file reflects a boot in progress (absent, stale dead prior PID, or initial connecting state),
 * never masking corrupt/unauthorized files (`invalid`, `oversized`, `unauthorized`, `clock-skew`)
 * or sessions whose startup window has expired.
 */
export function isNativeRuntimeStarting(
  read: ManagedRuntimeRead,
  startedAtSec: number | undefined,
  now: number,
  startupGraceMs = NATIVE_RUNTIME_STARTUP_GRACE_MS,
): boolean {
  if (startedAtSec === undefined || !Number.isFinite(startedAtSec)) return false;
  const elapsedMs = now - startedAtSec * 1000;
  // `startedAt` is stored in integer seconds and may be observed slightly after `now` was captured
  // at the start of an observation pass; reject gross future skew and expired startup windows.
  if (elapsedMs < -2_000 || elapsedMs >= startupGraceMs) return false;
  if (read.status === 'live') return read.snapshot?.state === 'unknown';
  if (read.status === 'unavailable') {
    return read.reason !== null && NATIVE_STARTUP_UNAVAILABLE_REASONS.has(read.reason);
  }
  return false;
}

export function managedRuntimeView(
  m: MachineConfig,
  s: Session,
  now = Date.now(),
  startedAtSec?: number,
): {
  read: ManagedRuntimeRead;
  starting: boolean;
  state: 'working' | 'compacting' | 'idle' | 'blocked' | 'unknown';
  lifecycleError: string | null;
  atPrompt: string | null;
  turnStartedAt: string | null;
  activity: NativeActivity;
  scan: PaneScan;
} {
  const read = readManagedRuntimeStatus(m, s, now);
  const native = read.snapshot?.state ?? 'unknown';
  const atPrompt =
    native === 'waiting-approval' || native === 'waiting-input' ? native : null;
  // The runtime's own measurement, not a pane scrape: a native session has no pane to read, which is
  // why it reported no context at all before this.
  const context = nativeContextInfo(read.snapshot);
  const starting = isNativeRuntimeStarting(read, startedAtSec, now);
  const transientExpired = read.status === 'stale' && read.transient === true;
  const activeTurn = native === 'working' || native === 'compacting';
  const state =
    native === 'working'
      ? 'working'
      : native === 'compacting'
        ? 'compacting'
        : native === 'idle' || atPrompt !== null
          ? 'idle'
          : starting || transientExpired
            ? 'unknown'
            : 'blocked';
  return {
    read,
    starting,
    state,
    lifecycleError:
      state === 'blocked'
        ? `native status unavailable: ${read.reason ?? read.snapshot?.reason ?? 'unknown'}`
        : null,
    atPrompt,
    turnStartedAt: activeTurn ? (read.snapshot?.turn?.startedAt ?? null) : null,
    activity:
      read.status === 'live'
        ? nativeLastActivity(read.snapshot)
        : { atMs: null, step: null },
    scan: {
      ready: read.status === 'live',
      state: native === 'unknown' ? 'indeterminate' : activeTurn ? 'working' : 'idle',
      atPrompt,
      contextLabel: context.text ?? '-',
      context,
    },
  };
}
