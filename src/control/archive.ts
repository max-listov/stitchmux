import type { z } from 'zod';
import type { ManagedPeerSchema } from '../chat/identitySchema.ts';
import { cleanupSessionBackgroundProcesses } from '../runtime/backgroundProcesses.ts';
import { stopSessionHost } from '../session/host.ts';
import {
  archiveSessionExact,
  clearUnownedChatCredential,
  findSession,
  loadSessions,
} from '../session/registry.ts';
import type { MachineConfig } from '../types.ts';
import { refusals } from './schema/refusals.ts';

export async function archiveControlSession(
  m: MachineConfig,
  target: z.infer<typeof ManagedPeerSchema>,
) {
  const existing = findSession(loadSessions(m), target.session);
  const result = await archiveSessionExact(m, target.session, target.threadId);
  if (result === 'missing')
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'Managed identity changed or disappeared',
    });
  const bgBefore =
    existing !== undefined
      ? await cleanupSessionBackgroundProcesses(m, existing).catch(() => ({
          killedPids: [],
          remainingPids: [],
        }))
      : { killedPids: [], remainingPids: [] };
  const { killed: stopped } = await stopSessionHost(m, target.session);
  await clearUnownedChatCredential(m, target.session);
  const bgAfter =
    existing !== undefined
      ? await cleanupSessionBackgroundProcesses(m, existing).catch(() => ({
          killedPids: [],
          remainingPids: [],
        }))
      : { killedPids: [], remainingPids: [] };
  const remainingBackgroundPids = [
    ...new Set([...bgBefore.remainingPids, ...bgAfter.remainingPids]),
  ].filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  return {
    target,
    archived: true as const,
    duplicate: result === 'duplicate',
    stopped,
    ...(remainingBackgroundPids.length === 0 ? {} : { remainingBackgroundPids }),
  };
}
