import type { MachineConfig, PendingSession, Session } from '../types.ts';
import { loadPendingRows, writePendingRows } from './pendingStore.ts';
import { promotedPending, recoverPromotionsUnlocked } from './promotion.ts';
import { clearStaleRegistrationState } from './registrationState.ts';
import { findSession, loadSessions, writeSessionsUnlocked } from './registry.ts';
import { withSessionRegistryLock } from './registryLock.ts';
import { PendingSessionSchema, SessionSchema } from './schema.ts';

export function loadPendingSessions(m: MachineConfig): PendingSession[] {
  return loadPendingRows(m).filter((item) => item.status !== 'promoted');
}

export async function reservePendingSession(
  m: MachineConfig,
  pending: PendingSession,
): Promise<void> {
  await withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const sessions = loadSessions(m);
    const current = loadPendingRows(m);
    if (
      findSession(sessions, pending.session.name) ||
      current.some((item) => item.session.name === pending.session.name)
    ) {
      throw new Error(`'${pending.session.name}' already exists`);
    }
    const candidateThreadIds = new Set<string>();
    if (pending.operation.kind === 'adopt') {
      candidateThreadIds.add(pending.operation.sourceThreadId.toLowerCase());
    }
    if (pending.session.nativeSession !== undefined) {
      candidateThreadIds.add(pending.session.nativeSession.id.toLowerCase());
    }
    for (const targetId of candidateThreadIds) {
      const existingSession = sessions.find(
        (item) =>
          item.uuid.toLowerCase() === targetId ||
          item.nativeSession?.id.toLowerCase() === targetId,
      );
      if (existingSession) {
        throw new Error(
          `provider thread id '${targetId}' is already managed as '${existingSession.name}'`,
        );
      }
      const existingPending = current.find(
        (item) =>
          item.status !== 'promoted' &&
          ((item.operation.kind === 'adopt' &&
            item.operation.sourceThreadId.toLowerCase() === targetId) ||
            item.session.nativeSession?.id.toLowerCase() === targetId),
      );
      if (existingPending) {
        throw new Error(
          `provider thread id '${targetId}' is already being adopted as '${existingPending.session.name}'`,
        );
      }
    }
    await writePendingRows(m, [...current, PendingSessionSchema.parse(pending)]);
  });
}

export async function markPendingBlocked(
  m: MachineConfig,
  generation: string,
  error: string,
): Promise<void> {
  await withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadPendingRows(m);
    const target = current.find((item) => item.generation === generation);
    if (!target) return;
    await writePendingRows(
      m,
      current.map((item) =>
        item.generation === generation ? { ...item, status: 'blocked', error } : item,
      ),
    );
  });
}

export async function removePendingSession(
  m: MachineConfig,
  generation: string,
): Promise<void> {
  await withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const current = loadPendingRows(m);
    await writePendingRows(
      m,
      current.filter((item) => item.generation !== generation),
    );
  });
}

/** CAS promotion: exact generation+name must still be pending and the real UUID must be unclaimed. */
export async function promotePendingSession(
  m: MachineConfig,
  generation: string,
  uuid: string,
  nativeSession?: Session['nativeSession'],
): Promise<Session> {
  return withSessionRegistryLock(m, async () => {
    await recoverPromotionsUnlocked(m);
    const pending = loadPendingRows(m);
    const target = pending.find(
      (item) => item.generation === generation && item.status === 'pending',
    );
    if (!target)
      throw new Error(
        'pending launch was removed, replaced, or blocked before promotion',
      );
    const sessions = loadSessions(m);
    if (findSession(sessions, target.session.name))
      throw new Error('session name was claimed before promotion');
    const normalizedUuid = uuid.toLowerCase();
    if (
      sessions.some(
        (item) =>
          item.uuid.toLowerCase() === normalizedUuid ||
          item.nativeSession?.id.toLowerCase() === normalizedUuid,
      )
    )
      throw new Error('provider thread id is already claimed');
    if (nativeSession) {
      const normalizedNativeId = nativeSession.id.toLowerCase();
      if (
        sessions.some(
          (item) =>
            item.uuid.toLowerCase() === normalizedNativeId ||
            (item.nativeSession?.runtime === nativeSession.runtime &&
              item.nativeSession.id.toLowerCase() === normalizedNativeId),
        )
      )
        throw new Error('native conversation is already registered');
    }
    const fields = {
      ...target.session,
      ...(nativeSession === undefined ? {} : { nativeSession }),
    };
    const ready = SessionSchema.parse({
      ...fields,
      uuid,
      registrationGeneration: generation,
    });
    clearStaleRegistrationState(m, ready);
    // Journal first: every read treats `promoted` as ready, and the next locked mutation completes
    // either interrupted write boundary idempotently.
    await writePendingRows(
      m,
      pending.map((item) =>
        item.generation === generation
          ? promotedPending({ ...item, session: fields }, uuid)
          : item,
      ),
    );
    await writeSessionsUnlocked(m, [...sessions, ready]);
    await writePendingRows(
      m,
      pending.filter((item) => item.generation !== generation),
    );
    return ready;
  });
}
