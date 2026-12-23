import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';
import { z } from 'zod';
import {
  admitOpenCode,
  parseOpenCodeConfigModel,
} from '../src/agent/opencode/admission.ts';
import { applyOpenCodeInput } from '../src/agent/opencode/input.ts';
import { OpenCodeProjection } from '../src/agent/opencode/projection.ts';
import { readRuntimeInput, writeRuntimeInput } from '../src/runtime/input.ts';
import { readSelection } from '../src/runtime/selection.ts';
import { ManagedRuntimeStatusWriter, managedRuntimeRoot } from '../src/runtime/status.ts';
import { record } from './helpers/present.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

function fixture() {
  const root = shortTempDir('stitchmux-native-admission-');
  const m = makeMachine({ stateDir: join(root, 'state') });
  const s = makeSession({
    name: 'native',
    dir: root,
    agent: 'opencode',
    runtime: 'native',
    registrationGeneration: crypto.randomUUID(),
    nativeSession: { runtime: 'opencode', id: 'ses_native', version: '1.18.20' },
  });
  new ManagedRuntimeStatusWriter(m, s);
  return { m, s };
}

test('lost native create response reconciles the reservation without a second POST', async () => {
  const { m, s } = fixture();
  const { nativeSession: _continuation, ...initial } = s;
  let posts = 0;
  const native = {
    id: 'ses_native',
    directory: s.dir,
    version: '1.18.20',
    model: { id: 'model-a', providerID: 'provider-a' },
    metadata: { stitchmuxRegistration: s.registrationGeneration },
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.method === 'POST') {
        posts++;
        return new Response('lost after commit', { status: 502 });
      }
      return Response.json(
        new URL(request.url).pathname === '/session' ? [native] : native,
      );
    },
  });
  const client = createOpencodeClient({ baseUrl: server.url.href, throwOnError: true });
  try {
    await expect(
      admitOpenCode(
        m,
        initial,
        { client, version: '1.18.20' },
        true,
        new AbortController().signal,
      ),
    ).rejects.toBeDefined();
    const resumed = await admitOpenCode(
      m,
      initial,
      { client, version: '1.18.20' },
      true,
      new AbortController().signal,
    );
    expect(posts).toBe(1);
    expect(resumed.uuid).toBe(initial.uuid);
    expect(resumed.nativeSession?.id).toBe(native.id);
  } finally {
    await server.stop(true);
  }
});

