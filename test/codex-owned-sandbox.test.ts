import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ensureCodexImageDir,
  removeCodexImageDir,
} from '../src/agent/codex/owned/images.ts';
import {
  codexDaemonDir,
  ownedCodexSandboxOptions,
} from '../src/agent/codex/owned/process.ts';
import {
  type createSessionProcessSandbox as CreateSandbox,
  createSessionProcessSandbox,
  probeHostProcessSandbox,
} from '../src/runtime/processSandbox.ts';
import { clearProvisionalSessionOverlays } from '../src/session/registrationState.ts';
import type { Session } from '../src/types.ts';
import { makeMachine, makeSession } from './helpers.ts';

/** Run `script` under the sandbox; exit code 0 means the write it attempts was allowed. */
async function run(
  sandbox: ReturnType<typeof CreateSandbox>,
  cwd: string,
  script: string,
) {
  const wrapped = await sandbox.wrapCommand({
    executable: '/bin/sh',
    args: ['-c', script],
    cwd,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
  });
  const child = Bun.spawn([wrapped.executable, ...wrapped.args], {
    cwd: wrapped.cwd,
    env: wrapped.env,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const [stderr, exitCode] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stderr };
}

test('Codex keeps its listener lock in its own /tmp under Bubblewrap and needs none opened', () => {
  expect(codexDaemonDir('linux')).toBeNull();
  expect(codexDaemonDir('darwin')).toMatch(/^\/private\/tmp\/codex-daemon-\d+$/);
});

test.skipIf(process.platform !== 'darwin')(
  'a sandboxed Codex on macOS may write the listener lock it keeps in /tmp/codex-daemon-<uid>',
  async () => {
    if (!(await probeHostProcessSandbox()).available)
      throw new Error('Seatbelt is unavailable');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-codex-sandbox-')));
    const daemonDir = codexDaemonDir();
    if (daemonDir === null) throw new Error('No daemon directory on macOS');
    const probe = join(daemonDir, `stitchmux-probe-${crypto.randomUUID()}.lock`);
    try {
      const m = makeMachine({
        stateDir: join(root, 'state'),
        codexHome: join(root, 'codex-home'),
      });
      const session: Session = {
        ...makeSession({ name: 'codex-sandboxed', dir: root, agent: 'codex' }),
        sandbox: 'workspace-strict',
      };
      const options = ownedCodexSandboxOptions(m, session, {
        profile: 'workspace-strict',
        executable: process.execPath,
        socket: join(root, 'sock', 'codex.sock'),
        envKeys: [],
      });
      const script = `echo x > '${probe}'`;
      const allowed = await run(
        createSessionProcessSandbox(m, session, options),
        root,
        script,
      );
      expect(allowed).toMatchObject({ exitCode: 0 });
      rmSync(probe, { force: true });
      // Control: the same sandbox without that directory refuses the write Codex died on.
      const withoutDaemonDir = {
        ...options,
        writableDirs: (options.writableDirs ?? []).filter((dir) => dir !== daemonDir),
      };
      const refused = await run(
        createSessionProcessSandbox(m, session, withoutDaemonDir),
        root,
        script,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain('Operation not permitted');
    } finally {
      rmSync(probe, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('a Codex registration that fails leaves no image staging directory behind', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-codex-rollback-')));
  try {
    const m = makeMachine({ stateDir: join(root, 'state') });
    const session = makeSession({ name: 'codex-rollback', dir: root, agent: 'codex' });
    const dir = ensureCodexImageDir(session);
    expect(existsSync(dir)).toBe(true);
    clearProvisionalSessionOverlays(m, session);
    expect(existsSync(dir)).toBe(false);
    // A value that is not a conversation id never names a directory to remove.
    removeCodexImageDir({ uuid: '..' });
    expect(existsSync(dirname(dir))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
