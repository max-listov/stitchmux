import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client';
import { z } from 'zod';
import {
  buildRemoteNewArgs,
  MAX_REMOTE_NEW_TIMEOUT_SEC,
  remoteNewTimeoutMs,
} from '../src/commands/new.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { loadSessions } from '../src/session/registry.ts';
import { shellQuote } from '../src/util/shellQuote.ts';
import { shortTempDir } from './helpers.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setup(
  overrides: {
    rcPrefix?: string;
    fleet?: Record<string, string>;
    remoteTransport?: { kind: 'stitchwire'; agentSocket: string; peers: string[] };
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-new-'));
  tempRoots.push(root);
  const project = join(root, 'project');
  mkdirSync(project);
  const tmux = join(root, 'tmux');
  writeFileSync(tmux, '#!/bin/sh\nexit 0\n');
  chmodSync(tmux, 0o700);
  const machine = MachineConfigSchema.parse({
    claudeBin: tmux,
    codexBin: '/bin/codex',
    tmuxBin: tmux,
    projectsDir: join(root, 'claude'),
    codexSessionsDir: join(root, 'codex'),
    rcPrefix: overrides.rcPrefix ?? 'host-a',
    stateDir: join(root, 'state'),
    bootLabel: 'stitchmux-test.service',
    ...(overrides.fleet === undefined ? {} : { fleet: overrides.fleet }),
    ...(overrides.remoteTransport === undefined
      ? {}
      : { remoteTransport: overrides.remoteTransport }),
  });
  const config = join(root, 'machine.json');
  writeFileSync(config, JSON.stringify(machine));
  return { root, config, machine, project };
}

