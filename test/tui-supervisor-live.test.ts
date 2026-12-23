import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMachineConfig } from '../src/config/machine.ts';
import { readLifecycleBlockForSession } from '../src/session/lifecycleBlocks.ts';
import { loadPendingSessions, reservePendingSession } from '../src/session/pending.ts';
import { appendSession, findSession, loadSessions } from '../src/session/registry.ts';
import { writeSleep } from '../src/session/sleep/store.ts';
import { startBootstrapSession, startSession } from '../src/session/start.ts';
import {
  ensureTuiWrapper,
  shellQuote,
  tuiWrapperArgv,
} from '../src/session/tuiWrapper.ts';
import { killTmuxSession } from '../src/tmux/tmux.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { run } from '../src/util/spawn.ts';
import { killTmuxServer } from './helpers.ts';

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await check();
  while (Date.now() < deadline) {
    if (predicate(last)) return last;
    await Bun.sleep(100);
    last = await check();
  }
  return last;
}

function isBunExecutable(cmd: string): boolean {
  const argv0 = cmd.trim().split(/\s+/)[0] ?? '';
  return argv0 === 'bun' || argv0.endsWith('/bun');
}

describe('POSIX TUI supervisor live integration', () => {
  test('live tmux pane runs zero resident Bun, auto-restarts without daemon preserving sibling windows, and exits cleanly on sleep', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-posix-tui-'));
    const stateDir = join(root, 'state');
    const configDir = join(root, 'config');
    const projectsDir = join(root, 'projects');
    const workDir = join(root, 'work');
    const sock = `smx-posix-${process.pid}-${Date.now()}`;
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const fakeClaude = join(root, 'fake-claude');
    const launchesFile = join(root, 'launches.log');
    writeFileSync(
      fakeClaude,
      `#!/bin/sh
echo "LAUNCH PID=$$ PPID=$PPID" >> ${shellQuote(launchesFile)}
trap 'exit 0' TERM INT
# Like a real TUI, the fake ends when its terminal closes (its tmux server killed): the invisible
# SGR reset fails on the closed pty. Otherwise it outlives the server and its supervisor holds a pty.
while :; do printf '\\033[0m' || exit 0; sleep 1; done
`,
    );
    chmodSync(fakeClaude, 0o755);

    const cfgPath = join(configDir, 'machine.json');
    const baseMachine = loadMachineConfig();
    writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          ...baseMachine,
          rcPrefix: 'posixtest',
          stateDir,
          projectsDir,
          tmuxSocket: sock,
          claudeBin: fakeClaude,
          trustPrompt: 'off',
        },
        null,
        2,
      )}\n`,
    );

    const savedCfg = process.env.STITCHMUX_CONFIG;
    const savedState = process.env.STITCHMUX_STATE_DIR;
    process.env.STITCHMUX_CONFIG = cfgPath;
    process.env.STITCHMUX_STATE_DIR = stateDir;

    try {
      const m: MachineConfig = loadMachineConfig();
      const uuid = '11111111-1111-4111-8111-111111111111';
      const regGen = '44444444-4444-4444-8444-444444444444';
      const session: Session = {
        name: 'posix-agent',
        agent: 'claude',
        uuid,
        registrationGeneration: regGen,
        dir: workDir,
        flags: [],
        resumeText: '',
        promptModules: [],
        archived: false,
        pinned: false,
      };
      await appendSession(m, session);
      expect(existsSync(ensureTuiWrapper(m))).toBe(true);
      expect(tuiWrapperArgv(m, 'posix-agent')[0]).toBe('/bin/sh');

      await startSession(m, 'posix-agent', workDir);

      const readLaunches = () =>
        existsSync(launchesFile)
          ? readFileSync(launchesFile, 'utf8')
              .split('\n')
              .filter((l) => l.startsWith('LAUNCH '))
          : [];
      const firstLines = await waitFor(readLaunches, (arr) => arr.length >= 1);
      const pidMatch = (firstLines[0] ?? '').match(/PID=(\d+) PPID=(\d+)/);
      expect(pidMatch).not.toBeNull();
      const firstAgentPid = Number(pidMatch?.[1]);
      const shPid = Number(pidMatch?.[2]);

      // Poll briefly so Linux's one-shot `_tui-oom` background helper exits and is proven non-resident.
      const snapshotRows = await waitFor(
        async () => {
          const psOut = await run(['ps', '-axww', '-o', 'pid=,ppid=,command=']);
          return psOut.stdout
            .split('\n')
            .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
            .filter((x): x is RegExpMatchArray => x !== null)
            .map((x) => ({ pid: Number(x[1]), ppid: Number(x[2]), cmd: x[3] ?? '' }));
        },
        (rows) => {
          const hasSh = rows.some(
            (r) => r.pid === shPid && r.cmd.includes('tui-supervisor.sh'),
          );
          const residentBun = rows.filter(
            (r) =>
              (r.pid === shPid || r.ppid === shPid) &&
              isBunExecutable(r.cmd) &&
              !r.cmd.includes('_tui-settle'),
          );
          return hasSh && residentBun.length === 0;
        },
        4_000,
      );
      expect(snapshotRows.find((r) => r.pid === shPid)?.cmd).toContain(
        'tui-supervisor.sh',
      );
      const bunChildren = snapshotRows.filter(
        (r) =>
          (r.pid === shPid || r.ppid === shPid) &&
          isBunExecutable(r.cmd) &&
          !r.cmd.includes('_tui-settle'),
      );
      expect(bunChildren).toHaveLength(0);

      // Sibling window survives autonomous restart when daemon is not running
      const tmuxBin = m.tmuxBin ?? 'tmux';
      const newWin = await run([
        tmuxBin,
        '-L',
        sock,
        'new-window',
        '-d',
        '-t',
        '=posix-agent:',
        'sleep 60',
      ]);
      expect(newWin.code).toBe(0);
      process.kill(firstAgentPid, 'SIGTERM');

      // A restart is two cold one-shot CLI runs around a deliberate backoff (no resident Bun by
      // design): about four seconds idle, more than twelve under a loaded gate.
      const lines = await waitFor(readLaunches, (arr) => arr.length >= 2, 40_000);
      const secondMatch = (lines[1] ?? '').match(/PID=(\d+) PPID=(\d+)/);
      const secondAgentPid = Number(secondMatch?.[1]);
      expect(secondAgentPid).not.toBe(firstAgentPid);
      expect(Number(secondMatch?.[2])).toBe(shPid);

      const wins = await run([tmuxBin, '-L', sock, 'list-windows', '-t', '=posix-agent']);
      expect(wins.stdout.trim().split('\n').length).toBe(2);

      // Active sleep record causes clean exit 0 without writing a LifecycleBlock
      const nowIso = new Date().toISOString();
      const target = {
        kind: 'managed' as const,
        source: 'stitchmux' as const,
        machine: m.rcPrefix,
        agent: 'claude' as const,
        session: 'posix-agent',
        threadId: uuid,
      };
      await writeSleep(m, session, {
        target,
        registrationGeneration: regGen,
        operationId: crypto.randomUUID(),
        phase: 'requested',
        updatedAt: nowIso,
        proof: {
          target,
          registrationGeneration: regGen,
          revision: 'a'.repeat(64),
          generation: null,
          observedAt: nowIso,
          eligible: true,
          reason: null,
          run: 'idle',
          queue: 0,
          approvals: 0,
          children: 0,
          background: 0,
          processes: [],
        },
      });
      process.kill(secondAgentPid, 'SIGTERM');
      const shGone = await waitFor(
        () => {
          try {
            process.kill(shPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        (gone) => gone === true,
        8_000,
      );
      expect(shGone).toBe(true);
      expect(readLifecycleBlockForSession(m, session)).toBeNull();
    } finally {
      if (savedCfg === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = savedCfg;
      if (savedState === undefined) delete process.env.STITCHMUX_STATE_DIR;
      else process.env.STITCHMUX_STATE_DIR = savedState;
      try {
        await killTmuxServer(baseMachine.tmuxBin ?? 'tmux', sock, root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('Codex interactive bootstrap promotes UUID via one-shot correlate helper and leaves zero resident Bun', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-posix-codex-'));
    const stateDir = join(root, 'state');
    const configDir = join(root, 'config');
    const codexHome = join(root, 'codex-home');
    const codexSessionsDir = join(codexHome, 'sessions');
    const workDir = join(root, 'work');
    const sock = `smx-cdx-${process.pid}-${Date.now()}`;
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(codexSessionsDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const rolloutUuid = '33333333-3333-4333-8333-333333333333';
    const fakeCodex = join(root, 'fake-codex');
    const codexPidFile = join(root, 'codex.pid');
    writeFileSync(
      fakeCodex,
      `#!/bin/sh
