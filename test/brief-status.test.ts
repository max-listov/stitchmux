import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProductBriefStatusSchema } from 'stitchkit/products';
import { VERSION } from '../src/util/version.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

async function brief(dir: string, config: string) {
  const child = Bun.spawn([process.execPath, 'run', CLI, 'status', '--brief', '--json'], {
    env: {
      ...process.env,
      STITCHMUX_CONFIG: config,
      STITCHMUX_STATE_DIR: join(dir, 'state'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  expect(code).toBe(0);
  const status = JSON.parse(out.trim());
  // What every product of the family answers with, beside this one's own fields.
  expect(ProductBriefStatusSchema.safeParse(status).error).toBeUndefined();
  expect(status).toMatchObject({ tool: 'stitchmux', version: VERSION, update: null });
  expect(status).not.toHaveProperty('sessions');
  return status;
}

test('status --brief answers in every state of a machine and lists no session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-brief-status-'));
  try {
    expect(await brief(dir, join(dir, 'absent.json'))).toMatchObject({
      configured: false,
      daemonState: 'unconfigured',
      daemonVersion: null,
      rcPrefix: null,
      problem: null,
    });

    const claude = join(dir, 'fake-claude');
    writeFileSync(claude, '#!/bin/sh\nexit 0\n');
    chmodSync(claude, 0o755);
    const config = join(dir, 'machine.json');
    writeFileSync(
      config,
      JSON.stringify({
        rcPrefix: 'host-z',
        claudeBin: claude,
        tmuxBin: join(dir, 'no-tmux'),
        bootLabel: 'com.example.not-installed',
      }),
    );
    expect(await brief(dir, config)).toMatchObject({
      configured: true,
      daemonState: 'stopped',
      rcPrefix: 'host-z',
      tmuxFound: false,
      claudeFound: true,
      problem: null,
    });

    writeFileSync(config, '{ "rcPrefix": ');
    const broken = await brief(dir, config);
    expect(broken).toMatchObject({ configured: true, daemonState: 'stopped' });
    expect(broken.problem).toBeString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
