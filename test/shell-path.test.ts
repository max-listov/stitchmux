import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { shimOnPath, shimPathCommand } from '../src/boot/shellPath.ts';
import { SHIM_PATH } from '../src/util/env.ts';

test('a terminal finds stitchmux when its folder is on PATH', () => {
  expect(shimOnPath(['/usr/bin', dirname(SHIM_PATH)].join(delimiter))).toBe(true);
  expect(shimOnPath(['/usr/bin', `${dirname(SHIM_PATH)}/more`].join(delimiter))).toBe(
    false,
  );
});

test('the command to run makes this terminal and the next one find stitchmux', () => {
  const tried: string[] = [];
  for (const shell of ['zsh', 'bash', 'fish', 'dash']) {
    const program = Bun.which(shell);
    if (program === null) continue;
    const home = mkdtempSync(join(tmpdir(), 'stitchmux-shell-'));
    try {
      const shim = join(home, '.local', 'bin', basename(SHIM_PATH));
      mkdirSync(dirname(shim), { recursive: true });
      writeFileSync(shim, '#!/bin/sh\n');
      chmodSync(shim, 0o755);
      const found = (args: string[]) =>
        Bun.spawnSync([program, ...args], {
          env: { HOME: home, PATH: '/usr/bin:/bin', TERM: 'dumb', SHELL: program },
          stdin: 'ignore',
          stderr: 'ignore',
        }).stdout.toString();
      const look = 'command -v stitchmux';
      expect(found(['-ic', look])).toBe('');
      expect(found(['-ic', `${shimPathCommand(shell)}; ${look}`])).toBe(`${shim}\n`);
      // A terminal opens a login shell on macOS and an ordinary one on Linux.
      const next = process.platform === 'darwin' || shell === 'dash' ? '-lic' : '-ic';
      expect(found([next, look])).toBe(`${shim}\n`);
      tried.push(shell);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  expect(tried).toContain('bash');
});
