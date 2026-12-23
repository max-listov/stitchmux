import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shimContents } from '../src/boot/installedApp.ts';

test('the installed shim fails when its required program is missing, without running the bundle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-shim-'));
  try {
    const written = shimContents();
    const bundle = /exec "[^"]+" "([^"]+\/)[^"/]+" "\$@"/.exec(written)?.[1];
    if (bundle === undefined) throw new Error(`the shim starts no bundle: ${written}`);
    const shim = join(dir, 'stitchmux');
    writeFileSync(
      shim,
      written.replaceAll(bundle, `${dir}/`).replace(/\/[^"/]+\.ts/, '/stitchmux.js'),
    );
    writeFileSync(join(dir, 'stitchmux.js'), 'console.log("BUNDLE_EXECUTED")');
    const missing = Bun.spawn(['sh', shim, 'status-line'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([
      new Response(missing.stdout).text(),
      new Response(missing.stderr).text(),
      missing.exited,
    ]);
    expect(code).not.toBe(0);
    expect(err).toContain('status-line.js');
    expect(out).not.toContain('BUNDLE_EXECUTED');
    writeFileSync(join(dir, 'status-line.js'), 'console.log("STATUS_LINE_EXECUTED")');
    writeFileSync(join(dir, 'peer-read.js'), 'console.log("PEER_READ_EXECUTED")');
    writeFileSync(join(dir, 'control-external.js'), 'console.log("EXTERNAL_EXECUTED")');
    for (const [verb, expected] of [
      ['status-line', 'STATUS_LINE_EXECUTED'],
      ['_peer-read', 'PEER_READ_EXECUTED'],
      ['version', 'BUNDLE_EXECUTED'],
    ] as const) {
      const proc = Bun.spawn(['sh', shim, verb], { stdout: 'pipe', stderr: 'pipe' });
      expect((await new Response(proc.stdout).text()).trim()).toBe(expected);
      expect(await proc.exited).toBe(0);
    }
    for (const args of [
      ['control', 'external', '--json'],
      ['control', 'external'],
      ['control', 'external', '--json', '--watch'],
      ['control', 'other', '--json'],
    ]) {
      const proc = Bun.spawn(['sh', shim, ...args], { stdout: 'pipe', stderr: 'pipe' });
      expect((await new Response(proc.stdout).text()).trim()).toBe(
        args.length === 3 && args[1] === 'external'
          ? 'EXTERNAL_EXECUTED'
          : 'BUNDLE_EXECUTED',
      );
      expect(await proc.exited).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
