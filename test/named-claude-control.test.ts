import { expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  selectClaudeProfile,
  verifyClaudeProfile,
} from '../src/agent/claude/namedProfiles.ts';
import { createControlSession } from '../src/control/lifecycle.ts';
import type { CreateManagedInput } from '../src/session/create.ts';
import { writeSessionsUnlocked } from '../src/session/registry.ts';
import { makeMachine, makeSession, shortTempDir } from './helpers.ts';

test('a control retry keeps the admitted account after registry drift and rejects a different requested profile', async () => {
  const workspace = realpathSync(shortTempDir('stitchmux-profile-control-'));
  const dir = join(workspace, 'work');
  const other = join(workspace, 'other');
  for (const path of [dir, other]) mkdirSync(path);
  const machine = (claudeProfiles: Record<string, string>) =>
    makeMachine({ stateDir: join(workspace, 'state'), claudeProfiles });
  const m = machine({ work: dir });
  const pinned = selectClaudeProfile(m, 'claude', 'work');
  let called = 0;
  const create = async (_host: typeof m, input: CreateManagedInput) => {
    called++;
    const session = makeSession({ ...input, uuid: crypto.randomUUID() });
    await writeSessionsUnlocked(m, [session]);
    return session;
  };
  const input = {
    runtime: 'claude' as const,
    name: 'worker',
    workspace,
    profile: 'work',
    requestId: crypto.randomUUID(),
  };
  const call = (profile: string) =>
    createControlSession(m, { ...input, profile }, new AbortController().signal, create);
  const receipt = await call('work');
  expect(receipt.profile).toBe('work');
  expect(JSON.stringify(receipt)).not.toContain(dir);
  const alias = join(workspace, 'renamed-dir');
  symlinkSync(dir, alias, 'dir');
  expect(() => verifyClaudeProfile(machine({ renamed: alias }), pinned)).not.toThrow();
  expect(() => verifyClaudeProfile(machine({ work: other }), pinned)).toThrow(
    'No Claude profile',
  );
  delete m.claudeProfiles;
  expect(() => verifyClaudeProfile(m, pinned)).toThrow('No Claude profile');
  expect((await call('work')).target).toEqual(receipt.target);
  await expect(call('default')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(called).toBe(1);
});
