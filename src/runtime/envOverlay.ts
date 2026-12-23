import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { refusals } from '../control/schema/refusals.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import {
  type SessionEnvironment,
  type SessionEnvironmentInput,
  SessionEnvironmentSchema,
} from './envOverlaySchema.ts';
import { managedRuntimeRoot } from './status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJournal,
  readPrivateJson,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
} from './store.ts';

/**
 * Private per-session secret environment overlay store (`<managedRuntimeRoot>/env-overlay.json`,
 * mode `0o600`).
 *
 * Secret values live exclusively in this private per-session file and in the child runtime's own
 * process environment — never in `sessions.jsonl`, `create-requests.json`, `wake-operations.json`,
 * `LaunchStamp`, `status.json`, `monitoring-status.json`, `native.read`, receipts, or logs.
 */

const ENV_OVERLAY_FILE = 'env-overlay.json';
const ENV_OVERLAY_MAX_BYTES = 256 * 1024;

const EnvOverlayFileSchema = z
  .object({
    version: z.literal(1),
    registrationGeneration: z.uuid().optional(),
    entries: SessionEnvironmentSchema,
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type EnvOverlayTarget = Pick<Session, 'name' | 'uuid'> &
  Partial<Pick<Session, 'registrationGeneration'>>;

export function envOverlayPath(
  m: Pick<MachineConfig, 'stateDir'>,
  session: Pick<Session, 'name' | 'uuid'>,
): string {
  return join(managedRuntimeRoot(m, session), ENV_OVERLAY_FILE);
}

/** Deterministic SHA-256 digest of a normalized environment overlay for idempotency checks without storing secrets. */
export function envOverlayFingerprint(entries: SessionEnvironmentInput): string {
  const normalized = SessionEnvironmentSchema.parse(entries);
  const sorted = [...normalized].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  return createHash('sha256').update(stableJson(sorted)).digest('hex');
}

/** Convert parsed per-session environment entries into a plain key-value record. */
export function envOverlayToRecord(entries: SessionEnvironment): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) out[entry.name] = entry.value;
  return out;
}

/**
 * Atomically replace `env-overlay.json` (`0o600`) inside the session's private runtime directory.
 * Passing an empty array removes the file so no previous secret remains on disk.
 */
export async function writeEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
  entries: SessionEnvironmentInput,
): Promise<SessionEnvironment> {
  const parsed = SessionEnvironmentSchema.parse(entries);
  if (parsed.length === 0) {
    removeEnvOverlay(m, session);
    return [];
  }
  const root = managedRuntimeRoot(m, session);
  privateRuntimeDirectory(root);
  const payload = EnvOverlayFileSchema.parse({
    version: 1,
    ...(session.registrationGeneration === undefined
      ? {}
      : { registrationGeneration: session.registrationGeneration }),
    entries: parsed,
    updatedAt: new Date().toISOString(),
  });
  await atomicWrite(envOverlayPath(m, session), JSON.stringify(payload), 0o600);
  return parsed;
}

/**
 * Strictly read `env-overlay.json` with `lstat`/uid/`0o077`/size enforcement.
 * Returns `null` when absent; throws `CORRUPT_STATE` on symlink/permission/parse failure and
 * `IDENTITY_MISMATCH` if the recorded `registrationGeneration` disagrees.
 */
export function readEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
): SessionEnvironment | null {
  const file = envOverlayPath(m, session);
  const row = readPrivateJournal(file, EnvOverlayFileSchema, ENV_OVERLAY_MAX_BYTES);
  if (row === null) return null;
  if (
    session.registrationGeneration !== undefined &&
    row.registrationGeneration !== undefined &&
    row.registrationGeneration !== session.registrationGeneration
  ) {
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'Session environment overlay belongs to another registration',
    });
  }
  return row.entries;
}

/** Strictly read `env-overlay.json` as a key-value map, or `null` when absent/empty. */
export function readEnvOverlayRecord(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
): Record<string, string> | null {
  const entries = readEnvOverlay(m, session);
  if (entries === null || entries.length === 0) return null;
  return envOverlayToRecord(entries);
}

/** Non-throwing read returning sorted variable NAMES only (never values) for sandbox allowlists and `LaunchStamp`. */
export function readEnvOverlayKeysSafe(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
): string[] {
  const row = readPrivateJson(
    envOverlayPath(m, session),
    EnvOverlayFileSchema,
    ENV_OVERLAY_MAX_BYTES,
  );
  if (row === null) return [];
  if (
    session.registrationGeneration !== undefined &&
    row.registrationGeneration !== undefined &&
    row.registrationGeneration !== session.registrationGeneration
  ) {
    return [];
  }
  return row.entries.map((entry) => entry.name).sort();
}

/** Remove `env-overlay.json` best-effort. */
export function removeEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: Pick<Session, 'name' | 'uuid'>,
): void {
  rmSync(envOverlayPath(m, session), { force: true });
}

export function hasStaleEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
): boolean {
  if (session.registrationGeneration === undefined) return false;
  const state = readPrivateJsonGeneration(
    envOverlayPath(m, session),
    EnvOverlayFileSchema,
    ENV_OVERLAY_MAX_BYTES,
    (row) => row.registrationGeneration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== session.registrationGeneration
  );
}

/** Remove `env-overlay.json` only when it parses as valid state belonging to another registration. */
export function clearStaleEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: EnvOverlayTarget,
): boolean {
  const currentGeneration = session.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleEnvOverlay(m, session)) return false;
  return removePrivateJsonIf(
    envOverlayPath(m, session),
    EnvOverlayFileSchema,
    ENV_OVERLAY_MAX_BYTES,
    (row) =>
      row.registrationGeneration !== undefined &&
      row.registrationGeneration !== currentGeneration,
  ).removed;
}

/** Move a provisional bootstrap `env-overlay.json` onto a promoted session identity (e.g. Codex uuid promotion). */
export async function migrateEnvOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  from: EnvOverlayTarget,
  to: EnvOverlayTarget,
): Promise<boolean> {
  if (from.name === to.name && from.uuid === to.uuid) return false;
  const sourcePath = envOverlayPath(m, from);
  if (!existsSync(sourcePath)) return false;
  const entries = readEnvOverlay(m, from);
  if (entries === null) return false;
  await writeEnvOverlay(m, to, entries);
  removeEnvOverlay(m, from);
  return true;
}
