import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenCodeModels } from '../src/agent/opencode/catalog.ts';
import { preflightOpenCode } from '../src/agent/opencode/server.ts';
import {
  classifyOpenCodeVersion,
  OPENCODE_MIN_VERSION,
  OpenCodeVersionError,
  openCodeAvailability,
  openCodeProtocol,
  parseOpenCodeVersion,
  probeOpenCodeVersionAsync,
  probeOpenCodeVersionSync,
  resetOpenCodeVersionCache,
} from '../src/agent/opencode/version.ts';
import { loadCreateReceipts } from '../src/control/createReceipts.ts';
import { runHostDoctor } from '../src/control/host/doctor.ts';
import { setHostProviderBin } from '../src/control/host/profileConfig.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import type { MachineConfig } from '../src/types.ts';
import { instance, record } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${crypto.randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(path: string, script: string): string {
  writeFileSync(path, script, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

async function catchError(fn: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await fn();
  } catch (error) {
    return record(error);
  }
  throw new Error('Expected function to reject');
}

afterEach(() => {
  resetOpenCodeVersionCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('OpenCode version parsing and classification', () => {
  test('parses 1.x bare, v-prefixed, and 2.x opencode-prefixed version strings', () => {
    expect(parseOpenCodeVersion('1.19.6')).toEqual({
      version: '1.19.6',
      prerelease: null,
      major: 1,
      display: '1.19.6',
    });
    expect(parseOpenCodeVersion('v1.19.6')).toEqual({
      version: '1.19.6',
      prerelease: null,
      major: 1,
      display: '1.19.6',
    });
    expect(parseOpenCodeVersion('opencode v2.4.5')).toEqual({
      version: '2.4.5',
      prerelease: null,
      major: 2,
      display: '2.4.5',
    });
    expect(parseOpenCodeVersion('opencode 2.4.5')).toEqual({
      version: '2.4.5',
      prerelease: null,
      major: 2,
      display: '2.4.5',
    });
    expect(parseOpenCodeVersion('\n  OpenCode v1.18.20-rc.1+abc \nextra line')).toEqual({
      version: '1.18.20',
      prerelease: 'rc.1',
      major: 1,
      display: '1.18.20-rc.1',
    });
    expect(parseOpenCodeVersion('')).toBeNull();
    expect(parseOpenCodeVersion('opencode dev')).toBeNull();
    expect(parseOpenCodeVersion('opencode v2.4')).toBeNull();
  });

  test('classifies supported 1.18.20–2.x, too-old/prerelease, 3.x+, and unparseable outputs', () => {
    expect(classifyOpenCodeVersion('1.18.20')).toEqual({
      ok: true,
      version: '1.18.20',
      major: 1,
    });
    expect(classifyOpenCodeVersion('v1.19.6')).toEqual({
      ok: true,
      version: '1.19.6',
      major: 1,
    });
    expect(classifyOpenCodeVersion('1.19.6-beta.1')).toEqual({
      ok: true,
      version: '1.19.6-beta.1',
      major: 1,
    });

    // 2.x is served through the `/api` protocol adapter.
    expect(classifyOpenCodeVersion('opencode v2.4.5')).toEqual({
      ok: true,
      version: '2.4.5',
      major: 2,
    });
    expect(classifyOpenCodeVersion('2.0.0-alpha.1')).toEqual({
      ok: true,
      version: '2.0.0-alpha.1',
      major: 2,
    });
    expect(openCodeProtocol('1.19.6')).toBe('classic');
    expect(openCodeProtocol('opencode v2.4.5')).toBe('v2');

    const v3 = classifyOpenCodeVersion('opencode v3.0.0');
    expect(v3).toMatchObject({
      ok: false,
      reason: 'major-unsupported',
      version: '3.0.0',
      major: 3,
    });
    if (!v3.ok)
      expect(v3.message).toBe(
        `OpenCode 3.x is not supported, found 3.0.0 (managed OpenCode requires ${OPENCODE_MIN_VERSION}–2.x)`,
      );

    const old = classifyOpenCodeVersion('1.18.19');
    expect(old).toMatchObject({
      ok: false,
      reason: 'too-old',
      version: '1.18.19',
      major: 1,
    });
    if (!old.ok)
      expect(old.message).toContain(`requires version ${OPENCODE_MIN_VERSION} or newer`);

    const minPrerelease = classifyOpenCodeVersion('1.18.20-rc.1');
    expect(minPrerelease).toMatchObject({
      ok: false,
      reason: 'too-old',
      version: '1.18.20-rc.1',
      major: 1,
    });

    expect(classifyOpenCodeVersion('not-a-version')).toMatchObject({
      ok: false,
      reason: 'unparseable',
      version: null,
      major: null,
    });
  });
});

describe('OpenCode version probe cache and failure handling', () => {
  test('caches successful probes by file stamp, invalidates on binary change, and never caches failures', async () => {
    const dir = makeTempDir('stitchmux-oc-cache');
    const counterFile = join(dir, 'calls.txt');
    const failFlag = join(dir, 'fail');
    const bin = makeExecutable(
      join(dir, 'opencode'),
      `#!/bin/sh
echo x >> "${counterFile}"
if [ -f "${failFlag}" ]; then
  exit 1
fi
echo "v1.19.6"
`,
    );

    // 1. Transient failure is NOT cached.
    writeFileSync(failFlag, '1');
    expect(() => probeOpenCodeVersionSync(bin)).toThrow(OpenCodeVersionError);
    const failedAsync = await probeOpenCodeVersionAsync(bin);
    expect(failedAsync).toMatchObject({ ok: false, reason: 'exec-failed' });
    expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(2);

    // 2. Once healthy, sync probe populates cache and async probe hits cache without re-running.
    rmSync(failFlag);
    expect(probeOpenCodeVersionSync(bin)).toBe('1.19.6');
    const cachedAsync = await probeOpenCodeVersionAsync(bin);
    expect(cachedAsync).toMatchObject({ ok: true, version: '1.19.6' });
    expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(3);

    // 3. Rewriting the binary changes its file stamp and invalidates the cache.
    makeExecutable(
      bin,
      `#!/bin/sh
echo x >> "${counterFile}"
echo "opencode v3.0.0"
`,
    );
    let thrown: unknown;
    try {
      probeOpenCodeVersionSync(bin);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpenCodeVersionError);
    expect(instance(thrown, OpenCodeVersionError).reason).toBe('major-unsupported');
    expect(instance(thrown, OpenCodeVersionError).message).toContain(
      'OpenCode 3.x is not supported, found 3.0.0',
    );
    expect(instance(thrown, OpenCodeVersionError).message).not.toContain(dir);
    expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(4);
  });

  test('exec-failed and unparseable errors never leak host paths', () => {
    const dir = makeTempDir('stitchmux-oc-noleak');
    const missing = join(dir, 'missing-opencode');
    let missingErr: unknown;
    try {
      probeOpenCodeVersionSync(missing);
    } catch (error) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(OpenCodeVersionError);
    expect(instance(missingErr, OpenCodeVersionError).reason).toBe('exec-failed');
    expect(instance(missingErr, OpenCodeVersionError).message).not.toContain(dir);
  });
});

describe('OpenCode 3.x refusal across preflight, runtime.list, host.doctor, profile.setProviderBin, model.list, and session.create', () => {
  test('all control surfaces report exact unsupported reason for OpenCode 3.0.0', async () => {
    const dir = makeTempDir('stitchmux-oc-surfaces');
    const stateDir = join(dir, 'state');
    const workspace = join(dir, 'workspace');
    const binDir = join(dir, 'bin');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const configFile = join(dir, 'machine.json');
    writeFileSync(configFile, JSON.stringify({ rcPrefix: 'host-a', stateDir }, null, 2), {
      mode: 0o600,
    });

    const oc300 = makeExecutable(
      join(binDir, 'opencode-300'),
      '#!/bin/sh\necho "opencode v3.0.0"\n',
    );
    const oc11819 = makeExecutable(
      join(binDir, 'opencode-11819'),
      '#!/bin/sh\necho "1.18.19"\n',
    );
    const ocRc = makeExecutable(
      join(binDir, 'opencode-rc'),
      '#!/bin/sh\necho "1.18.20-rc.1"\n',
    );
    const oc1196 = makeExecutable(
      join(binDir, 'opencode-1196'),
      '#!/bin/sh\necho "v1.19.6"\n',
    );
    const ocGarbage = makeExecutable(
      join(binDir, 'opencode-bad'),
      '#!/bin/sh\necho "broken"\n',
    );

    const m300: MachineConfig = makeMachine({
      rcPrefix: 'host-a',
      stateDir,
      pluginMode: true,
      opencodeBin: oc300,
    });

    // 1. preflightOpenCode
    expect(() => preflightOpenCode(m300)).toThrow(
      'OpenCode 3.x is not supported, found 3.0.0',
    );

    // 2. openCodeAvailability (runtime.list)
    expect(await openCodeAvailability({ opencodeBin: oc300 })).toEqual({
      availability: 'unavailable',
      reason: 'runtime-version-unsupported',
    });
    expect(await openCodeAvailability({ opencodeBin: oc11819 })).toEqual({
      availability: 'unavailable',
      reason: 'runtime-version-unsupported',
    });
    expect(await openCodeAvailability({ opencodeBin: ocRc })).toEqual({
      availability: 'unavailable',
      reason: 'runtime-version-unsupported',
    });
    expect(await openCodeAvailability({ opencodeBin: ocGarbage })).toEqual({
      availability: 'unavailable',
      reason: 'runtime-version-probe-failed',
    });
    expect(await openCodeAvailability({ opencodeBin: oc1196 })).toEqual({
      availability: 'configured',
      reason: null,
    });

    // 3. host.doctor
    const doctor300 = await runHostDoctor(m300, { pathEnv: binDir, mode: 'plugin' });
    const ocStatus = doctor300.providers.find((p) => p.provider === 'opencode');
    expect(ocStatus).toMatchObject({
      version: '3.0.0',
      minVersion: OPENCODE_MIN_VERSION,
      supported: false,
      error: null,
    });
    const ocReason = doctor300.unconfiguredReasons.find((r) => r.provider === 'opencode');
    expect(ocReason).toMatchObject({
      code: 'version-unsupported',
    });
    expect(ocReason?.reason).toContain('OpenCode 3.x is not supported, found 3.0.0');

    const doctorRc = await runHostDoctor(
      makeMachine({ rcPrefix: 'host-a', stateDir, pluginMode: true, opencodeBin: ocRc }),
      { pathEnv: binDir, mode: 'plugin' },
    );
    expect(doctorRc.providers.find((p) => p.provider === 'opencode')).toMatchObject({
      version: '1.18.20-rc.1',
      supported: false,
    });

    // 4. profile.setProviderBin
    const prevConfig = process.env.STITCHMUX_CONFIG;
    process.env.STITCHMUX_CONFIG = configFile;
    try {
      const err300 = await catchError(() =>
        setHostProviderBin(m300, { provider: 'opencode', path: oc300 }),
      );
      expect(err300.code).toBe('PRECONDITION_FAILED');
      expect(String(err300.message)).toContain(
        'OpenCode 3.x is not supported, found 3.0.0',
      );

      const errRc = await catchError(() =>
        setHostProviderBin(m300, { provider: 'opencode', path: ocRc }),
      );
      expect(errRc.code).toBe('PRECONDITION_FAILED');
      expect(String(errRc.message)).toContain('1.18.20-rc.1');

      const errBad = await catchError(() =>
        setHostProviderBin(m300, { provider: 'opencode', path: ocGarbage }),
      );
      expect(errBad.code).toBe('INVALID_INPUT');

      const okRes = await setHostProviderBin(m300, {
        provider: 'opencode',
        path: oc1196,
      });
      expect(okRes.version).toBe('1.19.6');
    } finally {
      if (prevConfig === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = prevConfig;
    }

    // 5. readOpenCodeModels (model.list)
    const catalogErr = await catchError(() =>
      readOpenCodeModels(
        m300,
        { runtime: 'opencode', limit: 20 },
        undefined,
        AbortSignal.timeout(5_000),
      ),
    );
    expect(catalogErr.code).toBe('UNSUPPORTED');
    expect(String(catalogErr.message)).toContain(
      'OpenCode 3.x is not supported, found 3.0.0',
    );
    expect(String(catalogErr.message)).not.toContain(dir);

    // 6. session.create + model.list + runtime.list over real control server/client
    const publisher = new ControlPublisher(m300);
    const control = createControlServer(m300, publisher);
    const client = createControlClient({ socket: controlSocket(m300) });
    try {
      const requestId = crypto.randomUUID();
      const createErr = await catchError(() =>
        client['session.create']({
          requestId,
          name: 'oc-300-test',
          workspace,
          runtime: 'opencode',
        }),
      );
      expect(createErr.code).toBe('UNSUPPORTED');
      expect(String(createErr.message)).toContain(
        'OpenCode 3.x is not supported, found 3.0.0',
      );
      expect(String(createErr.message)).not.toContain(dir);
      // Receipt store must NOT be poisoned by preflight refusal.
      expect(loadCreateReceipts(m300)).toEqual([]);

      // model.list via socket also surfaces UNSUPPORTED
      const modelErr = await catchError(() =>
        client['model.list']({ runtime: 'opencode' }),
      );
      expect(modelErr.code).toBe('UNSUPPORTED');
      expect(String(modelErr.message)).toContain(
        'OpenCode 3.x is not supported, found 3.0.0',
      );

      // runtime.list via socket also surfaces runtime-version-unsupported
      const runtimes = await client['runtime.list']({});
      expect(runtimes.runtimes.find((r) => r.runtime === 'opencode')).toMatchObject({
        availability: 'unavailable',
        reason: 'runtime-version-unsupported',
      });
    } finally {
      await client.close();
      control.accounts.close();
      control.grantStreams.close();
      publisher.close();
      await control.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    }

    // 7. Catch-block fallback: OpenCodeVersionError thrown inside create maps to UNSUPPORTED even
    // on a fork create (precedence before row.forkSource -> FORK_PENDING), while transient probe
    // failures (`timeout`/`exec-failed`) map to retryable UNAVAILABLE.
    const catchErr = await catchError(() =>
      createControlSession(
        m300,
        {
          requestId: crypto.randomUUID(),
          name: 'oc-mid-race',
          workspace,
          runtime: 'opencode',
          flags: [],
        },
        AbortSignal.timeout(5_000),
        async () => {
          throw new OpenCodeVersionError(
            'major-unsupported',
            'OpenCode 3.x is not supported, found 3.0.0 (managed OpenCode requires 1.18.20–2.x)',
            '3.0.0',
          );
        },
        undefined,
        {
          source: {
            target: {
              kind: 'managed',
              source: 'stitchmux',
              machine: 'host-a',
              agent: 'opencode',
              session: 'parent',
              threadId: crypto.randomUUID(),
            },
            registration: crypto.randomUUID(),
            generation: crypto.randomUUID(),
            nativeId: 'ses_parent',
            turnId: null,
          },
          launch: { flags: [] },
        },
      ),
    );
    expect(catchErr.code).toBe('UNSUPPORTED');
    expect(String(catchErr.message)).toContain(
      'OpenCode 3.x is not supported, found 3.0.0',
    );

    // 8. Transient exec-failed / timeout probe errors map to retryable UNAVAILABLE, not UNSUPPORTED.
    const ocFailing = makeExecutable(
      join(binDir, 'opencode-fail'),
      '#!/bin/sh\nexit 1\n',
    );
    const mFailing: MachineConfig = makeMachine({
      rcPrefix: 'host-a',
      stateDir,
      pluginMode: true,
      opencodeBin: ocFailing,
    });
    const transientCreateErr = await catchError(() =>
      createControlSession(
        mFailing,
        {
          requestId: crypto.randomUUID(),
          name: 'oc-transient-fail',
          workspace,
          runtime: 'opencode',
          flags: [],
        },
        AbortSignal.timeout(5_000),
      ),
    );
    expect(transientCreateErr.code).toBe('UNAVAILABLE');
    const transientCatalogErr = await catchError(() =>
      readOpenCodeModels(
        mFailing,
        { runtime: 'opencode', limit: 20 },
        undefined,
        AbortSignal.timeout(5_000),
      ),
    );
    expect(transientCatalogErr.code).toBe('UNAVAILABLE');

    // 9. Aborted AbortSignal preserves AbortError instead of collapsing to exec-failed.
    const aborted = new AbortController();
    aborted.abort(new Error('caller cancelled'));
    await expect(
      probeOpenCodeVersionAsync(oc1196, 5_000, aborted.signal),
    ).rejects.toThrow('caller cancelled');
  });
});
