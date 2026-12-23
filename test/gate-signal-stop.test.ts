import { expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  observeProcessInstance,
  type ProcessInstanceObservation,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { shortTempDir } from './helpers.ts';

const ROOT = join(import.meta.dir, '..');
const WAIT_TIMEOUT_MS = 15_000;

interface TrackedProcess {
  label: string;
  pid: number;
  observation: ProcessInstanceObservation;
}

interface ShardMarker {
  bunTestPid: number;
  shardGuardPid: number;
  leafPid: number;
  testHome: string | null;
}

type PipedProcess = Bun.Subprocess<'ignore', 'pipe', 'pipe'>;

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function readParentPid(pid: number): number {
  const result = Bun.spawnSync(['ps', '-o', 'ppid=', '-p', String(pid)], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`ps failed for pid ${pid}: ${result.stderr.toString().trim()}`);
  }
  const ppid = Number(result.stdout.toString().trim());
  if (!Number.isInteger(ppid) || ppid <= 0) {
    throw new Error(`Invalid ppid for pid ${pid}: ${result.stdout.toString().trim()}`);
  }
  return ppid;
}

function readCommandArgs(pid: number): string {
  const result = Bun.spawnSync(['ps', '-o', 'args=', '-p', String(pid)], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return result.exitCode === 0 ? result.stdout.toString().trim() : '';
}

function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH';
  }
}

async function trackProcess(label: string, pid: number): Promise<TrackedProcess> {
  const observation = await observeProcessInstance(pid);
  expect(observation.state, `${label} (pid ${pid}) should be observed`).toBe('observed');
  return { label, pid, observation };
}

async function assertAllGone(
  tracked: readonly TrackedProcess[],
  context: string,
): Promise<void> {
  await waitUntil(async () => {
    const probes = await Promise.all(
      tracked.map(async ({ pid, observation }) => {
        if (observation.state !== 'observed') return false;
        const result = await probeProcessOwner(pid, observation.instance);
        if (result.liveness !== 'gone') return false;
        // On Linux, a SIGKILL'd child briefly passes through zombie (`Z`) state where
        // probeProcessOwner reports `pid-gone` while `kill(pid, 0)` returns 0 until reaped.
        return result.identity !== 'pid-gone' || isPidGone(pid);
      }),
    );
    return probes.every(Boolean);
  }, `${context}: all tracked processes exit`);

  for (const { label, pid, observation } of tracked) {
    if (observation.state !== 'observed')
      throw new Error(`Missing observation for ${label}`);
    const probe = await probeProcessOwner(pid, observation.instance);
    expect(probe.liveness, `${label} (pid ${pid}) should be gone`).toBe('gone');
    if (probe.identity === 'pid-gone') {
      expect(isPidGone(pid), `${label} (pid ${pid}) should fail kill(0) with ESRCH`).toBe(
        true,
      );
    }
  }
}

async function reapSurvivors(
  tracked: readonly TrackedProcess[],
  testHomes: readonly string[],
): Promise<void> {
  for (const { pid, observation } of tracked) {
    if (observation.state !== 'observed') continue;
    const probe = await probeProcessOwner(pid, observation.instance);
    if (probe.identity !== 'matched') continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH'))
        throw error;
    }
  }
  for (const home of testHomes) {
    if (home.startsWith('/tmp/ccmx-') || home.includes('ccmx-')) {
      rmSync(home, { recursive: true, force: true });
    }
  }
}

