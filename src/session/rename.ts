import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { clearChatCredential } from '../chat/auth.ts';
import { commitCursors } from '../chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../chat/identity.ts';
import { SESSION_NAME_RE } from '../chat/identitySchema.ts';
import { refusals } from '../control/schema/refusals.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import { nativeCommandPath, nativeReceiptPath } from '../runtime/response.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../runtime/status.ts';
import type { MachineConfig, Session } from '../types.ts';
import { log } from '../util/log.ts';
import { clearConversationSeen } from './conversationSeen.ts';
import { directSupervisorPath } from './directHost.ts';
import { isSessionHostRunning, stopSessionHost } from './host.ts';
import { clearLifecycleBlock } from './lifecycleBlocks.ts';
import { loadPendingRows } from './pendingStore.ts';
import { recoverPromotionsUnlocked } from './promotion.ts';
import { findSession, loadSessions, writeSessionsUnlocked } from './registry.ts';
import { withSessionRegistryLock } from './registryLock.ts';
import { sleepUnsettled } from './sleep/store.ts';
import { startSession } from './start.ts';
import { clearStatus, readLifecycle } from './status.ts';

export interface RenameSessionResult {
  previous: Session;
  renamed: Session;
  restarted: boolean;
}

export interface RenameSessionOptions {
  signal?: AbortSignal;
  expectedThreadId?: string;
  start?: typeof startSession;
}

function assertIdleForRename(m: MachineConfig, session: Session): void {
  if (hasNativeRuntime(session)) {
    const read = readManagedRuntimeStatus(m, session);
    if (
      read.status === 'live' &&
      read.snapshot !== null &&
      (read.snapshot.state === 'working' || read.snapshot.turn?.status === 'inProgress')
    ) {
      throw refusals.errors.BUSY({
        message: `Cannot rename '${session.name}' while a turn is active; wait for idle or stop it first`,
      });
    }
    return;
  }
  const lifecycle = readLifecycle(session.name);
  if (lifecycle?.state === 'working') {
    throw refusals.errors.BUSY({
      message: `Cannot rename '${session.name}' while a turn is active; wait for idle or stop it first`,
    });
  }
}

async function migrateChatCursors(
  m: MachineConfig,
  previous: Session,
  renamed: Session,
): Promise<void> {
  const oldKey = managedPeerKey(managedPeer(m.rcPrefix, previous));
  const newKey = managedPeerKey(managedPeer(m.rcPrefix, renamed));
  if (oldKey === newKey) return;
  try {
    await commitCursors(m, (fresh) => {
      const read = { ...fresh.read };
      const delivered = { ...fresh.delivered };
      const pickups = { ...fresh.pickups };
      if (read[oldKey] !== undefined) {
        read[newKey] = Math.max(read[newKey] ?? 0, read[oldKey]);
        delete read[oldKey];
      }
      if (delivered[oldKey] !== undefined) {
        delivered[newKey] = Math.max(delivered[newKey] ?? 0, delivered[oldKey]);
        delete delivered[oldKey];
      }
      if (pickups[oldKey] !== undefined) {
        pickups[newKey] = pickups[oldKey];
        delete pickups[oldKey];
      }
      return { ...fresh, read, delivered, pickups };
    });
  } catch (error) {
    log.warn({
      msg: 'chat cursor migration skipped during session rename',
      from: previous.name,
      to: renamed.name,
      error: String(error),
    });
  }
}

/**
 * Remove leftover non-lock state files sitting under `newRoot` from a previously removed
 * registration. Caller holds `registry.lock` and has verified `newName` exists in neither ready
 * sessions nor pending creates, so nothing under `newRoot` belongs to a live session.
 */
function clearDeadTargetRuntimeDir(
  m: MachineConfig,
  previous: Session,
  renamed: Session,
): void {
  const oldRoot = managedRuntimeRoot(m, previous);
  const newRoot = managedRuntimeRoot(m, renamed);
  if (oldRoot === newRoot || !existsSync(newRoot)) return;
  for (const entry of readdirSync(newRoot)) {
    if (entry.endsWith('.lock')) continue;
    rmSync(join(newRoot, entry), { recursive: true, force: true });
  }
}

