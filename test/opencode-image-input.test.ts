import { expect, test } from 'bun:test';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { z } from 'zod';
import { applyOpenCodeInput } from '../src/agent/opencode/input.ts';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import {
  attachmentFixture,
  imageBytes,
  pin,
  upload,
} from './attachments-fixture.test.ts';
import { makeSession } from './helpers.ts';

test('a sandboxed OpenCode is sent the image inline, never a path into the state directory', async () => {
  const base = await attachmentFixture();
  const session = makeSession({
    name: 'image-opencode',
    dir: base.root,
    agent: 'opencode',
    runtime: 'native',
    sandbox: 'workspace-strict',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: 'ses_native', version: '1.18.20' },
  });
  await writeSessionsUnlocked(base.machine, [session]);
  const f = { ...base, session, target: managedPeer(base.machine.rcPrefix, session) };
  const bytes = imageBytes();
  const reference = await upload(f, bytes);
  const messageId = crypto.randomUUID();
  await pin(f, messageId, [reference], async () => true);
  await writeRuntimeInput(f.machine, session, {
    messageId,
    nativeId: 'msg_input',
    text: 'describe it',
    phase: 'queued',
    images: [reference],
    turnOptions: {
      revision: 0,
      options: {
        runtime: 'opencode',
        model: { provider: 'provider-a', model: 'model-a' },
      },
    },
  });
  new ManagedRuntimeStatusWriter(f.machine, session);
  const projection = new OpenCodeProjection(f.machine, session, process.pid);
  projection.status({ type: 'idle' });
  const bodies: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      bodies.push(await request.text());
      return new Response(null, { status: 204 });
    },
  });
  try {
    const client = createOpencodeClient({ baseUrl: server.url.href, throwOnError: true });
    await applyOpenCodeInput(
      f.machine,
      session,
      client,
      projection,
      new AbortController().signal,
    );
    expect(readRuntimeInput(f.machine, session)?.phase).toBe('accepted');
    expect(bodies).toHaveLength(1);
    const body = z
      .looseObject({
        parts: z.array(z.looseObject({ type: z.string(), url: z.string().optional() })),
      })
      .parse(JSON.parse(bodies[0] ?? '{}'));
    const file = body.parts.find((part) => part.type === 'file');
    expect(file?.url).toBe(`data:image/png;base64,${bytes.toString('base64')}`);
    expect(bodies[0]).not.toContain(f.machine.stateDir);
    expect(bodies[0]).not.toContain('file:');
  } finally {
    await server.stop(true);
  }
});
