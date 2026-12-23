import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from 'stitchkit';
import { HostCatalogCache } from '../src/control/modelCatalogCache.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlModelsReadSchema } from '../src/control/schema/model.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { makeMachine } from './helpers.ts';

async function catchApiError(run: () => Promise<unknown>): Promise<ApiError> {
  try {
    await run();
    throw new Error('Expected ApiError refusal, but call succeeded');
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

function makeExecutable(path: string, script: string): string {
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

test('profile.setProviderBin updates runtime.list and session.create without restarting the control server', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-live-provider-bin-'));
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const binDir = join(root, 'bin');
  const configFile = join(root, 'machine.json');
  for (const d of [stateDir, workspace, binDir])
    mkdirSync(d, { recursive: true, mode: 0o700 });

  const fakeOpencode = makeExecutable(
    join(binDir, 'opencode'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.19.6"; exit 0; fi\nexit 0\n',
  );
  const m: MachineConfig = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    pluginMode: true,
  });
  delete m.opencodeBin;
  writeFileSync(configFile, JSON.stringify({ rcPrefix: 'host-a', stateDir }, null, 2), {
    mode: 0o600,
  });

  const prevConfigEnv = process.env.STITCHMUX_CONFIG;
  process.env.STITCHMUX_CONFIG = configFile;

  const observedCreateBins: Array<string | undefined> = [];
  let providerBinInvalidations = 0;
  const publisher = new ControlPublisher(m);
  const control = createControlServer(
    m,
    publisher,
    undefined,
    () => m,
    undefined,
    {
      createManagedSession: async (effectiveM, input) => {
        observedCreateBins.push(effectiveM.opencodeBin);
        if (effectiveM.opencodeBin === undefined) {
          throw new Error('OpenCode executable is not configured');
        }
        const created: Session = {
          name: input.name,
          dir: input.dir,
          uuid: crypto.randomUUID(),
          registrationGeneration: input.registrationGeneration ?? crypto.randomUUID(),
          flags: [],
          archived: false,
          resumeText: 'continue',
          agent: 'opencode',
          runtime: 'native',
          promptModules: [],
          chatEnabled: true,
          nativeSession: { runtime: 'opencode', id: 'ses_live_bin', version: '1.19.6' },
        };
        await appendSession(effectiveM, created);
        return created;
      },
    },
    {
      onProviderBinUpdated: () => {
        providerBinInvalidations += 1;
      },
    },
  );
  const socket = controlSocket(m);
  const owner = createControlClient({ socket });
  try {
    // 1. Before setProviderBin: runtime.list reports unavailable and session.create sees no binary.
    const before = await owner['runtime.list']({});
    expect(before.runtimes.find((r) => r.runtime === 'opencode')).toMatchObject({
      mode: 'native',
      availability: 'unavailable',
      reason: 'runtime-not-configured',
    });
    const beforeCreateErr = await catchApiError(() =>
      owner['session.create']({
        requestId: crypto.randomUUID(),
        name: 'oc-before-bin',
        workspace,
        runtime: 'opencode',
      }),
    );
    expect(beforeCreateErr.code).toBe('CREATE_FAILED');
    expect(observedCreateBins).toEqual([undefined]);

    // 2. Persist opencodeBin via profile.setProviderBin without restarting the server.
    const setRes = await owner['profile.setProviderBin']({
      provider: 'opencode',
      path: fakeOpencode,
    });
    expect(setRes.configKey).toBe('opencodeBin');
    expect(setRes.path).toBe(fakeOpencode);
    expect(setRes.version).toBe('1.19.6');
    expect(providerBinInvalidations).toBe(1);

    // 3. Immediately visible in runtime.list and session.create without daemon restart.
    const after = await owner['runtime.list']({});
    expect(after.runtimes.find((r) => r.runtime === 'opencode')).toMatchObject({
      mode: 'native',
      availability: 'configured',
      reason: null,
    });
    const created = await owner['session.create']({
      requestId: crypto.randomUUID(),
      name: 'oc-after-bin',
      workspace,
      runtime: 'opencode',
    });
    expect(created.target.session).toBe('oc-after-bin');
    expect(observedCreateBins).toEqual([undefined, fakeOpencode]);

    // 4. Clearing opencodeBin (path: null) immediately flips runtime.list back to unavailable.
    await owner['profile.setProviderBin']({ provider: 'opencode', path: null });
    expect(providerBinInvalidations).toBe(2);
    const cleared = await owner['runtime.list']({});
    expect(cleared.runtimes.find((r) => r.runtime === 'opencode')).toMatchObject({
      mode: 'native',
      availability: 'unavailable',
      reason: 'runtime-not-configured',
    });
  } finally {
    if (prevConfigEnv === undefined) delete process.env.STITCHMUX_CONFIG;
    else process.env.STITCHMUX_CONFIG = prevConfigEnv;
    await owner.close();
    control.accounts.close();
    control.grantStreams.close();
    publisher.close();
    await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostCatalogCache.invalidate drops cached entries and prevents stale in-flight writes', async () => {
  let version = 1;
  const firstReadGate = Promise.withResolvers<void>();
  const cache = new HostCatalogCache(async () => {
    const captured = version;
    if (captured === 1) {
      await firstReadGate.promise;
    }
    return {
      source: {
        kind: 'host',
        runtime: 'codex',
        machine: 'host-a',
        provider: 'openai',
        providerLabel: null,
        observedAt: null,
        freshness: null,
      },
      data: [
        {
          id: `model-v${captured}`,
          displayName: `Model v${captured}`,
          description: '',
          hidden: false,
          isDefault: true,
          inputModalities: ['text'],
          serviceTiers: [],
        },
      ],
      nextCursor: null,
    };
  });
  const input = ControlModelsReadSchema.parse({});
  try {
    // Start a slow v1 read, then invalidate and bump to v2 before v1 finishes.
    const inflightV1 = cache.refresh(input);
    version = 2;
    cache.invalidate();

    // v2 read starts fresh immediately without waiting on stale v1.
    const v2 = await cache.get(input);
    expect(v2.data[0]?.id).toBe('model-v2');

    // Completing v1 afterwards must not overwrite the v2 cache entry.
    firstReadGate.resolve();
    await inflightV1;
    const stillV2 = await cache.get(input);
    expect(stillV2.data[0]?.id).toBe('model-v2');

    // Invalidating again forces a fresh v3 read.
    version = 3;
    cache.invalidate();
    const v3 = await cache.get(input);
    expect(v3.data[0]?.id).toBe('model-v3');
  } finally {
    cache.close();
  }
});
