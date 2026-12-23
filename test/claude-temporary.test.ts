import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  activeConversationId,
  attributeOpenFiles,
  temporaryFolders,
} from '../src/agent/claude/temporary.ts';

test('a Claude PID record identifies the current conversation only in the right session and lifetime', () => {
  const sessionId = crypto.randomUUID();
  const row = { pid: 23001, startTime: 'Thu Dec  3 06:35:11 2026 UTC' };
  const record = {
    pid: row.pid,
    procStart: 'Thu Dec  3 06:35:11 2026',
    tmux: 'agent-a:@2.%1',
    sessionId,
  };
  expect(activeConversationId(record, row, 'agent-a')).toBe(sessionId);
  expect(activeConversationId(record, { ...row, pid: 23002 }, 'agent-a')).toBeNull();
  expect(
    activeConversationId(
      record,
      { ...row, startTime: 'Thu Dec  3 06:35:12 2026 UTC' },
      'agent-a',
    ),
  ).toBeNull();
  expect(activeConversationId(record, row, 'agent')).toBeNull();
  expect(
    activeConversationId({ ...record, sessionId: 'unknown' }, row, 'agent-a'),
  ).toBeNull();
});

test('doctor sizes both layouts, ignores symlinks and preserves partial open-file evidence', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'smx-folders-')));
  try {
    const id = crypto.randomUUID();
    const tasks = join(root, '-work', id, 'tasks');
    const scratch = join(root, 's', '123456789012', 'scratchpad');
    mkdirSync(tasks, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(tasks, 'a.output'), crypto.getRandomValues(new Uint8Array(32768)));
    symlinkSync(tasks, join(root, '-alias'));
    symlinkSync(join(root, '-work', id), join(root, '-work', crypto.randomUUID()));
    symlinkSync(tasks, join(scratch, 'link'));
    const folders = await temporaryFolders(root);
    expect(folders).toHaveLength(2);
    const task = folders.find((row) => row.kind === 'tasks');
    const pad = folders.find((row) => row.kind === 'scratchpad');
    expect(task?.sizeKiB).toBeGreaterThan(0);
    expect(task?.id).toBe(id);
    expect(pad?.path).toBe(scratch);
    const names = new Map([
      [11, 'agent-a'],
      [22, 'agent-b'],
    ]);
    const files =
      'p11\0\nf7\0n' +
      tasks +
      '/a.output\0\np22\0\nf8\0n' +
      scratch +
      '-other/a\0\np33\0\nf9\0n' +
      scratch +
      '/a\0';
    attributeOpenFiles(folders, names, files, false);
    expect(task?.openBySessions).toEqual(['agent-a']);
    expect(pad?.openBySessions).toBeNull();
    attributeOpenFiles(folders, names, files, true);
    expect(pad?.openBySessions).toEqual([]);
    expect(await temporaryFolders(join(root, 'missing'))).toEqual([]);
    await expect(temporaryFolders(join(root, '-alias'))).rejects.toThrow(
      'unexpected Claude temporary root',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
