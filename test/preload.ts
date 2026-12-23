import { afterAll, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Every test runs against a private stitchmux home, never the operator's.
 *
 * `src/config/paths.ts` resolves its roots once, at import, from the environment — and before this a
 * test that did not set them itself resolved to the real ones. Measured when this was added: one test
 * file left 24 index files in the operator's cache, 3137 indexes of transcripts that no longer existed
 * had piled up there (575 MB), and the daemon's log held thousands of lines of test traffic, fake
 * warnings included — in the file an operator reads to find real ones.
 *
 * Set unconditionally, before any test module is loaded: a variable already in the shell (an isolated
 * instance of someone's own) is exactly as wrong a place for tests to write. A test that needs its
 * own root still sets it.
 *
 * Children are the half that setting `process.env` does not reach. `Bun.spawn` and `Bun.spawnSync`
 * without an explicit `env` hand a child the environment the process STARTED with, not the one it
 * has now (measured: a variable assigned here arrived in a child as missing; libc `setenv` does not
 * help, Bun keeps its own copy). So those two default to the current `process.env` for the length of
 * the suite; a call that passes its own `env` is untouched. `Bun.$` already inherits the current one.
 */
// Each root ends in the tool's own directory, as it does on a real machine: code and tests may rely on it.
// Socket fixtures live below this directory. Darwin's per-user TMPDIR alone
// can consume most of sockaddr_un.sun_path before the fixture adds its name.
const root = mkdtempSync(
  join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'ccmx-'),
);
// Operator identity must not authenticate subprocesses against a synthetic test instance.
for (const key of [
  'STITCHMUX_SESSION',
  'STITCHMUX_ADDRESS',
  'STITCHMUX_CHAT_CREDENTIAL',
  'STITCHMUX_BOOTSTRAP_GENERATION',
  'STITCHMUX_RC_PREFIX',
  'OPENCODE_DATA_DIR',
])
  delete process.env[key];
process.env.STITCHMUX_STATE_DIR = join(root, 'state', 'stitchmux');
process.env.STITCHMUX_CACHE_DIR = join(root, 'cache', 'stitchmux');
process.env.STITCHMUX_DATA_DIR = join(root, 'data', 'stitchmux');
process.env.STITCHMUX_CONFIG = join(root, 'config', 'stitchmux', 'machine.json');
process.env.XDG_CONFIG_HOME = join(root, 'config');
process.env.XDG_DATA_HOME = join(root, 'data');
process.env.STITCHMUX_TEST_HOME = root;
// Never let unit tests invoke macOS host `lsregister` against temporary `.app` paths.
process.env.STITCHKIT_DISABLE_HOST_LSREGISTER = '1';
// The home directory of the code under test is one of the roots. Bun reads it once, whatever HOME says
// later, so the module that holds it is given another. A test that made and cleaned `~/.claude/sessions`
// cleaned the operator's, with the files of live agents in it.
const home = join(root, 'home');
mkdirSync(home);
process.env.HOME = home;
mock.module(join(import.meta.dir, '..', 'src', 'util', 'home.ts'), () => ({
  PLATFORM: process.platform,
  UID: process.getuid?.() ?? 0,
  HOME: home,
}));
// Temporary directories the tests make through `tmpdir()` land inside this root and go with it.
// On Linux `tmpdir()` is `/tmp`, and three full runs left more than a thousand directories there.
mkdirSync(join(root, 'tmp'));
process.env.TMPDIR = join(root, 'tmp');
// Ink sizes a test terminal from these when the fake stdout reports no rows; without them the
// geometry came from whatever terminal ran the suite.
process.env.LINES = '40';
process.env.COLUMNS = '100';
// `afterAll` in a preload runs once, after every file. `process.on('exit')` never runs under
// `bun test` (measured): the cleanup that used to sit there left every run's home behind.
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A spawn with `env: process.env` as the default, in either of its two call shapes. */
const withEnv = <F extends typeof Bun.spawn | typeof Bun.spawnSync>(spawn: F): F =>
  new Proxy(spawn, {
    apply(target, self, [first, second]: object[]) {
      const env = { env: process.env };
      const args = Array.isArray(first)
        ? [first, { ...env, ...second }]
        : [{ ...env, ...first }, second];
      return Reflect.apply(target, self, args);
    },
  });
Bun.spawn = withEnv(Bun.spawn);
Bun.spawnSync = withEnv(Bun.spawnSync);
