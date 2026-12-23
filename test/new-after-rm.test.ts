import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { histFile } from '../src/agent/claude/resume.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { createManagedSession } from '../src/session/create.ts';
import { healOnce } from '../src/session/heal.ts';
import { sessionIdentities } from '../src/session/identity.ts';
import { removeRegisteredSession } from '../src/session/lifecycle.ts';
import { loadSessions } from '../src/session/registry.ts';
import { killTmuxServer, makeMachine } from './helpers.ts';

const cleanups: (() => Promise<void>)[] = [];
// Stopping a real tmux server and waiting out its processes takes seconds on a loaded machine.
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60_000);

/** A fake Claude TUI that paints a prompt and ends when its terminal closes. */
function fakeClaude(bin: string): string {
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'claude');
  writeFileSync(
    path,
    `#!/usr/bin/env bun
process.on('SIGTERM', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
setInterval(() => process.stdout.write('\\x1b[0m'), 500);
process.stdout.write('\\n❯ \\n  ? for shortcuts\\n');
`,
  );
  chmodSync(path, 0o755);
  return path;
}

test('rm then new under the same name and dir keeps the new conversation and its own date', async () => {
  const tmuxBin = Bun.which('tmux');
  if (!tmuxBin) throw new Error('tmux is required');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-new-after-rm-')));
  const socket = `stitchmux-new-after-rm-${process.pid}-${Date.now()}`;
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => killTmuxServer(tmuxBin, socket, root));
  const dir = join(root, 'work');
  const projectsDir = join(root, 'projects');
  mkdirSync(dir, { recursive: true });
  const m = makeMachine({
    stateDir: join(root, 'state'),
    rcPrefix: 'host-a',
    tmuxBin,
    tmuxSocket: socket,
    claudeBin: fakeClaude(join(root, 'bin')),
    projectsDir,
  });
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, `${JSON.stringify(m)}\n`);
  const saved = [process.env.STITCHMUX_CONFIG, process.env.STITCHMUX_STATE_DIR] as const;
  process.env.STITCHMUX_CONFIG = configPath;
  process.env.STITCHMUX_STATE_DIR = m.stateDir;
  cleanups.push(async () => {
    for (const [key, value] of [
      ['STITCHMUX_CONFIG', saved[0]],
      ['STITCHMUX_STATE_DIR', saved[1]],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const input = {
    name: 'agent-a',
    dir,
    agent: 'claude' as const,
    flags: [],
    router: false,
  };

  // The first life of `agent-a`: a conversation under its title, and a sleep it was removed in.
  const first = await createManagedSession(m, input);
  expect(first.registeredAt).toBeDefined();
  const said = new Date(Date.parse(first.registeredAt ?? '') + 1).toISOString();
  const kept = histFile(dir, first.uuid, projectsDir);
  mkdirSync(join(kept, '..'), { recursive: true });
  writeFileSync(
    kept,
    [
      { type: 'custom-title', customTitle: 'host-a-agent-a', sessionId: first.uuid },
      {
        type: 'user',
        timestamp: said,
        sessionId: first.uuid,
        message: { content: 'old work' },
      },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(''),
  );
  const runtime = managedRuntimeRoot(m, first);
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, 'sleep.json'), '{}');
  writeFileSync(join(runtime, 'wake-operations.json'), '{}');
  await Bun.sleep(5);

  expect(await removeRegisteredSession(m, 'agent-a')).not.toBeNull();
  // The conversation stays on disk; the sleep of a registration that is gone does not.
  expect(existsSync(kept)).toBe(true);
  expect([
    existsSync(join(runtime, 'sleep.json')),
    existsSync(join(runtime, 'wake-operations.json')),
  ]).toEqual([false, false]);

  const second = await createManagedSession(m, input);
  expect(second.uuid).not.toBe(first.uuid);
  // The daemon's heal pass follows forks: the kept conversation is not one of this session's.
  await healOnce();
  expect(loadSessions(m).map((s) => [s.name, s.uuid])).toEqual([
    ['agent-a', second.uuid],
  ]);
  const [identity] = await sessionIdentities(m, loadSessions(m));
  expect(identity?.createdAt).toBe(second.registeredAt ?? null);
  expect(identity?.conversations.map((life) => life.id)).toEqual([second.uuid]);
}, 60_000);