echo "$$ $PPID" > ${shellQuote(codexPidFile)}
mkdir -p ${shellQuote(join(codexSessionsDir, '2026', '11', '28'))}
OUT=${shellQuote(join(codexSessionsDir, '2026', '11', '28', `rollout-2026-11-28T00-00-00-${rolloutUuid}.jsonl`))}
printf '{"type":"session_meta","payload":{"id":"%s","originator":"%s","cwd":"%s","source":"cli"}}\n' ${shellQuote(rolloutUuid)} "$CODEX_INTERNAL_ORIGINATOR_OVERRIDE" ${shellQuote(workDir)} > "$OUT"
trap 'exit 0' TERM INT
# Like a real TUI, the fake ends when its terminal closes (its tmux server killed): the invisible
# SGR reset fails on the closed pty. Otherwise it outlives the server and its supervisor holds a pty.
while :; do printf '\\033[0m' || exit 0; sleep 1; done
`,
    );
    chmodSync(fakeCodex, 0o755);

    const cfgPath = join(configDir, 'machine.json');
    const baseMachine = loadMachineConfig();
    writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          ...baseMachine,
          rcPrefix: 'cdxtest',
          stateDir,
          codexBin: fakeCodex,
          codexHome,
          codexSessionsDir,
          tmuxSocket: sock,
          codexCorrelationTimeoutMs: 8000,
        },
        null,
        2,
      )}\n`,
    );

    const savedCfg = process.env.STITCHMUX_CONFIG;
    const savedState = process.env.STITCHMUX_STATE_DIR;
    process.env.STITCHMUX_CONFIG = cfgPath;
    process.env.STITCHMUX_STATE_DIR = stateDir;

    try {
      const m = loadMachineConfig();
      const generation = crypto.randomUUID();
      const pending = {
        generation,
        marker: `stitchmux_${crypto.randomUUID()}`,
        status: 'pending' as const,
        createdAt: new Date().toISOString(),
        operation: { kind: 'create' as const },
        session: {
          name: 'cdx-posix',
          agent: 'codex' as const,
          dir: workDir,
          flags: [],
          resumeText: '',
          promptModules: [],
          archived: false,
          pinned: false,
        },
      };
      await reservePendingSession(m, pending);
      await startBootstrapSession(m, pending);

      const promoted = await waitFor(
        () => findSession(loadSessions(m), 'cdx-posix'),
        (s) => s !== undefined && s.uuid === rolloutUuid,
        10_000,
      );
      expect(promoted?.uuid).toBe(rolloutUuid);
      expect(
        loadPendingSessions(m).find((p) => p.generation === generation),
      ).toBeUndefined();

      const [codexPidStr, shPidStr] = readFileSync(codexPidFile, 'utf8')
        .trim()
        .split(' ');
      const shPid = Number(shPidStr);
      expect(Number(codexPidStr)).toBeGreaterThan(1);
      // Poll briefly so the one-shot `_tui-bootstrap-correlate` helper exits and is proven non-resident
      // even on a loaded CI runner (mirrors the first test's bounded waitFor instead of a fixed sleep).
      const rows = await waitFor(
        async () => {
          const psOut = await run(['ps', '-axww', '-o', 'pid=,ppid=,command=']);
          return psOut.stdout
            .split('\n')
            .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
            .filter((x): x is RegExpMatchArray => x !== null)
            .map((x) => ({ pid: Number(x[1]), ppid: Number(x[2]), cmd: x[3] ?? '' }));
        },
        (snapshot) =>
          snapshot.filter(
            (r) => (r.pid === shPid || r.ppid === shPid) && isBunExecutable(r.cmd),
          ).length === 0,
        5_000,
      );
      const residentBun = rows.filter(
        (r) => (r.pid === shPid || r.ppid === shPid) && isBunExecutable(r.cmd),
      );
      expect(residentBun).toHaveLength(0);
      await killTmuxSession(m, 'cdx-posix');
    } finally {
      if (savedCfg === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = savedCfg;
      if (savedState === undefined) delete process.env.STITCHMUX_STATE_DIR;
      else process.env.STITCHMUX_STATE_DIR = savedState;
      try {
        await killTmuxServer(baseMachine.tmuxBin ?? 'tmux', sock, root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('_tui-after-exit escalates fastFails into --fork-session and _tui-prepare refuses missingConversation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-posix-guards-'));
    const stateDir = join(root, 'state');
    const configDir = join(root, 'config');
    const projectsDir = join(root, 'projects');
    const workDir = join(root, 'work');
    const otherBucket = join(projectsDir, '-elsewhere');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(otherBucket, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const cfgPath = join(configDir, 'machine.json');
    const baseMachine = loadMachineConfig();
    writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          ...baseMachine,
          rcPrefix: 'guardtest',
          stateDir,
          projectsDir,
          claudeBin: '/bin/sh',
          trustPrompt: 'off',
        },
        null,
        2,
      )}\n`,
    );

    const savedCfg = process.env.STITCHMUX_CONFIG;
    const savedState = process.env.STITCHMUX_STATE_DIR;
    process.env.STITCHMUX_CONFIG = cfgPath;
    process.env.STITCHMUX_STATE_DIR = stateDir;

    try {
      const m = loadMachineConfig();
      const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
      const uuid = '55555555-5555-4555-8555-555555555555';
      const session: Session = {
        name: 'guard-agent',
        agent: 'claude',
        uuid,
        dir: workDir,
        flags: [],
        resumeText: '',
        promptModules: [],
        archived: false,
        pinned: false,
      };
      await appendSession(m, session);

      const d1 = await run([
        process.execPath,
        '--no-env-file',
        cli,
        '_tui-after-exit',
        'guard-agent',
        '1',
        '1',
        '0',
        '2',
        '',
      ]);
      expect(d1.stdout.trim()).toBe('retry 4 1 0');
      const d2 = await run([
        process.execPath,
        '--no-env-file',
        cli,
        '_tui-after-exit',
        'guard-agent',
        '1',
        '1',
        '1',
        '4',
        '',
      ]);
      expect(d2.stdout.trim()).toBe('retry 8 2 0');
      const d3 = await run([
        process.execPath,
        '--no-env-file',
        cli,
        '_tui-after-exit',
        'guard-agent',
        '1',
        '1',
        '2',
        '8',
        '',
      ]);
      expect(d3.stdout.trim()).toBe('retry 16 0 1');

      const planDir = join(stateDir, 'tui-plans');
      mkdirSync(planDir, { recursive: true, mode: 0o700 });
      chmodSync(planDir, 0o700);
      const planPath = join(planDir, 'fork-check.sh');
      const prepOk = await run([
        process.execPath,
        '--no-env-file',
        cli,
        '_tui-prepare',
        'guard-agent',
        planPath,
        '1',
        '',
        '0',
        'claude',
      ]);
      expect(prepOk.code).toBe(0);
      expect(readFileSync(planPath, 'utf8')).toContain('--fork-session');

      writeFileSync(join(otherBucket, `${uuid}.jsonl`), '{"type":"assistant"}\n');
      const prepRefused = await run([
        process.execPath,
        '--no-env-file',
        cli,
        '_tui-prepare',
        'guard-agent',
        planPath,
        '0',
        '',
        '0',
        'claude',
      ]);
      expect(prepRefused.code).toBe(1);
      expect(readLifecycleBlockForSession(m, session)?.error).toContain(uuid);
    } finally {
      if (savedCfg === undefined) delete process.env.STITCHMUX_CONFIG;
      else process.env.STITCHMUX_CONFIG = savedCfg;
      if (savedState === undefined) delete process.env.STITCHMUX_STATE_DIR;
      else process.env.STITCHMUX_STATE_DIR = savedState;
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
