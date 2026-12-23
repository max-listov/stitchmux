import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { packageClient } from '../scripts/package-client.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { CONTROL_MAX_READERS } from '../src/control/schema/core.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { VERSION } from '../src/util/version.ts';
import { makeMachine } from './helpers.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');

/**
 * The root `stitchkit` entry carries a computed dynamic `import()` of its optional realtime peer,
 * which React Native's Hermes compiler rejects. The package root (`dist/src/client.js` and its
 * chunks) must therefore reach StitchKit only through its Hermes-safe subpaths.
 */
function rootStitchkitImports(pkgDir: string): string[] {
  const chunks = join(pkgDir, 'dist', 'chunks');
  const files = [
    join(pkgDir, 'dist', 'src', 'client.js'),
    ...readdirSync(chunks)
      .filter((name) => name.endsWith('.js'))
      .map((name) => join(chunks, name)),
  ];
  const found: string[] = [];
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*["']stitchkit["']/g,
    )) {
      found.push(`${file.slice(pkgDir.length + 1)}: ${match[0]}`);
    }
  }
  return found;
}

test('packed @stitchmux/client discovers IPC without provider binaries and streams offline with no process spawn', async () => {
  const root = mkdtempSync('/tmp/stitchmux-control-asset-');
  const m = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
  const p = new ControlPublisher(m);
  const owned = createControlServer(m, p);
  try {
    const config = join(root, 'machine.json');
    writeFileSync(config, JSON.stringify({ stateDir: root, rcPrefix: m.rcPrefix }));
    const packed = await packageClient(root);
    expect(packed.browser).toEqual({
      entries: ['.', './product'],
      target: 'browser',
      execution: 'node:vm',
    });
    const hash = new Bun.CryptoHasher('sha256')
      .update(readFileSync(packed.artifact))
      .digest('hex');
    expect(readFileSync(join(root, 'client.sha256'), 'utf8')).toBe(
      `${hash}  stitchmux-client-${VERSION}.tgz\n`,
    );

    const consumer = join(root, 'consumer');
    const pkgDir = join(consumer, 'node_modules', '@stitchmux', 'client');
    mkdirSync(pkgDir, { recursive: true });
    const untar = Bun.spawnSync(
      ['tar', '-xzf', packed.artifact, '-C', pkgDir, '--strip-components=1'],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(untar.exitCode).toBe(0);
    expect(rootStitchkitImports(pkgDir)).toEqual([]);
    symlinkSync(
      join(REPO_ROOT, 'node_modules', 'zod'),
      join(consumer, 'node_modules', 'zod'),
    );
    symlinkSync(
      join(REPO_ROOT, 'node_modules', 'stitchkit'),
      join(consumer, 'node_modules', 'stitchkit'),
    );

    const source = `
      import { spyOn } from "bun:test";
      spyOn(Bun,"spawn").mockImplementation(()=>{throw Error("spawn forbidden")});
      spyOn(Bun,"spawnSync").mockImplementation(()=>{throw Error("spawnSync forbidden")});
      spyOn(Bun,"serve").mockImplementation(()=>{throw Error("server forbidden")});
      const rootApi = await import("@stitchmux/client");
      const socketApi = await import("@stitchmux/client/socket");
      if(rootApi.CONTROL_CLIENT_VERSION !== ${JSON.stringify(VERSION)}) throw Error("version");
      const sleeping = rootApi.classifyControlFailure('{"error":"SESSION_SLEEPING","retryable":false}');
      if (sleeping.retryable !== false || sleeping.code !== "SESSION_SLEEPING" || sleeping.channel !== "stream") throw Error("sleeping refusal");
      const prefixed = rootApi.classifyControlFailure('producer exited with code 1: {"error":"SESSION_SLEEPING","retryable":false}');
      if (prefixed.retryable !== false || prefixed.code !== "SESSION_SLEEPING" || prefixed.channel !== "stream") throw Error("prefixed sleeping refusal");
      const transient = rootApi.classifyControlFailure('wire failed: {"error":"STREAM_UNAVAILABLE","retryable":true}');
      if (transient.retryable !== true || transient.code !== "STREAM_UNAVAILABLE" || transient.channel !== "stream") throw Error("transient refusal");
      const client = socketApi.createControlClient();
      try {
        const reads = await Promise.all(Array.from({length:100},()=>client['session.list']()));
        if(!reads.every(r=>r.machine==="host-a"&&r.status==="unavailable")) throw Error("snapshot");
        const external = await Promise.all(Array.from({length:100},()=>client['external.list']()));
        if(!external.every(r=>rootApi.ExternalStatusSnapshotSchema.parse(r).reason==="observation-pending")) throw Error("external snapshot");
        for (const watch of [client.watch, client.watchExternal]) for (let round = 0; round <= ${CONTROL_MAX_READERS}; round++) {
          const abort = new AbortController();
          const stream = await watch.withOptions({signal:abort.signal});
          if (round % 3 !== 0 && (await stream.next()).value.machine!=="host-a") throw Error("baseline");
          if (round % 3 === 2) {
            const pending = stream.next().then(()=>"received",()=>"cancelled");
            abort.abort();
            if(await pending!=="cancelled") throw Error("pending read survived cancellation");
          }
          await stream.return();
        }
      } finally { await client.close(); }
      console.log("control package OK");
    `;
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', '--no-install', '--eval', source],
      {
        cwd: consumer,
        env: {
          ...process.env,
          STITCHMUX_CONFIG: config,
          BUN_INSTALL_CACHE_DIR: join(root, 'empty-cache'),
          BUN_CONFIG_REGISTRY: 'http://127.0.0.1:1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ out, err, code }).toEqual({ out: 'control package OK\n', err: '', code: 0 });
    // Closed streams leave the publisher asynchronously; wait for that state with its own bound.
    for (let i = 0; i < 1_000 && p.subscribers; i++) await Bun.sleep(10);
    expect(p.subscribers).toBe(0);
    expect(owned.external.subscribers).toBe(0);
  } finally {
    p.close();
    owned.external.close();
    await owned.server.shutdown({ gracePeriodMs: 200 });
    await owned.observability.close();
    rmSync(root, { recursive: true, force: true });
  }
  // Packing the client is a whole build: about 1–2 minutes on a machine busy with other work (the
  // same stage took 1:53 at load average 50). The bound fails a hang, not a busy machine.
}, 180_000);

test('packageClient supports strict SemVer prerelease version override without mutating root package.json', async () => {
  const root = mkdtempSync('/tmp/stitchmux-dev-sdk-ver-');
  const devVersion = `${VERSION}-dev.s0123456789ab`;
  const rootManifestBefore = readFileSync(join(REPO_ROOT, 'package.json'), 'utf8');
  try {
    const packed = await packageClient(root, { version: devVersion });
    expect(packed.version).toBe(devVersion);
    expect(packed.artifact).toEndWith(`stitchmux-client-${devVersion}.tgz`);
    expect(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).toBe(
      rootManifestBefore,
    );

    const consumer = join(root, 'consumer');
    const pkgDir = join(consumer, 'node_modules', '@stitchmux', 'client');
    mkdirSync(pkgDir, { recursive: true });
    const untar = Bun.spawnSync(
      ['tar', '-xzf', packed.artifact, '-C', pkgDir, '--strip-components=1'],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(untar.exitCode).toBe(0);
    const pkgJson = z
      .looseObject({ version: z.string() })
      .parse(JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')));
    expect(pkgJson.version).toBe(devVersion);
    symlinkSync(
      join(REPO_ROOT, 'node_modules', 'zod'),
      join(consumer, 'node_modules', 'zod'),
    );
    symlinkSync(
      join(REPO_ROOT, 'node_modules', 'stitchkit'),
      join(consumer, 'node_modules', 'stitchkit'),
    );
    const check = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        '--no-install',
        '--eval',
        `const a = await import("@stitchmux/client");
         const b = await import("@stitchmux/client/monitoring");
         if (a.CONTROL_CLIENT_VERSION !== ${JSON.stringify(devVersion)}) throw Error("client version mismatch: " + a.CONTROL_CLIENT_VERSION);
         if (b.MONITORING_READER_VERSION !== ${JSON.stringify(devVersion)}) throw Error("monitoring version mismatch: " + b.MONITORING_READER_VERSION);
         console.log("ok");`,
      ],
      { cwd: consumer, stdout: 'pipe', stderr: 'pipe' },
    );
    expect({
      code: check.exitCode,
      out: check.stdout.toString().trim(),
      err: check.stderr.toString(),
    }).toEqual({ code: 0, out: 'ok', err: '' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);

test('package-client CLI rejects empty --version= and repeated --version flags', () => {
  const script = join(REPO_ROOT, 'scripts', 'package-client.ts');
  const empty = Bun.spawnSync(
    [process.execPath, script, '/tmp/unused-dir', '--version='],
    {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  expect(empty.exitCode).not.toBe(0);
  expect(empty.stderr.toString()).toContain('--version requires a SemVer value');

  const repeated = Bun.spawnSync(
    [
      process.execPath,
      script,
      '/tmp/unused-dir',
      '--version',
      '0.1.0-dev.s0123456789ab',
      '--version=0.1.0-dev.sabcdef012345',
    ],
    { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
  );
  expect(repeated.exitCode).not.toBe(0);
  expect(repeated.stderr.toString()).toContain('--version may only be specified once');
});
