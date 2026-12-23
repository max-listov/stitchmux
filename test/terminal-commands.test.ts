import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { terminalClaudeCommands } from '../src/agent/claude/terminalCommands.ts';
import { makeMachine, makeSession } from './helpers.ts';

/** A program that answers as Claude Code does, and notes every time it is started. */
function fixture(answer: string) {
  const dir = mkdtempSync('/tmp/stitchmux-commands-');
  const claudeBin = join(dir, 'claude');
  writeFileSync(
    claudeBin,
    `#!/bin/sh\nread -r asked\nprintf '%s|%s\\n' "$PWD" "$asked" >> ${dir}/started\ncat <<'EOF'\n${answer}\nEOF\n`,
  );
  chmodSync(claudeBin, 0o700);
  const started = () => readFileSync(join(dir, 'started'), 'utf8').trim().split('\n');
  return { m: makeMachine({ stateDir: dir, claudeBin }), dir, started };
}
const answer = (commands: object[]) =>
  [
    '{"type":"system","subtype":"init"}',
    JSON.stringify({ type: 'control_response', response: { response: { commands } } }),
  ].join('\n');

test('a terminal session has the commands Claude Code names in its folder, asked once', async () => {
  const f = fixture(
    answer([
      { name: 'compact', description: 'Free up context', argumentHint: '<instructions>' },
      { name: 'clear', aliases: ['new'], builtin: true },
      { name: '__internal' },
    ]),
  );
  const session = makeSession({ name: 'worker', dir: f.dir });
  const commands = await terminalClaudeCommands(f.m, session);
  expect(commands).toEqual([
    {
      name: 'compact',
      description: 'Free up context',
      argumentHint: '<instructions>',
      aliases: [],
    },
    { name: 'clear', description: '', argumentHint: '', aliases: ['new'] },
  ]);
  expect(await terminalClaudeCommands(f.m, session)).toEqual(commands);
  expect(f.started()).toHaveLength(1);
  expect(f.started()[0]).toContain('"subtype":"initialize"');
  // Later its skills may have changed.
  await terminalClaudeCommands(f.m, session, Date.now() + 10 * 60_000);
  expect(f.started()).toHaveLength(2);
});

test('no answer is a refusal, and the next asking asks again', async () => {
  const f = fixture('{"type":"system","subtype":"init"}');
  const session = makeSession({ name: 'worker', dir: f.dir });
  for (let i = 0; i < 2; i++)
    await expect(terminalClaudeCommands(f.m, session)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  expect(f.started()).toHaveLength(2);
});
