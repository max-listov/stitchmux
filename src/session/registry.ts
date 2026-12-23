import { randomUUID } from 'node:crypto';
import { verifySessionProfile } from '../agent/claude/namedProfiles.ts';
import { clearChatCredential } from '../chat/auth.ts';
import { sessionsPath } from '../config/paths.ts';
import type { MachineConfig, PermissionMode, Session } from '../types.ts';
import { loadPendingRows } from './pendingStore.ts';
import { loadRegistrySessions, recoverPromotionsUnlocked } from './promotion.ts';
import { writeReadyRows } from './readyStore.ts';
import {
  clearRemovedRegistrationState,
  clearStaleRegistrationState,
} from './registrationState.ts';
import { withSessionRegistryLock } from './registryLock.ts';

/**
 * Load all managed sessions. Each file revision is checked on every call; unchanged parsing
 * is reused, with owned rows returned to each caller. Every v2 row is JSON with an explicit agent; the old pipe format is not
 * accepted because it cannot state the provider and therefore cannot be routed safely.
 */
export function loadSessions(m: MachineConfig): Session[] {
  return loadRegistrySessions(m);
}

export function findSession(sessions: Session[], name: string): Session | undefined {
  return sessions.find((s) => s.name === name);
}

export async function appendSession(m: MachineConfig, s: Session): Promise<void> {
  await withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    if (findSession(current, s.name))
      throw new Error(`'${s.name}' already in ${sessionsPath(m)}`);
    if (loadPendingRows(m).some((pending) => pending.session.name === s.name)) {
      throw new Error(`'${s.name}' already has a pending create transaction`);
    }
    if (current.some((item) => item.uuid === s.uuid))
      throw new Error(`uuid '${s.uuid}' already managed`);
    clearStaleRegistrationState(m, s);
    await writeSessionsUnlocked(m, [...current, s]);
  });
}

/** Re-pin a session to a new conversation uuid (follow-the-fork). Returns false if the
 *  name wasn't present. History files are never touched — both jsonls stay on disk. */
export async function updateSessionUuid(
  m: MachineConfig,
  name: string,
  uuid: string,
): Promise<boolean> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target) return false;
    if (current.some((item) => item.name !== name && item.uuid === uuid))
      throw new Error(`uuid '${uuid}' already managed`);
    const updated: Session = { ...target, uuid };
    if (target.uuid !== uuid) clearStaleRegistrationState(m, updated);
    await writeSessionsUnlocked(
      m,
      current.map((s) => (s.name === name ? updated : s)),
    );
    if (target.uuid !== uuid) clearRemovedRegistrationState(m, target, updated);
    else clearStaleRegistrationState(m, updated);
    return true;
  });
}

/** Change one registry row under the registry lock. Returns false if the name wasn't present. */
async function updateSession(
  m: MachineConfig,
  name: string,
  change: (session: Session) => Session,
  signal?: AbortSignal,
): Promise<boolean> {
  return withSessionRegistryLock(
    m,
    async () => {
      signal?.throwIfAborted();
      await recoverPromotionsUnlocked(m);
      const current = loadSessions(m);
      if (!findSession(current, name)) return false;
      await writeSessionsUnlocked(
        m,
        current.map((s) => (s.name === name ? change(s) : s)),
      );
      return true;
    },
    signal,
  );
}

/** The session with `key` set to `value`, or without it when `value` is undefined: a cleared
 *  override is absent from the row, so the machine default applies. */
type Clearable = {
  [K in keyof Session]-?: Record<never, never> extends Pick<Session, K> ? K : never;
}[keyof Session];