function migrateManagedRuntimeDir(
  m: MachineConfig,
  previous: Session,
  renamed: Session,
): void {
  const oldRoot = managedRuntimeRoot(m, previous);
  const newRoot = managedRuntimeRoot(m, renamed);
  if (oldRoot === newRoot) return;
  clearDeadTargetRuntimeDir(m, previous, renamed);
  if (!existsSync(oldRoot)) {
    if (existsSync(newRoot) && readdirSync(newRoot).length === 0) rmdirSync(newRoot);
    return;
  }
  if (!existsSync(newRoot)) {
    mkdirSync(dirname(newRoot), { recursive: true });
    renameSync(oldRoot, newRoot);
    return;
  }
  if (readdirSync(newRoot).length === 0) {
    rmdirSync(newRoot);
    renameSync(oldRoot, newRoot);
    return;
  }
  // Only leftover lock file(s) remain under `newRoot`: move every state entry from `oldRoot` into
  // `newRoot` so the renamed session's own files always win and nothing stays orphaned in `oldRoot`.
  for (const entry of readdirSync(oldRoot)) {
    if (entry.endsWith('.lock')) continue;
    const targetPath = join(newRoot, entry);
    rmSync(targetPath, { recursive: true, force: true });
    renameSync(join(oldRoot, entry), targetPath);
  }
  if (readdirSync(oldRoot).length === 0) rmdirSync(oldRoot);
}

function cleanupOldNameState(m: MachineConfig, oldName: string): void {
  clearStatus(oldName);
  clearLifecycleBlock(m, oldName);
  clearConversationSeen(oldName);
  clearChatCredential(m, oldName);
  rmSync(directSupervisorPath(m, oldName), { force: true });
  rmSync(nativeCommandPath(m, oldName), { force: true });
  rmSync(nativeReceiptPath(m, oldName), { force: true });
}

/**
 * Atomically rename a registered session without losing its `dir`, `agent`, `profile`/`envFile`,
 * `flags`, `promptModules`, `pinned`, `chat`, `uuid`, or conversation history.
 *
 * Fail-closed on invalid names, name conflicts, missing sessions, or an active turn. Running idle
 * sessions are cleanly stopped before updating the registry and relaunched under the new name so
 * tmux, environment (`STITCHMUX_SESSION`), and Remote Control identity (`<rcPrefix>-<new>`) stay
 * consistent. Sleeping and stopped sessions remain sleeping/stopped.
 */
export async function renameRegisteredSession(
  m: MachineConfig,
  oldName: string,
  newName: string,
  options: RenameSessionOptions = {},
): Promise<RenameSessionResult> {
  if (!SESSION_NAME_RE.test(newName) || newName.length > 256) {
    throw refusals.errors.INVALID_INPUT({
      message: `Invalid session name '${newName}' (use letters, digits, '.', '_' or '-')`,
    });
  }
  if (oldName === newName) {
    throw refusals.errors.INVALID_INPUT({
      message: `New session name '${newName}' is the same as the current name`,
    });
  }

  const start = options.start ?? startSession;
  return withSessionRegistryLock(
    m,
    async () => {
      options.signal?.throwIfAborted();
      await recoverPromotionsUnlocked(m);
      const current = loadSessions(m);
      const existing = findSession(current, oldName);
      if (existing === undefined) {
        throw refusals.errors.NOT_FOUND({
          message: `Session '${oldName}' is not registered`,
        });
      }
      if (
        options.expectedThreadId !== undefined &&
        existing.uuid !== options.expectedThreadId
      ) {
        throw refusals.errors.IDENTITY_MISMATCH({
          message: `Session '${oldName}' thread identity does not match`,
        });
      }
      if (findSession(current, newName) !== undefined) {
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Session '${newName}' already exists`,
        });
      }
      if (loadPendingRows(m).some((row) => row.session.name === newName)) {
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Session '${newName}' already has a pending create transaction`,
        });
      }

      const wasRunning = await isSessionHostRunning(m, oldName, options.signal);
      if (wasRunning) {
        assertIdleForRename(m, existing);
        await stopSessionHost(m, oldName);
      }

      const renamed: Session = { ...existing, name: newName };
      clearDeadTargetRuntimeDir(m, existing, renamed);
      clearChatCredential(m, newName);
      await writeSessionsUnlocked(
        m,
        current.map((row) => (row.name === oldName ? renamed : row)),
      );

      migrateManagedRuntimeDir(m, existing, renamed);
      await migrateChatCursors(m, existing, renamed);
      cleanupOldNameState(m, oldName);

      let restarted = false;
      if (wasRunning && !renamed.archived && !sleepUnsettled(m, renamed)) {
        await start(m, renamed.name, renamed.dir, options.signal);
        restarted = true;
      }

      log.info({ msg: 'session renamed', from: oldName, to: newName, restarted });
      return { previous: existing, renamed, restarted };
    },
    options.signal,
  );
}
