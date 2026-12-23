import { afterEach } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AntigravityOwner } from '../../src/agent/antigravity/owner.ts';
import { managedPeer, servicePrincipal } from '../../src/chat/identity.ts';
import { resetWakeCoordinator } from '../../src/chat/wakeDelivery.ts';
import { readRuntimeInput } from '../../src/runtime/input.ts';
import { readManagedRuntimeStatus } from '../../src/runtime/status.ts';
import { type SleepRecord, SleepRecordSchema } from '../../src/session/sleep/schema.ts';
import { clearChatHold } from '../../src/session/status.ts';
import type { ChatMessage, MachineConfig, Session } from '../../src/types.ts';
import { makeChatMessage } from '../helpers.ts';

export const TERMINAL_ATTR = {
  applicationId: 'stitchmux-terminal',
  channelId: 'attach',
  actor: 'human',
} as const;

export function createBackendTestScope(): {
  mkRoot: (prefix: string) => string;
  trackHold: (name: string) => void;
} {
  const tempDirs: string[] = [];
  const holdsToClear: string[] = [];

  afterEach(() => {
    resetWakeCoordinator();
    for (const name of holdsToClear.splice(0)) clearChatHold(name);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  return {
    mkRoot(prefix: string): string {
      const dir = realpathSync(mkdtempSync(`/tmp/${prefix}`));
      tempDirs.push(dir);
      return dir;
    },
    trackHold(name: string): void {
      holdsToClear.push(name);
    },
  };
}

export function makeHeadlessHumanMsg(
  m: MachineConfig,
  s: Session,
  body: string,
  over: Partial<ChatMessage> = {},
): ChatMessage {
  const from = servicePrincipal(m.rcPrefix, 'local');
  return makeChatMessage({
    id: crypto.randomUUID(),
    from,
    to: managedPeer(m.rcPrefix, s),
    origin: {
      ingress: 'local-control',
      actor: 'human',
      assurance: 'application-attested',
      application: {
        applicationId: 'stitchmux-terminal',
        channelId: 'attach',
        actor: 'human',
        revision: 'builtin',
        digest: 'a'.repeat(64),
      },
    },
    communicationAuthorization: undefined,
    notification: 'conversation',
    body,
    ...over,
  });
}

export function fakeSleepRecord(
  m: MachineConfig,
  s: Session,
  phase: SleepRecord['phase'] = 'sleeping',
): SleepRecord {
  const gen = s.registrationGeneration ?? crypto.randomUUID();
  const updatedAt = new Date().toISOString();
  return SleepRecordSchema.parse({
    target: managedPeer(m.rcPrefix, s),
    registrationGeneration: gen,
    operationId: crypto.randomUUID(),
    phase,
    updatedAt,
    proof: {
      target: managedPeer(m.rcPrefix, s),
      registrationGeneration: gen,
      revision: 'a'.repeat(64),
      generation: null,
      eligible: true,
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      reason: null,
      observedAt: updatedAt,
      processes: [{ pid: 999_999, startTime: 'Thu Dec 04 10:00:00 2026' }],
    },
  });
}

export async function waitForNativeInputIdle(
  owner: AntigravityOwner,
  m: MachineConfig,
  session: Session,
  expectedMessageId: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await owner.tick();
    const input = readRuntimeInput(m, session);
    const status = readManagedRuntimeStatus(m, session);
    if (
      input?.messageId === expectedMessageId &&
      input.phase === 'accepted' &&
      (input.terminal !== undefined ||
        (status.snapshot?.state === 'idle' &&
          status.snapshot.turn?.status !== 'inProgress'))
    ) {
      return;
    }
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for ${expectedMessageId} to complete`);
}