async function run(
  config: string,
  args: string[],
  opts: { binDir?: string; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  env.STITCHMUX_CONFIG = config;
  if (opts.binDir !== undefined) env.PATH = `${opts.binDir}:${env.PATH ?? ''}`;
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

test('new records an explicit provider on the real command path', async () => {
  const { config, machine, project } = setup();
  // An interactive Claude session is returned when it is ready for messages; this machine's Claude
  // is a stand-in that never draws its interface, so the command registers the session and reports
  // that it was not ready (2) — the registration is what this test is about.
  const res = await run(config, [
    'new',
    'agent-a',
    project,
    '--agent',
    'claude',
    '--timeout',
    '1',
  ]);
  expect(res.code).toBe(2);
  expect(loadSessions(machine)).toHaveLength(1);
  expect(loadSessions(machine)[0]?.agent).toBe('claude');
});

test('new says at once what a Claude nobody has used asks first', async () => {
  const { root, config, project } = setup();
  const screen = join(root, 'screen');
  writeFileSync(
    screen,
    [
      ' Choose the text style that looks best with your terminal',
      ' ❯ ✔ Auto (match terminal)',
      '     Dark mode',
      ' ↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'tmux'),
    `#!/bin/sh\ncase " $* " in *" capture-pane "*) cat '${screen}' ;; esac\n`,
  );
  const res = await run(config, ['new', 'agent-a', project, '--timeout', '12']);
  expect(res.stderr).toContain(
    'agent-a is created and waits for your answer: first setup of Claude. Open it with: stitchmux attach agent-a',
  );
  expect(res.stderr).not.toContain('timed out');
  expect(res.code).toBe(2);
});

test('new fails rather than guessing when --agent has no value', async () => {
  const { config, machine, project } = setup();
  const res = await run(config, ['new', 'agent-a', project, '--agent']);
  expect(res.code).toBe(1);
  expect(loadSessions(machine)).toEqual([]);
});

test('remoteNewTimeoutMs enforces floor, headroom, and wire ceiling', () => {
  expect(MAX_REMOTE_NEW_TIMEOUT_SEC).toBe(3_570);
  expect(remoteNewTimeoutMs()).toBe(90_000);
  expect(remoteNewTimeoutMs(1)).toBe(90_000);
  expect(remoteNewTimeoutMs(60)).toBe(90_000);
  expect(remoteNewTimeoutMs(120)).toBe(150_000);
  expect(remoteNewTimeoutMs(MAX_REMOTE_NEW_TIMEOUT_SEC)).toBe(3_600_000);
});

test('buildRemoteNewArgs uses single-token --flag=value encoding and preserves passthrough flags', () => {
  expect(
    buildRemoteNewArgs(
      '/remote/work dir',
      ['--model', 'demo-model', '--help', '--', '--extra'],
      {
        agent: 'codex',
        runtime: 'app-server',
        profile: '-h',
        envFile: '--weird',
        router: true,
        timeoutSec: 15,
      },
    ),
  ).toEqual([
    '/remote/work dir',
    '--agent=codex',
    '--runtime=app-server',
    '--profile=-h',
    '--env-file=--weird',
    '--router',
    '--timeout=15',
    '--',
    '--model',
    'demo-model',
    '--help',
    '--',
    '--extra',
  ]);
  expect(buildRemoteNewArgs('/remote/dir', [], { envFile: '' })).toEqual([
    '/remote/dir',
    '--env-file=',
  ]);
});

test('new forwards machine:name with all flags and passthrough args without checking dir locally', async () => {
  const { root, config, machine } = setup({
    rcPrefix: 'host-a',
    fleet: { 'host-b': 'alias-b' },
  });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const captured = join(root, 'ssh-argv');
  writeFileSync(
    join(binDir, 'ssh'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(captured)}\nprintf 'added: {"name":"worker"}\\n'\nexit 0\n`,
    { mode: 0o700 },
  );
  const remoteOnlyDir = "/definitely/missing/on/host-a/it's a dir";
  const res = await run(
    config,
    [
      'new',
      'host-b:worker',
      remoteOnlyDir,
      '--agent',
      'codex',
      '--runtime',
      'app-server',
      '--profile=-h',
      '--env-file=--weird',
      '--router',
      '--timeout',
      '15',
      '--',
      '--model',
      'demo-model',
      '--help',
      '--',
      '--extra',
    ],
    { binDir },
  );
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toContain('added: {"name":"worker"}');
  expect(loadSessions(machine)).toEqual([]);
  const lines = readFileSync(captured, 'utf8').trim().split('\n');
  expect(lines.at(-2)).toBe('alias-b');
  expect(lines.at(-1)).toBe(
    `'stitchmux' 'new' 'worker' '/definitely/missing/on/host-a/it'\\''s a dir' '--agent=codex' '--runtime=app-server' '--profile=-h' '--env-file=--weird' '--router' '--timeout=15' '--' '--model' 'demo-model' '--help' '--' '--extra'`,
  );
});

test('new executes end-to-end across two machines via transport: creates remotely and reports remote missing dir with machine and path', async () => {
  const hostA = setup({ rcPrefix: 'host-a', fleet: { 'host-b': 'alias-b' } });
  const hostB = setup({ rcPrefix: 'host-b' });
  const remoteProject = join(hostB.root, "remote space's project");
  mkdirSync(remoteProject);
  const remoteFile = join(hostB.root, 'not-a-dir.txt');
  writeFileSync(remoteFile, 'file');

  const binDir = join(hostA.root, 'bin');
  const remoteBinDir = join(hostB.root, 'remote-bin');
  mkdirSync(binDir);
  mkdirSync(remoteBinDir);
  writeFileSync(
    join(remoteBinDir, 'stitchmux'),
    `#!/bin/sh\nSTITCHMUX_CONFIG=${shellQuote(hostB.config)} exec ${shellQuote(process.execPath)} ${shellQuote(CLI)} "$@"\n`,
    { mode: 0o700 },
  );
  // Real shell execution of the shell-quoted remote command under host-b's PATH/config.
  writeFileSync(
    join(binDir, 'ssh'),
    `#!/bin/sh\nwhile [ "$#" -gt 1 ]; do shift; done\nPATH=${shellQuote(`${remoteBinDir}:${process.env.PATH ?? ''}`)} exec /bin/sh -c "$1"\n`,
    { mode: 0o700 },
  );

  // 1. Remote creation succeeds on host-b (exit 2 because stand-in claude does not draw UI),
  //    preserving passthrough `--help` after `--` and leaving host-a's registry empty.
  const created = await run(
    hostA.config,
    [
      'new',
      'host-b:worker',
      remoteProject,
      '--agent',
      'claude',
      '--timeout',
      '1',
      '--',
      '--help',
    ],
    { binDir },
  );
  expect(created.code, created.stderr).toBe(2);
  expect(created.stdout).toContain('"name":"worker"');
  expect(loadSessions(hostA.machine)).toEqual([]);
  const remoteSessions = loadSessions(hostB.machine);
  expect(remoteSessions).toHaveLength(1);
  expect(remoteSessions[0]?.name).toBe('worker');
  expect(remoteSessions[0]?.dir).toBe(remoteProject);
  expect(remoteSessions[0]?.flags).toEqual(['--help']);

  // 2. Negative control: nonexistent dir on host-b fails with host-b's machine label AND path.
  const missingPath = join(hostB.root, 'does-not-exist-on-host-b');
  const missing = await run(hostA.config, ['new', 'host-b:missing-worker', missingPath], {
    binDir,
  });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain(`dir not found on host-b: ${missingPath}`);
  expect(loadSessions(hostB.machine)).toHaveLength(1);

  // 3. Negative control: regular file on host-b fails as not-a-directory with host-b's label AND path.
  const notDir = await run(hostA.config, ['new', 'host-b:file-worker', remoteFile], {
    binDir,
  });
  expect(notDir.code).toBe(1);
  expect(notDir.stderr).toContain(`not a directory on host-b: ${remoteFile}`);
});

test('new resolves own machine prefix locally without invoking transport and supports relative dirs', async () => {
  const { root, config, machine, project } = setup({
    rcPrefix: 'host-a',
    fleet: { 'host-a': 'alias-a', 'host-b': 'alias-b' },
  });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const marker = join(root, 'ssh-called');
  writeFileSync(
    join(binDir, 'ssh'),
    `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit 99\n`,
    {
      mode: 0o700,
    },
  );

  const res = await run(
    config,
    ['new', 'host-a:local-worker', './project', '--agent', 'claude', '--timeout', '1'],
    { binDir, cwd: root },
  );
  expect(res.code).toBe(2);
  expect(existsSync(marker)).toBe(false);
  expect(res.stderr).toContain('local-worker is registered');
  expect(res.stderr).not.toContain('host-a:local-worker');
  const sessions = loadSessions(machine);
  expect(sessions).toHaveLength(1);
  expect(sessions[0]?.name).toBe('local-worker');
  expect(sessions[0]?.dir).toBe(realpathSync(project));
});

test('new refuses remote relative paths, excessive timeouts, invalid names, and bad addresses locally without invoking transport', async () => {
  const { root, config, project } = setup({
    rcPrefix: 'host-a',
    fleet: { 'host-b': 'alias-b' },
  });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const marker = join(root, 'ssh-called');
  writeFileSync(
    join(binDir, 'ssh'),
    `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit 99\n`,
    {
      mode: 0o700,
    },
  );

  const cases: Array<{ args: string[]; expectStderr: string }> = [
    { args: ['new', 'host-b:worker', 'relative/dir'], expectStderr: 'host-b' },
    { args: ['new', 'host-b:worker', '~/code'], expectStderr: 'is not an absolute path' },
    {
      args: [
        'new',
        'host-b:worker',
        '/abs/dir',
        '--timeout',
        String(MAX_REMOTE_NEW_TIMEOUT_SEC + 1),
      ],
      expectStderr: `max ${MAX_REMOTE_NEW_TIMEOUT_SEC}s`,
    },
    { args: ['new', 'host-a:-bad', project], expectStderr: 'invalid session name' },
    {
      args: ['new', 'host-b:bad|name', '/abs/dir'],
      expectStderr: 'invalid session name',
    },
    {
      args: ['new', 'host-b:bad name', '/abs/dir'],
      expectStderr: 'invalid session name',
    },
    {
      args: ['new', 'host-b:bad#name', '/abs/dir'],
      expectStderr: 'invalid session name',
    },
    { args: ['new', 'host-b:--help', '/abs/dir'], expectStderr: 'invalid session name' },
    { args: ['new', 'host-b:-h', '/abs/dir'], expectStderr: 'invalid session name' },
    {
      args: ['new', 'host-b:--router', '/abs/dir'],
      expectStderr: 'invalid session name',
    },
    { args: ['new', 'host-b:--', '/abs/dir'], expectStderr: 'invalid session name' },
    { args: ['new', 'nope:worker', '/abs/dir'], expectStderr: "unknown machine 'nope'" },
    { args: ['new', ':worker', '/abs/dir'], expectStderr: "bad address ':worker'" },
    { args: ['new', 'host-b:', '/abs/dir'], expectStderr: "bad address 'host-b:'" },
    { args: ['new', 'a:b:c', '/abs/dir'], expectStderr: "bad address 'a:b:c'" },
  ];

  for (const c of cases) {
    const res = await run(config, c.args, { binDir });
    expect(
      res.code,
      `${c.args.join(' ')} → stdout=${res.stdout} stderr=${res.stderr}`,
    ).toBe(1);
    expect(res.stderr, c.args.join(' ')).toContain(c.expectStderr);
    expect(existsSync(marker), `transport called for ${c.args.join(' ')}`).toBe(false);
  }
});

test('new --help and new -h before -- still print help and exit 0', async () => {
  const { config } = setup();
  for (const flag of ['--help', '-h']) {
    const res = await run(config, ['new', flag]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain('stitchmux new <name|machine:name> <dir>');
  }
});

test('new over StitchWire remoteTransport wires computed timeoutMs through to /wire/call up to the 3600s ceiling', async () => {
  const doorRoot = shortTempDir('new-door-');
  tempRoots.push(doorRoot);
  const socket = join(doorRoot, 'agent.sock');
  const received: Array<{ to: string; argv: string[]; timeoutMs: number }> = [];
  const door = Bun.serve({
    unix: socket,
    async fetch(req) {
      expect(new URL(req.url).pathname).toBe('/wire/call');
      const body = z
        .looseObject({ to: z.string(), argv: z.array(z.string()), timeoutMs: z.number() })
        .parse(await req.json());
      received.push(body);
      return Response.json({
        v: LOCAL_API_VERSION,
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        from: 'host-b',
        code: 0,
        stdout: 'added: {"name":"worker"}\n',
        stderr: '',
        failure: 'none',
        refusal: 'none',
        detail: '',
        truncated: false,
        retryAfterMs: null,
        transportCause: null,
      });
    },
  });
  try {
    const { config } = setup({
      rcPrefix: 'host-a',
      remoteTransport: { kind: 'stitchwire', agentSocket: socket, peers: ['host-b'] },
    });
    const cases: Array<{
      extraArgs: string[];
      expectedTimeoutMs: number;
      expectedArgv: string[];
    }> = [
      {
        extraArgs: [],
        expectedTimeoutMs: 90_000,
        expectedArgv: ['stitchmux', 'new', 'worker', '/abs/dir'],
      },
      {
        extraArgs: ['--timeout', '1'],
        expectedTimeoutMs: 90_000,
        expectedArgv: ['stitchmux', 'new', 'worker', '/abs/dir', '--timeout=1'],
      },
      {
        extraArgs: ['--timeout', '120'],
        expectedTimeoutMs: 150_000,
        expectedArgv: ['stitchmux', 'new', 'worker', '/abs/dir', '--timeout=120'],
      },
      {
        extraArgs: ['--timeout', String(MAX_REMOTE_NEW_TIMEOUT_SEC)],
        expectedTimeoutMs: 3_600_000,
        expectedArgv: [
          'stitchmux',
          'new',
          'worker',
          '/abs/dir',
          `--timeout=${MAX_REMOTE_NEW_TIMEOUT_SEC}`,
        ],
      },
    ];
    for (const c of cases) {
      const res = await run(config, ['new', 'host-b:worker', '/abs/dir', ...c.extraArgs]);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain('added: {"name":"worker"}');
    }
    expect(received).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i++) {
      expect(received[i]).toMatchObject({
        to: 'host-b',
        argv: cases[i]?.expectedArgv,
        timeoutMs: cases[i]?.expectedTimeoutMs,
      });
    }
  } finally {
    door.stop(true);
  }
});

test('new reports machine label and path for ENOENT, broken symlink, regular file, ENOTDIR, and EACCES', async () => {
  const { root, config } = setup({ rcPrefix: 'host-a' });
  const missing = join(root, 'missing');
  const brokenLink = join(root, 'broken-link');
  symlinkSync(missing, brokenLink);
  const regularFile = join(root, 'file.txt');
  writeFileSync(regularFile, 'hello');
  const throughFile = join(regularFile, 'child');

  const rMissing = await run(config, ['new', 'agent-a', missing]);
  expect(rMissing.code).toBe(1);
  expect(rMissing.stderr).toContain(`dir not found on host-a: ${missing}`);

  const rBroken = await run(config, ['new', 'agent-a', brokenLink]);
  expect(rBroken.code).toBe(1);
  expect(rBroken.stderr).toContain(`dir not found on host-a: ${brokenLink}`);

  const rFile = await run(config, ['new', 'agent-a', regularFile]);
  expect(rFile.code).toBe(1);
  expect(rFile.stderr).toContain(`not a directory on host-a: ${regularFile}`);

  const rNotDir = await run(config, ['new', 'agent-a', throughFile]);
  expect(rNotDir.code).toBe(1);
  expect(rNotDir.stderr).toContain(`not a directory on host-a: ${throughFile}`);

  if (process.getuid?.() !== 0) {
    const locked = join(root, 'locked');
    const inside = join(locked, 'sub');
    mkdirSync(inside, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const rDenied = await run(config, ['new', 'agent-a', inside]);
      expect(rDenied.code).toBe(1);
      expect(rDenied.stderr).toContain(`cannot access dir on host-a: ${inside}`);
    } finally {
      chmodSync(locked, 0o700);
    }
  }
});

test('remote new/rename/renew/env-file transport failures warn that execution is unknown (mutating verbs in WRITES)', async () => {
  const { root, config } = setup({
    rcPrefix: 'host-a',
    fleet: { 'host-b': 'alias-b' },
  });
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o700 });

  const cases: Array<{ label: string; args: string[] }> = [
    { label: 'new host-b:worker', args: ['new', 'host-b:worker', '/abs/dir'] },
    { label: 'rename host-b:worker', args: ['rename', 'host-b:worker', 'worker-2'] },
    { label: 'renew host-b:worker', args: ['renew', 'host-b:worker'] },
    { label: 'env-file host-b:worker', args: ['env-file', 'host-b:worker', '.env'] },
  ];
  for (const c of cases) {
    const res = await run(config, c.args, { binDir });
    expect(res.code, c.label).toBe(1);
    expect(res.stderr, c.label).toContain(`${c.label}: transport failed`);
    expect(res.stderr, c.label).toContain(
      'execution is unknown; do not blindly repeat the command',
    );
  }
});
