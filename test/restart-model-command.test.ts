import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdRestart } from '../src/commands/lifecycle.ts';
import { readSelection } from '../src/runtime/selection.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { shellQuote } from '../src/util/shellQuote.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { makeMachine } from './helpers.ts';

// The fake agent offers gemini-4-neon, claude-opus-5-5 and gpt-oss-120b-medium; this one is gone.
const RETIRED = { provider: 'antigravity', model: 'gemini-3.8-flash' } as const;

function retiredSession(f: ReturnType<typeof antigravityFixture>): Session {
  return {
    ...f.session,
    modelSelection: RETIRED,
    nativeSession: {
      runtime: 'antigravity',
      id: '11111111-1111-4111-8111-111111111111',
      version: '1.5.14',
    },
  };
}

let out: string[] = [];
let err: string[] = [];
const spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  out = [];
  err = [];
  spies.push(
    spyOn(console, 'log').mockImplementation((line: unknown) => out.push(String(line))),
  );
  spies.push(
    spyOn(console, 'error').mockImplementation((line: unknown) => err.push(String(line))),
  );
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** A restart that records what the restarted owner would open with, instead of restarting. */
function recordingRestart() {
  const opened: (string | undefined)[] = [];
  return {
    opened,
    restartSession: async (m: MachineConfig, s: Session) => {
      opened.push(readSelection(m, s)?.options.model.model);
    },
  };
}

test('restart --model writes the new model before the restart and names the change', async () => {
  const f = antigravityFixture();
  const session = retiredSession(f);
  try {
    await appendSession(f.m, session);
    const restart = recordingRestart();
    const code = await cmdRestart(
      session.name,
      { model: 'claude-opus-5-5' },
      { m: f.m, restartSession: restart.restartSession },
    );
    expect({ code, err }).toEqual({ code: 0, err: [] });
    expect(out).toEqual([
      `${session.name}: model antigravity/gemini-3.8-flash → antigravity/claude-opus-5-5, effort model default → model default`,
      `restarting ${session.name}`,
    ]);
    // The owner the restart starts opens with the new model: it was stored first.
    expect(restart.opened).toEqual(['claude-opus-5-5']);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a refused model change restarts nothing', async () => {
  const f = antigravityFixture();
  const session = retiredSession(f);
  try {
    await appendSession(f.m, session);
    const restart = recordingRestart();
    const code = await cmdRestart(
      session.name,
      { model: 'gemini-3.8-flash' },
      { m: f.m, restartSession: restart.restartSession },
    );
    expect(code).toBe(1);
    expect(err).toEqual([
      `cannot change ${session.name}: Model antigravity/gemini-3.8-flash is absent from this runtime's catalog`,
    ]);
    expect(restart.opened).toEqual([]);
    expect(readSelection(f.m, session)).toBeNull();
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('--model on a session without a native runtime is refused before anything restarts', async () => {
  const f = antigravityFixture();
  const tui: Session = {
    ...f.session,
    name: 'cc-tui',
    agent: 'claude',
    runtime: undefined,
  };
  try {
    await appendSession(f.m, tui);
    const restart = recordingRestart();
    const code = await cmdRestart(
      'cc-tui',
      { effort: 'high' },
      { m: f.m, restartSession: restart.restartSession },
    );
    expect(code).toBe(1);
    expect(err).toEqual([
      'cannot change cc-tui: --model and --effort change a managed native session only',
    ]);
    expect(restart.opened).toEqual([]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('restart --model/--effort on another machine forwards both flags with the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-restart-forward-'));
  try {
    const argv = join(root, 'argv');
    writeFileSync(
      join(root, 'ssh'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${shellQuote(argv)}\n`,
      {
        mode: 0o700,
      },
    );
    const module = join(import.meta.dir, '..', 'src', 'commands', 'lifecycle.ts');
    const m = makeMachine({ rcPrefix: 'host-a', fleet: { 'host-b': 'alias-b' } });
    const script = `import { cmdRestart } from ${JSON.stringify(module)};
      process.exit(await cmdRestart('host-b:api', { model: 'claude-opus-5-5', effort: 'high' },
        { m: ${JSON.stringify(m)} }));`;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
    expect(readFileSync(argv, 'utf8').trim().split('\n').at(-1)).toBe(
      "'stitchmux' 'restart' 'api' '--model' 'claude-opus-5-5' '--effort' 'high'",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restart --all refuses --model and --effort before restarting anything', async () => {
  for (const flag of [
    ['--model', 'claude-opus-5-5'],
    ['--effort', 'high'],
  ]) {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, '..', 'src', 'cli.ts'),
        'restart',
        '--all',
        ...flag,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const stderr = await new Response(proc.stderr).text();
    expect({ code: await proc.exited, stderr: stderr.trim() }).toEqual({
      code: 1,
      stderr: 'restart: --model and --effort change one session, not --all',
    });
  }
});