function withField<K extends Clearable>(
  session: Session,
  key: K,
  value: Session[K] | undefined,
): Session {
  const next: Session = { ...session };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

/** Set (or clear) a session's per-session permission-mode override. `mode === undefined`
 *  clears it → the session falls back to the machine default. Returns false if the name
 *  wasn't present. Takes effect on the next (re)start — the mode is a launch-time flag. */
export async function setSessionPermissionMode(
  m: MachineConfig,
  name: string,
  mode: PermissionMode | undefined,
): Promise<boolean> {
  return updateSession(m, name, (s) => withField(s, 'permissionMode', mode));
}

/**
 * Move a session's registered directory. Returns false if the name wasn't present.
 *
 * Only the named session changes: sharing a directory is a normal arrangement — two agents on one
 * checkout — and moving one of them must not move the other. Applies to the next launch; a running
 * agent's working directory belongs to its process.
 */
export async function setSessionDir(
  m: MachineConfig,
  name: string,
  dir: string,
): Promise<boolean> {
  return updateSession(m, name, (s) => ({ ...s, dir }));
}

/** Toggle a session's inter-agent chat opt-in. Returns false if the name wasn't present.
 *  Effective immediately (the store re-reads sessions on every send/deliver) — not a launch flag.
 *  `enabled === undefined` CLEARS the override so the session inherits the machine default. */
export async function setSessionChatEnabled(
  m: MachineConfig,
  name: string,
  enabled: boolean | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  return updateSession(m, name, (s) => withField(s, 'chatEnabled', enabled), signal);
}

/** Exact archive CAS: preserve the registry row/history and stop future healing or routing. */
export async function archiveSessionExact(
  m: MachineConfig,
  name: string,
  uuid: string,
): Promise<'archived' | 'duplicate' | 'missing'> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target || target.uuid !== uuid) return 'missing';
    if (target.archived) return 'duplicate';
    await writeSessionsUnlocked(
      m,
      current.map((session) =>
        session.name === name ? { ...session, archived: true } : session,
      ),
    );
    return 'archived';
  });
}

/** Declare (or clear) the env file this session's agent is launched with. `undefined` clears it, so
 *  the session gets only the base environment. Launch-time, like `mode`: applies on next restart —
 *  the recipe is read when the agent is spawned. Returns false if the name wasn't present. */
export async function setSessionEnvFile(
  m: MachineConfig,
  name: string,
  envFile: string | undefined,
): Promise<boolean> {
  return updateSession(m, name, (s) => {
    const next = withField(s, 'envFile', envFile);
    verifySessionProfile(m, next);
    return next;
  });
}

/**
 * Declare (or clear) what this session is FOR. `undefined` clears it.
 *
 * NOT launch-time, unlike `mode`, `chat` and `envFile`: a role is addressing metadata that no
 * launch reads, so it takes effect at once and never shows up as a pending restart. That is a
 * requirement, not a convenience — a second name that costs a restart to correct is one people put
 * off correcting, and a role nobody corrects lies while being trusted.
 *
 * Returns false if the name wasn't present.
 */
export async function setSessionRole(
  m: MachineConfig,
  name: string,
  role: string | undefined,
): Promise<boolean> {
  return updateSession(m, name, (s) => withField(s, 'role', role));
}

/**
 * Pin or unpin a session against sleep (`pinned: true` keeps it awake; `false` clears the flag).
 *
 * Policy metadata like `role`, never a launch flag — takes effect immediately with no restart.
 * Returns false if the name wasn't present.
 */
export async function setSessionPinned(
  m: MachineConfig,
  name: string,
  pinned: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  return updateSession(
    m,
    name,
    (s) => withField(s, 'pinned', pinned ? true : undefined),
    signal,
  );
}

/**
 * Bind an existing managed session to an `appId` so that application's grant can observe and
 * control it without recreating the conversation. Policy metadata (like `role`/`pinned`) — takes
 * effect immediately with no restart. Returns the updated bindings list, or null when absent.
 */
export async function bindSessionApp(
  m: MachineConfig,
  name: string,
  appId: string,
): Promise<string[] | null> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target) return null;
    const existing = target.appBindings ?? [];
    if (existing.includes(appId)) return existing;
    if (existing.length >= 32) throw new Error('Session appBindings capacity reached');
    const bindings = [...existing, appId];
    await writeSessionsUnlocked(
      m,
      current.map((s) => (s.name === name ? withField(s, 'appBindings', bindings) : s)),
    );
    return bindings;
  });
}

/** Remove an explicit `appId` binding from a managed session. Returns updated bindings or null. */
export async function unbindSessionApp(
  m: MachineConfig,
  name: string,
  appId: string,
): Promise<string[] | null> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target) return null;
    const existing = target.appBindings ?? [];
    const bindings = existing.filter((id) => id !== appId);
    if (bindings.length === existing.length) return bindings;
    await writeSessionsUnlocked(
      m,
      current.map((s) =>
        s.name === name
          ? withField(s, 'appBindings', bindings.length ? bindings : undefined)
          : s,
      ),
    );
    return bindings;
  });
}

