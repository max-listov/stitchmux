/** Compile the app's checks once (with files of an overlay folder in place of the repository's), run them many times. */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
const R = process.env.ROOT ?? process.cwd();
process.env.DEVELOPER_DIR ??= '/Library/Developer/CommandLineTools';
const { compileDesktop } = await import(`${R}/src/boot/desktop/build.ts`);
const { appIcon } = await import(`${R}/src/boot/macos/appIcon.ts`);
const { withHiddenScreen } = await import(`${R}/scripts/hidden-screen/index.ts`);
const { desktopSources, swiftFiles } = await import(`${R}/scripts/desktop/sources.ts`);
const [overlay, times, policy = 'none'] = process.argv.slice(2);
const work = join(import.meta.dir, 'work', overlay!.replaceAll('/', '_'));
mkdirSync(work, { recursive: true });
const program = join(work, 'Checks');
const { files } = await desktopSources();
const own: Record<string, unknown> = { ...files, ...(await swiftFiles('Hidden')), ...(await swiftFiles('Checks')) };
if (existsSync(overlay!)) for (const name of readdirSync(overlay!)) {
  const key = Object.keys(own).find((k) => k.endsWith(`/${name}`) || k === name);
  if (!key) throw new Error(`no such file to replace: ${name}`);
  own[key] = readFileSync(join(overlay!, name), 'utf8');
  console.log(`replaced ${key}`);
}
const t0 = Date.now();
const built = existsSync(program + '/Checks') && process.env.KEEP ? program + '/Checks' : await compileDesktop(own, work, { program: 'Checks', optimize: false });
console.log(`compiled in ${Math.round((Date.now() - t0) / 1000)} s: ${built}`);
const run = async (screen: Record<string, string>, n: number) => {
  const dir = join(work, `r${n}-${process.pid}`); mkdirSync(dir, { recursive: true });
  const socket = join(mkdtempSync(join(tmpdir(), 'c27-')), 'api.sock');
  const slow = (pid: number) => policy === 'none' || Bun.spawnSync(['/usr/sbin/taskpolicy', ...policy.split(' '), '-p', String(pid)]);
  const daemon = Bun.spawn([process.execPath, `${R}/scripts/desktop/fixture.ts`, socket], { stdout: 'pipe', stderr: 'inherit' });
  await daemon.stdout.getReader().read();
  const command = join(dir, 'stitchmux'), shot = join(dir, 'shot.png'), voice = join(dir, 'gv');
  await Bun.write(shot, appIcon());
  await Bun.write(command, `#!/bin/sh\ncase "$*" in\n*--image*) printf 'data:image/png;base64,'; /usr/bin/base64 -i '${shot}' ;;\n*) echo 'none' >&2; exit 1 ;;\nesac\n`);
  const recording = JSON.stringify({ spoken: { recording: { recordedAt: new Date().toISOString(), durationSeconds: 41.5 } }, visuals: [1, 2].map((number) => ({ number, offsetMs: number * 9000, path: shot })), videos: [] });
  await Bun.write(voice, `#!/bin/sh\ncase "$1" in\nk3m9x2p7) echo '${recording}' ;;\n*) exit 1 ;;\nesac\n`);
  for (const p of [command, voice]) chmodSync(p, 0o755);
  const t = Date.now();
  const child = Bun.spawn([built], { cwd: dir, env: { ...process.env, ...screen, STITCHMUX_DESKTOP_SOCKET: socket, STITCHMUX_DESKTOP_COMMAND: command, STITCHMUX_DESKTOP_VOICE: voice, STITCHMUX_DESKTOP_STEPS: `${R}/test/fixtures/conversation/steps.json` }, stdout: 'pipe', stderr: 'pipe', timeout: 600_000 });
  slow(daemon.pid); slow(child.pid);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited; daemon.kill(); await daemon.exited;
  console.log(`-- ${n}: exit ${child.exitCode ?? child.signalCode}, ${Math.round((Date.now() - t) / 1000)} s\n${out.trim()}${err.trim() ? `\n[err] ${err.trim().split('\n').slice(0, 6).join('\n[err] ')}` : ''}`);
};
const all = async (screen: Record<string, string>) => { for (let n = 1; n <= Number(times); n++) await run(screen, n); };
if (process.env.CI) await all({ HIDDEN_SCREEN: 'none' }); else await withHiddenScreen(work, all);
