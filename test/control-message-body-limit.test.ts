import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { ExecutorDelta } from 'stitchkit/agent-executor';
import type { AcpDriver } from 'stitchkit/agent-executor/acp';
import { createStubAcpSession } from 'stitchkit/agent-executor/testing';
import { createUnixClientTransport } from 'stitchkit/server';
import { z } from 'zod';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { loadAckedIds } from '../src/chat/ackLog.ts';
import { coalesce } from '../src/chat/coalesce.ts';
import { loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { loadLedger } from '../src/chat/ledger.ts';
import { deliverNativeRuntimePending } from '../src/chat/nativeRuntime.ts';
import {
  CONTROL_MESSAGE_BODY_MAX,
  CONTROL_MESSAGE_MAX_JSON_BODY_BYTES,
  ControlMessageSchema,
  controlContract,
} from '../src/client.ts';
import { createControlClient } from '../src/client-socket.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { wireControlDescriptor } from '../src/control/wire/descriptor.ts';
import {
  clearRuntimeInput,
  readRuntimeInput,
  writeRuntimeInput,
} from '../src/runtime/input.ts';
import { seedNativeSelection } from '../src/runtime/selection.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { standIn } from './helpers/present.ts';
import { makeChatMessage, makePeer } from './helpers.ts';

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

describe('control message body limit (256 KiB)', () => {
  test('contract exports 256 KiB body limit and 1 MiB per-endpoint JSON cap on message.send only', () => {
    expect(CONTROL_MESSAGE_BODY_MAX).toBe(262_144);
    expect(CONTROL_MESSAGE_MAX_JSON_BODY_BYTES).toBe(1024 * 1024);
    expect(controlContract.endpoints['message.send'].maxJsonBodyBytes).toBe(1024 * 1024);

    const sendOp = wireControlDescriptor.operations.find(
      (op) => op.id === 'message.send',
    );
    const startOp = wireControlDescriptor.operations.find(
      (op) => op.id === 'session.start',
    );
    expect(sendOp?.limits.requestBytes).toBe(1024 * 1024);
    expect(startOp?.limits.requestBytes).toBeLessThanOrEqual(64 * 1024);

    // Exact boundary passes; one character over is rejected.
    const target = makePeer({
      machine: 'host-a',
      agent: 'antigravity',
      session: 'agent-a',
    });
    const atLimit = ControlMessageSchema.safeParse({
      target,
      communicationAuthorization: null,
      messageId: crypto.randomUUID(),
      body: 'a'.repeat(CONTROL_MESSAGE_BODY_MAX),
    });
    expect(atLimit.success).toBe(true);

    const overLimit = ControlMessageSchema.safeParse({
      target,
      communicationAuthorization: null,
      messageId: crypto.randomUUID(),
      body: 'a'.repeat(CONTROL_MESSAGE_BODY_MAX + 1),
    });
    expect(overLimit.success).toBe(false);
  });

  test('positive & negative live control socket controls: 64 KiB accented-Latin prompt delivers to Antigravity ACP; >256 KiB fails validation; other endpoints keep 64 KiB cap', async () => {
    const f = antigravityFixture();
    const m: MachineConfig = {
      ...f.m,
      chatEnabled: true,
      messageApplications: {
        app: {
          revision: '1',
          callers: [f.m.rcPrefix],
          channels: ['composer'],
          actors: ['human'],
          ownerNotifications: false,
        },
      },
    };
    const promptsReceived: string[] = [];
    const threadId = f.session.nativeSession?.id ?? crypto.randomUUID();
    const stubSession = createStubAcpSession({
      nativeThreadId: threadId,
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
        { id: 'mode', category: 'mode', currentValue: 'default', options: [] },
      ],
      startTurn: async ({ turnId, input }) => {
        const promptText = input
          .filter(
            (part): part is Extract<typeof part, { type: 'text' }> =>
              part.type === 'text',
          )
          .map((part) => part.text)
          .join('\n');
        promptsReceived.push(promptText);
        async function* quickTurn(): AsyncGenerator<ExecutorDelta> {
          yield {
            type: 'text',
            turnId,
            itemId: `msg-${promptsReceived.length}`,
            raw: { source: 'acp', type: 'agent_message_chunk' },
            text: `received:${promptText.length}`,
          };
          yield {
            type: 'turn-end',
            turnId,
            itemId: `${turnId}:end`,
            raw: { source: 'acp', type: 'turn-end' },
            outcome: 'completed',
          };
        }
        return {
          turnId,
          deltas: quickTurn(),
          interrupt: async () => undefined,
          respond: async () => undefined,
        };
      },
    });
    const driverFactory = () =>
      standIn<AcpDriver>({
        open: async () => stubSession,
      });
    const owner = new AntigravityOwner(
      m,
      f.session,
      async () => undefined,
      driverFactory,
    );
    const publisher = new ControlPublisher(m);
    const owned = createControlServer(m, publisher);
    const client = createControlClient({ socket: controlSocket(m) });
    const rawTransport = createUnixClientTransport({
      socketPath: controlSocket(m),
      maxRequestBytes: 2 * 1024 * 1024,
    });

    try {
      await owner.open();
      const session: Session = owner.identity;
      await appendSession(m, session);
      await seedNativeSelection(m, session, {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'gemini-4-neon' },
      });

      const target = managedPeer(m.rcPrefix, session);
      // 65,536 chars of two-byte (accented Latin) text + Markdown (~125 KiB UTF-8 JSON — exceeds both old 16 KiB body
      // limit and old 64 KiB server/client JSON body limit).
      const row = '| éééééé-éééé | éééééé éééééééé | `128k` |\n';
      const longBody = row
        .repeat(Math.ceil(65_536 / row.length))
        .slice(0, 65_536)
        .trim();
      expect(longBody.length).toBeGreaterThan(65_000);
      expect(Buffer.byteLength(longBody, 'utf8')).toBeGreaterThan(100_000);

      const messageId = crypto.randomUUID();
      const receipt = await client['message.send']({
        target,
        communicationAuthorization: null,
        messageId,
        registrationGeneration: session.registrationGeneration,
        origin: {
          actor: 'human',
          applicationId: 'app',
          channelId: 'composer',
        },
        body: longBody,
        defer: true,
      });
      expect(receipt.accepted).toBe(true);
      expect(receipt.messageId).toBe(messageId);

      // Pending read returns the complete body verbatim.
      const pending = await client['message.pending']({ target });
      expect(pending.items).toHaveLength(1);
      expect(pending.items[0]?.body).toBe(longBody);

      // Deliver into native runtime mailbox (`input.json`) and verify full prompt reaches ACP.
      const delivered = await deliverNativeRuntimePending(
        m,
        session,
        loadLedger(m),
        loadCursors(m),
        loadAckedIds(m),
        false,
      );
      expect(delivered).toBe(1);
      expect(readRuntimeInput(m, session)?.text.endsWith(longBody)).toBe(true);

      await owner.tick();
      await waitForCondition(() => promptsReceived.length === 1);
      expect(promptsReceived[0]?.endsWith(longBody)).toBe(true);

      const prefix = controlContract.meta.prefix ? `/${controlContract.meta.prefix}` : '';
      const messageUrl = `http://stitchmux.local${prefix}${controlContract.endpoints['message.send'].path}`;
      const keysUrl = `http://stitchmux.local${prefix}${controlContract.endpoints['session.keys'].path}`;

      // Negative control 1: body over CONTROL_MESSAGE_BODY_MAX is rejected with VALIDATION_ERROR.
      const overBodyRes = await rawTransport.fetch(messageUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target,
          communicationAuthorization: null,
          messageId: crypto.randomUUID(),
          registrationGeneration: session.registrationGeneration,
          body: 'x'.repeat(CONTROL_MESSAGE_BODY_MAX + 1),
        }),
      });
      expect(overBodyRes.status).toBe(400);
      const overBodyJson = z
        .looseObject({ error: z.looseObject({ code: z.string().optional() }).optional() })
        .parse(await overBodyRes.json());
      expect(overBodyJson.error?.code).toBe('VALIDATION_ERROR');

      // Negative control 2: message.send JSON body over 1 MiB is rejected before handler.
      const overJsonRes = await rawTransport.fetch(messageUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target,
          communicationAuthorization: null,
          messageId: crypto.randomUUID(),
          body: 'a'.repeat(CONTROL_MESSAGE_MAX_JSON_BODY_BYTES + 1024),
        }),
      });
      expect(overJsonRes.status).toBe(400);

      // Negative control 3: other control endpoints keep the 64 KiB server body limit.
      const otherEndpointRes = await rawTransport.fetch(keysUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          target,
          text: 'k'.repeat(70 * 1024),
        }),
      });
      expect(otherEndpointRes.status).toBe(400);
      const otherJson = z
        .looseObject({
          error: z.looseObject({ message: z.string().optional() }).optional(),
        })
        .parse(await otherEndpointRes.json());
      expect(otherJson.error?.message).toContain('65536');
    } finally {
      await rawTransport.close();
      await client.close();
      await owned.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
      await owner.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  test('runtime input write/read/clear supports 200 KiB two-byte (accented Latin) messages and coalesce delivers a single 100 KiB letter without deadlocking', async () => {
    const f = antigravityFixture();
    try {
      const text200k = 'é'.repeat(200_000); // 400 KiB UTF-8 serialized JSON
      const messageId = crypto.randomUUID();
      await writeRuntimeInput(f.m, f.session, {
        messageId,
        nativeId: messageId,
        phase: 'queued',
        text: text200k,
      });
      const readBack = readRuntimeInput(f.m, f.session);
      expect(readBack?.messageId).toBe(messageId);
      expect(readBack?.text.length).toBe(200_000);
      expect(clearRuntimeInput(f.m, f.session, messageId)).toBe(true);
      expect(readRuntimeInput(f.m, f.session)).toBeNull();

      const target = managedPeer(f.m.rcPrefix, f.session);
      const key = managedPeerKey(target);
      const longLetter = makeChatMessage({
        id: crypto.randomUUID(),
        to: target,
        body: 'm'.repeat(100_000),
        defer: true,
      });
      const shortLetter = makeChatMessage({
        id: crypto.randomUUID(),
        to: target,
        body: 'follow-up',
        defer: true,
      });
      const batch = coalesce([longLetter, shortLetter], key, new Set(), Date.now());
      expect(batch.map((item) => item.id)).toEqual([longLetter.id]);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
