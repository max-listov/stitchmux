import { expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { commitCursors, loadCursors } from '../src/chat/cursors.ts';
import { managedPeer, managedPeerKey } from '../src/chat/identity.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { appendSession, findSession, loadSessions } from '../src/session/registry.ts';
import { renameRegisteredSession } from '../src/session/rename.ts';
import { readLifecycle, writeLifecycle } from '../src/session/status.ts';
import type { Session } from '../src/types.ts';
import { present } from './helpers/present.ts';
import { makeMachine, makeSession } from './helpers.ts';

const ROOT = join(import.meta.dir, '..');

test('renameRegisteredSession preserves metadata, migrates runtime root and chat cursors, and fails closed on conflicts/invalid names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-rename-'));
  try {
    const m = makeMachine({
      stateDir: join(dir, 'state'),
      rcPrefix: 'host-a',
      pluginMode: true,
    });
    const projectDir = join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    const envPath = join(projectDir, '.env.local');
    writeFileSync(envPath, 'FOO=bar\n');

    const sessionA: Session = makeSession({
      name: 'old-worker',
      dir: projectDir,
      uuid: crypto.randomUUID(),
      agent: 'claude',
      flags: ['--verbose'],
      envFile: envPath,
      promptModules: ['custom-mod'],
      pinned: true,
      chatEnabled: true,
      role: 'builder',
      registrationGeneration: crypto.randomUUID(),
    });
    const sessionB: Session = makeSession({
      name: 'other-worker',
      dir: projectDir,
      uuid: crypto.randomUUID(),
      agent: 'codex',
      flags: [],
      registrationGeneration: crypto.randomUUID(),
    });
    await appendSession(m, sessionA);
    await appendSession(m, sessionB);

    // Seed managed runtime state + chat cursor + lifecycle status under old-worker
    const oldRoot = managedRuntimeRoot(m, sessionA);
    mkdirSync(oldRoot, { recursive: true });
    writeFileSync(join(oldRoot, 'sleep.json'), JSON.stringify({ phase: 'sleeping' }));

    const oldKey = managedPeerKey(managedPeer(m.rcPrefix, sessionA));
    await commitCursors(m, (fresh) => ({
      ...fresh,
      read: { ...fresh.read, [oldKey]: 7 },
      delivered: { ...fresh.delivered, [oldKey]: 5 },
    }));
    await writeLifecycle('old-worker', { state: 'idle', ts: Date.now(), event: 'Stop' });

    // Negative controls: conflict, invalid name, same name, missing session
    await expect(
      renameRegisteredSession(m, 'old-worker', 'other-worker'),
    ).rejects.toThrow(/already exists/);
    await expect(renameRegisteredSession(m, 'old-worker', 'bad name/1')).rejects.toThrow(
      /Invalid session name/,
    );
    await expect(renameRegisteredSession(m, 'old-worker', 'old-worker')).rejects.toThrow(
      /same as the current name/,
    );
    await expect(
      renameRegisteredSession(m, 'missing-worker', 'new-worker'),
    ).rejects.toThrow(/not registered/);
    // Registry remains untouched after all refusals
    expect(findSession(loadSessions(m), 'old-worker')).toBeDefined();

    // Successful rename
    const result = await renameRegisteredSession(m, 'old-worker', 'new-worker');
    expect(result.previous.name).toBe('old-worker');
    expect(result.renamed).toMatchObject({
      name: 'new-worker',
      dir: projectDir,
      uuid: sessionA.uuid,
      agent: 'claude',
      flags: ['--verbose'],
      envFile: envPath,
      promptModules: ['custom-mod'],
      pinned: true,
      chatEnabled: true,
      role: 'builder',
      registrationGeneration: sessionA.registrationGeneration,
    });
    expect(result.restarted).toBe(false);

    // Registry only contains new-worker + other-worker
    const after = loadSessions(m);
    expect(findSession(after, 'old-worker')).toBeUndefined();
    expect(findSession(after, 'new-worker')?.uuid).toBe(sessionA.uuid);

    // Runtime dir migrated to new key and old dir removed
    const newRoot = managedRuntimeRoot(m, result.renamed);
    expect(existsSync(oldRoot)).toBe(false);
    expect(readFileSync(join(newRoot, 'sleep.json'), 'utf8')).toContain('sleeping');

    // Chat cursors migrated cleanly and old key deleted
    const newKey = managedPeerKey(managedPeer(m.rcPrefix, result.renamed));
    const cursors = loadCursors(m);
    expect(cursors.read[oldKey]).toBeUndefined();
    expect(cursors.delivered[oldKey]).toBeUndefined();
    expect(cursors.read[newKey]).toBe(7);
    expect(cursors.delivered[newKey]).toBe(5);

    // Old status file cleared
    expect(readLifecycle('old-worker')).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stitchmux rename CLI and control session.rename rename sessions end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-rename-cli-'));
  const m = makeMachine({
    stateDir: join(dir, 'state'),
    rcPrefix: 'host-a',
    pluginMode: true,
  });
  const projectDir = join(dir, 'repo');
  mkdirSync(projectDir, { recursive: true });
  const cfgPath = join(dir, 'machine.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      rcPrefix: m.rcPrefix,
      stateDir: m.stateDir,
    }),
  );

  const session: Session = makeSession({
    name: 'legacy-name',
    dir: projectDir,
    uuid: crypto.randomUUID(),
    agent: 'codex',
    flags: [],
    pinned: true,
    registrationGeneration: crypto.randomUUID(),
  });
  await appendSession(m, session);

  const publisher = new ControlPublisher(m);
  const server = createControlServer(m, publisher);
  const client = createControlClient({ socket: controlSocket(m) });
  try {
    // 1. CLI `stitchmux rename legacy-name modern-name --json`
    const cli = join(ROOT, 'src', 'cli.ts');
    const runCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, 'run', cli, ...args], {
        env: {
          ...process.env,
          STITCHMUX_CONFIG: cfgPath,
          STITCHMUX_STATE_DIR: m.stateDir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };

    const cliRes = await runCli(['rename', 'legacy-name', 'modern-name', '--json']);
    expect(cliRes.code).toBe(0);
    expect(JSON.parse(cliRes.stdout.trim())).toMatchObject({
      machine: m.rcPrefix,
      from: 'legacy-name',
      to: 'modern-name',
      rc: `${m.rcPrefix}-modern-name`,
      uuid: session.uuid,
    });

    // `stitchmux list --json` shows only modern-name
    const listRes = await runCli(['list', '--json']);
    expect(listRes.code).toBe(0);
    const parsedList = z
      .union([
        z.array(z.looseObject({ name: z.string(), rc: z.string(), pinned: z.boolean() })),
        z.looseObject({
          sessions: z.array(
            z.looseObject({ name: z.string(), rc: z.string(), pinned: z.boolean() }),
          ),
        }),
      ])
      .parse(JSON.parse(listRes.stdout));
    const listed = Array.isArray(parsedList) ? parsedList : parsedList.sessions;
    expect(listed.map((r) => r.name)).toEqual(['modern-name']);
    expect(listed[0]).toMatchObject({
      name: 'modern-name',
      rc: `${m.rcPrefix}-modern-name`,
      pinned: true,
    });

    // 2. Control API `session.rename` renames modern-name -> final-name
    const renamedSession = findSession(loadSessions(m), 'modern-name');
    expect(renamedSession).toBeDefined();
    const target = managedPeer(m.rcPrefix, present(renamedSession, 'renamedSession'));
    const receipt = await client['session.rename']({ target, newName: 'final-name' });
    expect(receipt).toMatchObject({
      previousTarget: target,
      target: { ...target, session: 'final-name' },
      restarted: false,
    });
    expect(findSession(loadSessions(m), 'modern-name')).toBeUndefined();
    expect(findSession(loadSessions(m), 'final-name')?.uuid).toBe(session.uuid);
  } finally {
    await client.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