function writeHangingFixture(
  dir: string,
  name: string,
  markerPath: string,
  ignoreSigterm: boolean,
): string {
  const filePath = join(dir, name);
  const leafReadyPath = `${markerPath}.leaf-ready`;
  const leafCode = ignoreSigterm
    ? `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(leafReadyPath)}, 'armed');
setInterval(() => {}, 1000);`
    : `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(leafReadyPath)}, 'ready');
setInterval(() => {}, 1000);`;
  writeFileSync(
    filePath,
    `import { test } from 'bun:test';
import { existsSync, renameSync, writeFileSync } from 'node:fs';

test('hang until stopped', async () => {
  const leaf = Bun.spawn([process.execPath, '-e', ${JSON.stringify(leafCode)}], {
    env: process.env,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const readyPath = ${JSON.stringify(leafReadyPath)};
  while (!existsSync(readyPath)) await Bun.sleep(10);
  const payload = JSON.stringify({
    bunTestPid: process.pid,
    shardGuardPid: process.ppid,
    leafPid: leaf.pid,
    testHome: process.env.STITCHMUX_TEST_HOME ?? null,
  });
  const marker = ${JSON.stringify(markerPath)};
  writeFileSync(marker + '.partial', payload);
  renameSync(marker + '.partial', marker);
  await new Promise(() => {});
}, 30_000);
`,
  );
  return filePath;
}