/**
 * Ensure one named ready session has a durable `registrationGeneration` UUID.
 *
 * Older interactive sessions were created without one; backfilling does not affect the launch stamp
 * and never triggers a restart. Returns the updated session or null when absent.
 */
export async function ensureRegistrationGeneration(
  m: MachineConfig,
  name: string,
): Promise<Session | null> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target) return null;
    if (target.registrationGeneration !== undefined) return target;
    const updated: Session = { ...target, registrationGeneration: randomUUID() };
    clearStaleRegistrationState(m, updated);
    await writeSessionsUnlocked(
      m,
      current.map((s) => (s.name === name ? updated : s)),
    );
    return updated;
  });
}

/**
 * Idempotently backfill `registrationGeneration` on every ready session that lacks one.
 * Returns the count of backfilled rows. Does not touch running sessions or launch stamps.
 */
export async function backfillRegistrationGenerations(m: MachineConfig): Promise<number> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const backfilled: Session[] = [];
    const next = current.map((s) => {
      if (s.registrationGeneration !== undefined) return s;
      const updated: Session = { ...s, registrationGeneration: randomUUID() };
      backfilled.push(updated);
      return updated;
    });
    if (backfilled.length > 0) {
      for (const updated of backfilled) clearStaleRegistrationState(m, updated);
      await writeSessionsUnlocked(m, next);
    }
    return backfilled.length;
  });
}

/** Enable/disable ROUTER mode on a session: add/remove the "router" prompt module, and — since a
 *  router drives stitchmux chat (`msg`/`inbox`) — also enable chat when turning it on (leaving chat as-is
 *  when turning off). Launch-time, like the other prompt-affecting fields: applies on next restart.
 *  Returns false if the name wasn't present. */
export async function setSessionRouter(
  m: MachineConfig,
  name: string,
  on: boolean,
): Promise<boolean> {
  return updateSession(m, name, (s) => {
    const mods = new Set(s.promptModules);
    if (on) mods.add('router');
    else mods.delete('router');
    return { ...s, promptModules: [...mods], chatEnabled: on ? true : s.chatEnabled };
  });
}

/** Returns false if the name wasn't present. Never touches the jsonl history. */
/** Drop a row from the registry; the row removed, or null when no session has that name. */
export async function removeSession(
  m: MachineConfig,
  name: string,
  signal?: AbortSignal,
): Promise<Session | null> {
  return withSessionRegistryLock(
    m,
    async () => {
      signal?.throwIfAborted();
      await recoverPromotionsUnlocked(m);
      const current = loadSessions(m);
      const removed = findSession(current, name);
      if (!removed) return null;
      await writeSessionsUnlocked(
        m,
        current.filter((s) => s.name !== name),
      );
      return removed;
    },
    signal,
  );
}

export async function removeSessionIfUuid(
  m: MachineConfig,
  name: string,
  uuid: string,
): Promise<boolean> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target || target.uuid !== uuid) return false;
    await writeSessionsUnlocked(
      m,
      current.filter((s) => s.name !== name),
    );
    return true;
  });
}

export async function removeSessionIfGeneration(
  m: MachineConfig,
  name: string,
  generation: string,
): Promise<boolean> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadSessions(m);
    const target = findSession(current, name);
    if (!target || target.registrationGeneration !== generation) return false;
    await writeSessionsUnlocked(
      m,
      current.filter((s) => s.name !== name),
    );
    return true;
  });
}

export async function writeSessionsUnlocked(
  m: MachineConfig,
  sessions: Session[],
): Promise<void> {
  await writeReadyRows(m, sessions);
}

/**
 * Remove `chat-auth/<name>` when neither an active (non-archived) registration nor a pending
 * create transaction owns `name`. Serialized under `registry.lock` so a rolling-back create never
 * deletes the capability file of a newer session that concurrently claimed the same name.
 */
export async function clearUnownedChatCredential(
  m: MachineConfig,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return withSessionRegistryLock(
    m,
    async () => {
      signal?.throwIfAborted();
      await recoverPromotionsUnlocked(m);
      const existing = findSession(loadSessions(m), name);
      if (existing !== undefined && !existing.archived) return false;
      if (loadPendingRows(m).some((row) => row.session.name === name)) return false;
      clearChatCredential(m, name);
      return true;
    },
    signal,
  );
}