test('missing or corrupt admission evidence refuses instead of spawning a replacement conversation', async () => {
  const { m, s } = fixture();
  const { nativeSession: _continuation, ...initial } = s;
  let posts = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.method === 'POST') posts++;
      return Response.json([]);
    },
  });
  const client = createOpencodeClient({ baseUrl: server.url.href, throwOnError: true });
  const path = join(managedRuntimeRoot(m, s), 'admission.json');
  try {
    writeFileSync(
      path,
      JSON.stringify({ generation: s.registrationGeneration, nativeId: null }),
      {
        mode: 0o600,
      },
    );
    await expect(
      admitOpenCode(
        m,
        initial,
        { client, version: '1.18.20' },
        true,
        new AbortController().signal,
      ),
    ).rejects.toThrow('unambiguously');
    writeFileSync(path, '{invalid', { mode: 0o600 });
    await expect(
      admitOpenCode(
        m,
        initial,
        { client, version: '1.18.20' },
        true,
        new AbortController().signal,
      ),
    ).rejects.toThrow('invalid');
    expect(posts).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test('lost prompt ACK is proven by the exact native user record and never reposted', async () => {
  const { m, s } = fixture();
  const input = {
    messageId: crypto.randomUUID(),
    nativeId: 'msg_input',
    text: 'safe prompt',
    phase: 'queued',
    turnOptions: {
      revision: 0,
      options: {
        runtime: 'opencode',
        model: { provider: 'provider-a', model: 'model-a' },
      },
    },
  } satisfies Parameters<typeof writeRuntimeInput>[2];
  await writeRuntimeInput(m, s, input);
  const projection = new OpenCodeProjection(m, s, process.pid);
  projection.status({ type: 'idle' });
  let posts = 0;
  let reads = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.method === 'POST') {
        posts++;
        return new Response('lost after native admission', { status: 502 });
      }
      if (++reads === 1) return new Response('record not visible yet', { status: 404 });
      return Response.json({
        info: {
          id: input.nativeId,
          sessionID: 'ses_native',
          role: 'user',
          time: { created: Date.now() },
        },
      });
    },
  });
  const client = createOpencodeClient({ baseUrl: server.url.href, throwOnError: true });
  try {
    await expect(
      applyOpenCodeInput(m, s, client, projection, new AbortController().signal),
    ).rejects.toBeDefined();
    expect(readRuntimeInput(m, s)?.phase).toBe('dispatching');
    await applyOpenCodeInput(m, s, client, projection, new AbortController().signal);
    expect(readRuntimeInput(m, s)?.phase).toBe('uncertain');
    await applyOpenCodeInput(m, s, client, projection, new AbortController().signal);
    expect(readRuntimeInput(m, s)?.phase).toBe('accepted');
    await applyOpenCodeInput(m, s, client, projection, new AbortController().signal);
    expect(posts).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test('parseOpenCodeConfigModel splits provider from multi-slash model IDs and rejects malformed strings', () => {
  expect(parseOpenCodeConfigModel('openrouter/google/gemini-3-flash-preview')).toEqual({
    providerID: 'openrouter',
    id: 'google/gemini-3-flash-preview',
  });
  expect(parseOpenCodeConfigModel('anthropic/claude-sonnet-4-20250514')).toEqual({
    providerID: 'anthropic',
    id: 'claude-sonnet-4-20250514',
  });
  for (const invalid of [
    undefined,
    '',
    '  ',
    'no-slash',
    '/only-model',
    'only-provider/',
    ' / ',
  ]) {
    expect(parseOpenCodeConfigModel(invalid)).toBeNull();
  }
});

test('admitOpenCode without modelSelection resolves OpenCode config default model and pins it on create', async () => {
  const { m, s } = fixture();
  const { nativeSession: _continuation, ...initial } = s;
  let createBody: Record<string, unknown> | null = null;
  let storedModel: { id: string; providerID: string } | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/config') {
        return Response.json({ model: 'openrouter/google/gemini-3-flash-preview' });
      }
      if (request.method === 'POST' && path === '/session') {
        createBody = record(await request.json());
        storedModel = z
          .looseObject({ id: z.string(), providerID: z.string() })
          .optional()
          .parse(createBody.model);
        return Response.json({
          id: 'ses_configured',
          directory: initial.dir,
          version: '1.19.6',
          metadata: createBody.metadata,
          ...(storedModel === undefined ? {} : { model: storedModel }),
        });
      }
      if (request.method === 'GET' && path === '/session/ses_configured') {
        return Response.json({
          id: 'ses_configured',
          directory: initial.dir,
          version: '1.19.6',
          metadata: { stitchmuxRegistration: initial.registrationGeneration },
          ...(storedModel === undefined ? {} : { model: storedModel }),
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const client = createOpencodeClient({ baseUrl: server.url.href, throwOnError: true });
  try {
    const admitted = await admitOpenCode(
      m,
      initial,
      { client, version: '1.19.6' },
      true,
      new AbortController().signal,
    );
    expect(createBody).toMatchObject({
      model: { providerID: 'openrouter', id: 'google/gemini-3-flash-preview' },
    });
    expect(admitted.nativeSession).toEqual({
      runtime: 'opencode',
      id: 'ses_configured',
      version: '1.19.6',
    });
    expect(readSelection(m, admitted)?.options).toEqual({
      runtime: 'opencode',
      model: { provider: 'openrouter', model: 'google/gemini-3-flash-preview' },
    });
  } finally {
    await server.stop(true);
  }
});

test('admitOpenCode without modelSelection supports default_agent model and refuses cleanly when config has no model', async () => {
  // 1. default_agent.model fallback when top-level config.model is unset and session.get omits model.
  const first = fixture();
  const { nativeSession: _c1, ...initialAgent } = first.s;
  const agentServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/config') {
        return Response.json({
          default_agent: 'build',
          agent: { build: { model: 'provider-a/model-agent' } },
        });
      }
      if (request.method === 'POST' && path === '/session') {
        return Response.json({
          id: 'ses_agent_default',
          directory: initialAgent.dir,
          version: '1.19.6',
          metadata: { stitchmuxRegistration: initialAgent.registrationGeneration },
        });
      }
      if (request.method === 'GET' && path === '/session/ses_agent_default') {
        // Simulates a server that omits `model` on GET /session/:id even after create.
        return Response.json({
          id: 'ses_agent_default',
          directory: initialAgent.dir,
          version: '1.19.6',
          metadata: { stitchmuxRegistration: initialAgent.registrationGeneration },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  try {
    const client = createOpencodeClient({
      baseUrl: agentServer.url.href,
      throwOnError: true,
    });
    const admitted = await admitOpenCode(
      first.m,
      initialAgent,
      { client, version: '1.19.6' },
      true,
      new AbortController().signal,
    );
    expect(readSelection(first.m, admitted)?.options).toEqual({
      runtime: 'opencode',
      model: { provider: 'provider-a', model: 'model-agent' },
    });
  } finally {
    await agentServer.stop(true);
  }

  // 2. Negative control: no explicit modelSelection, no config model, and no native.model -> explicit refusal.
  const second = fixture();
  const { nativeSession: _c2, ...initialEmpty } = second.s;
  const emptyServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/config') return Response.json({});
      if (request.method === 'POST' && path === '/session') {
        return Response.json({
          id: 'ses_no_model',
          directory: initialEmpty.dir,
          version: '1.19.6',
          metadata: { stitchmuxRegistration: initialEmpty.registrationGeneration },
        });
      }
      if (request.method === 'GET' && path === '/session/ses_no_model') {
        return Response.json({
          id: 'ses_no_model',
          directory: initialEmpty.dir,
          version: '1.19.6',
          metadata: { stitchmuxRegistration: initialEmpty.registrationGeneration },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  try {
    const client = createOpencodeClient({
      baseUrl: emptyServer.url.href,
      throwOnError: true,
    });
    await expect(
      admitOpenCode(
        second.m,
        initialEmpty,
        { client, version: '1.19.6' },
        true,
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      'Native admission did not report its selected model and OpenCode config defines no default model',
    );
    expect(readSelection(second.m, second.s)).toBeNull();
  } finally {
    await emptyServer.stop(true);
  }
});