function spawnGateRunner(fixtures: readonly [string, string]): PipedProcess {
  const script = `
import { runGate } from './scripts/gate.ts';
const code = await runGate({
  steps: [
    ['tests', [process.execPath, 'scripts/test-shards.ts', '--shares', '2', ...process.argv.slice(1)]],
  ],
  writeReceipt: false,
});
process.exitCode = code;
`;
  return Bun.spawn([process.execPath, '-e', script, ...fixtures], {
    cwd: ROOT,
    env: { ...process.env, STITCHMUX_CHECK_RUNNING: '1' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function waitForMarkers(
  markerA: string,
  markerB: string,
  parent: PipedProcess,
): Promise<[ShardMarker, ShardMarker]> {
  await waitUntil(
    () => (existsSync(markerA) && existsSync(markerB)) || parent.exitCode !== null,
    'both shard markers written',
  );
  if (!existsSync(markerA) || !existsSync(markerB)) {
    const [stdout, stderr] = await Promise.all([
      new Response(parent.stdout).text(),
      new Response(parent.stderr).text(),
    ]);
    throw new Error(
      `Parent exited early (${parent.exitCode}) before markers appeared.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return [
    z
      .looseObject({
        bunTestPid: z.number(),
        shardGuardPid: z.number(),
        leafPid: z.number(),
        testHome: z.string().nullable(),
      })
      .parse(JSON.parse(readFileSync(markerA, 'utf8'))),
    z
      .looseObject({
        bunTestPid: z.number(),
        shardGuardPid: z.number(),
        leafPid: z.number(),
        testHome: z.string().nullable(),
      })
      .parse(JSON.parse(readFileSync(markerB, 'utf8'))),
  ];
}

async function runStopScenario(options: {
  prefix: string;
  label: string;
  signal: 'SIGTERM' | 'SIGKILL';
  expectedExitCode?: number;
  spawnTarget: (fixtures: readonly [string, string]) => PipedProcess;
  collectExtraTracked: (
    target: PipedProcess,
    a: ShardMarker,
    b: ShardMarker,
  ) => Promise<TrackedProcess[]>;
}): Promise<void> {
  const dir = shortTempDir(options.prefix);
  const markerA = join(dir, 'shard-a.json');
  const markerB = join(dir, 'shard-b.json');
  const fixtures = [
    writeHangingFixture(dir, 'hang-a.test.ts', markerA, false),
    writeHangingFixture(dir, 'hang-b.test.ts', markerB, true),
  ] as const;

  const neighbor = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    env: process.env,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const target = options.spawnTarget(fixtures);
  const tracked: TrackedProcess[] = [];
  const testHomes: string[] = [];

  try {
    const neighborIdentity = await observeProcessInstance(neighbor.pid);
    expect(neighborIdentity.state).toBe('observed');

    const [a, b] = await waitForMarkers(markerA, markerB, target);
    if (a.testHome) testHomes.push(a.testHome);
    if (b.testHome) testHomes.push(b.testHome);

    tracked.push(
      ...(await options.collectExtraTracked(target, a, b)),
      await trackProcess('shard-guard-a', a.shardGuardPid),
      await trackProcess('bun-test-a', a.bunTestPid),
      await trackProcess('leaf-a', a.leafPid),
      await trackProcess('shard-guard-b', b.shardGuardPid),
      await trackProcess('bun-test-b', b.bunTestPid),
      await trackProcess('leaf-b', b.leafPid),
    );

    target.kill(options.signal);
    const exitCode = await target.exited;
    if (options.expectedExitCode !== undefined) {
      expect(exitCode).toBe(options.expectedExitCode);
    }

    await assertAllGone(tracked, options.label);

    if (neighborIdentity.state !== 'observed')
      throw new Error('Missing neighbor identity');
    expect(
      (await probeProcessOwner(neighbor.pid, neighborIdentity.instance)).identity,
    ).toBe('matched');
  } finally {
    target.kill('SIGKILL');
    neighbor.kill('SIGKILL');
    await Promise.all([target.exited, neighbor.exited]);
    await reapSurvivors(tracked, testHomes);
  }
}

test('SIGTERM to gate stops test-shards, all bun test shards, and SIGTERM-ignoring descendants', async () => {
  await runStopScenario({
    prefix: 'stitchmux-gate-sigterm-',
    label: 'SIGTERM to gate',
    signal: 'SIGTERM',
    expectedExitCode: 143,
    spawnTarget: spawnGateRunner,
    collectExtraTracked: async (gate, a, b) => {
      const testShardsPid = readParentPid(a.shardGuardPid);
      expect(readParentPid(b.shardGuardPid)).toBe(testShardsPid);
      expect(readCommandArgs(testShardsPid)).toContain('scripts/test-shards.ts');
      const gateGuardPid = readParentPid(testShardsPid);
      return [
        await trackProcess('gate', gate.pid),
        await trackProcess('gate-guard', gateGuardPid),
        await trackProcess('test-shards', testShardsPid),
      ];
    },
  });
}, 30_000);

test('SIGKILL to gate reaps test-shards and all bun test shards via owner-loss', async () => {
  await runStopScenario({
    prefix: 'stitchmux-gate-sigkill-',
    label: 'SIGKILL to gate',
    signal: 'SIGKILL',
    spawnTarget: spawnGateRunner,
    collectExtraTracked: async (_gate, a, b) => {
      const testShardsPid = readParentPid(a.shardGuardPid);
      expect(readParentPid(b.shardGuardPid)).toBe(testShardsPid);
      expect(readCommandArgs(testShardsPid)).toContain('scripts/test-shards.ts');
      const gateGuardPid = readParentPid(testShardsPid);
      return [
        await trackProcess('gate-guard', gateGuardPid),
        await trackProcess('test-shards', testShardsPid),
      ];
    },
  });
}, 30_000);

test('SIGKILL to plain wrapper parent of test-shards terminates test-shards and its bun test children', async () => {
  const wrapperScript = `
const child = Bun.spawn(
  [process.execPath, 'scripts/test-shards.ts', '--shares', '2', ...process.argv.slice(1)],
  { cwd: process.cwd(), env: process.env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
);
process.exit(await child.exited);
`;
  await runStopScenario({
    prefix: 'stitchmux-parent-sigkill-',
    label: 'SIGKILL to plain wrapper parent',
    signal: 'SIGKILL',
    spawnTarget: (fixtures) =>
      Bun.spawn([process.execPath, '-e', wrapperScript, ...fixtures], {
        cwd: ROOT,
        env: { ...process.env, STITCHMUX_CHECK_RUNNING: '1' },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    collectExtraTracked: async (wrapper, a, b) => {
      const testShardsPid = readParentPid(a.shardGuardPid);
      expect(readParentPid(b.shardGuardPid)).toBe(testShardsPid);
      expect(readParentPid(testShardsPid)).toBe(wrapper.pid);
      expect(readCommandArgs(testShardsPid)).toContain('scripts/test-shards.ts');
      return [await trackProcess('test-shards', testShardsPid)];
    },
  });
}, 30_000);

test('SIGKILL directly to test-shards reaps bun test shards via stitchkit owner-loss guard', async () => {
  await runStopScenario({
    prefix: 'stitchmux-shards-sigkill-',
    label: 'SIGKILL to test-shards',
    signal: 'SIGKILL',
    spawnTarget: (fixtures) =>
      Bun.spawn(
        [process.execPath, 'scripts/test-shards.ts', '--shares', '2', ...fixtures],
        {
          cwd: ROOT,
          env: { ...process.env, STITCHMUX_CHECK_RUNNING: '1' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      ),
    collectExtraTracked: async (shards, a, b) => {
      expect(readParentPid(a.shardGuardPid)).toBe(shards.pid);
      expect(readParentPid(b.shardGuardPid)).toBe(shards.pid);
      return [];
    },
  });
}, 30_000);

test('normal gate and test-shards runs preserve ambient env, reap stray descendants, and report failures', async () => {
  const dir = shortTempDir('stitchmux-gate-normal-');
  const strayPidFile = join(dir, 'stray.pid');
  const passFile = join(dir, 'pass.test.ts');
  const failFile = join(dir, 'fail.test.ts');

  writeFileSync(
    passFile,
    `import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';

test('inherits ambient env and cleans descendants', () => {
  expect(process.env.STITCHMUX_AMBIENT_PROBE).toBe('kept-from-caller');
  expect(process.env.PATH?.length ?? 0).toBeGreaterThan(0);
  const stray = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    env: process.env,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  writeFileSync(${JSON.stringify(strayPidFile)}, String(stray.pid));
});
`,
  );
  writeFileSync(
    failFile,
    `import { expect, test } from 'bun:test';
test('intentional failure', () => {
  expect(1).toBe(2);
});
`,
  );

  const passScript = `
import { runGate } from './scripts/gate.ts';
process.exitCode = await runGate({
  steps: [
    ['tests', [process.execPath, 'scripts/test-shards.ts', '--shares', '1', process.argv[1]!]],
  ],
  writeReceipt: false,
});
`;
  const passRun = Bun.spawn([process.execPath, '-e', passScript, passFile], {
    cwd: ROOT,
    env: {
      ...process.env,
      STITCHMUX_CHECK_RUNNING: '1',
      STITCHMUX_AMBIENT_PROBE: 'kept-from-caller',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [passCode, passOut, passErr] = await Promise.all([
    passRun.exited,
    new Response(passRun.stdout).text(),
    new Response(passRun.stderr).text(),
  ]);
  expect(passCode, `pass run failed:\n${passOut}\n${passErr}`).toBe(0);
  expect(passOut).toContain('== tests: ok');
  expect(passOut).toContain('1 pass');
  expect(passOut).toContain('0 fail');
  expect(passOut).toContain('gate: ok');

  const strayPid = Number(readFileSync(strayPidFile, 'utf8').trim());
  expect(Number.isInteger(strayPid) && strayPid > 0).toBe(true);
  await waitUntil(() => isPidGone(strayPid), 'stray descendant reaped after leader exit');

  const failRun = Bun.spawn(
    [process.execPath, 'scripts/test-shards.ts', '--shares', '1', failFile],
    {
      cwd: ROOT,
      env: { ...process.env, STITCHMUX_CHECK_RUNNING: '1' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [failCode, failOut] = await Promise.all([
    failRun.exited,
    new Response(failRun.stdout).text(),
  ]);
  expect(failCode).toBe(1);
  expect(failOut).toContain('FAILED');
  expect(failOut).toContain('1 fail');
});
