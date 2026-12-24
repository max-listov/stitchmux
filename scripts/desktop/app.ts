/**
 * The macOS app from this checkout.
 *
 *   app.ts check              compile and run its checks against the invented daemon;
 *                             --if-possible: where it cannot be compiled, or no window can be
 *                             drawn because every screen sleeps, say so and pass
 *   app.ts snapshot <folder>  photograph its live windows into PNG files, light and dark;
 *                             --story: only the pictures of the README;
 *                             --live: the sessions of this Mac, which it can only read
 *   app.ts dev                run it with invented sessions, beside the installed one
 *   app.ts install            build it and put it in ~/Applications, on the real daemon
 *
 * The first two open their windows on a screen of their own that nobody sees (`../hidden-screen`).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  buildDesktopApp,
  compileDesktop,
  compilerProblem,
} from '../../src/boot/desktop/build.ts';
import { DESKTOP_APP } from '../../src/boot/desktop/identity.ts';
import { installDesktop } from '../../src/boot/desktop/install.ts';
import { appIcon } from '../../src/boot/macos/appIcon.ts';
import { processEnv } from '../../src/env.ts';
import { SHIM_PATH } from '../../src/util/env.ts';
import {
  HIDDEN_SCREEN,
  ScreensAsleep,
  withHiddenScreen,
} from '../hidden-screen/index.ts';
import { READING_COMMANDS, serveReadings } from './reading.ts';
import { desktopSources, swiftFiles } from './sources.ts';

const [command, value, option] = process.argv.slice(2);

const CHECKOUT = join(import.meta.dir, '../..');

/**
 * Most people compile the app with the Command Line Tools, which leave out some of what Xcode brings. So
 * it is compiled with them here too, unless the caller names other tools.
 */
const TOOLS = '/Library/Developer/CommandLineTools';
if (processEnv.DEVELOPER_DIR === undefined && existsSync(join(TOOLS, 'usr/bin/swiftc')))
  processEnv.DEVELOPER_DIR = TOOLS;

/** Conversations with the rows they are shown as, one file for the app and the shared client. */
const STEPS = join(import.meta.dir, '../../test/fixtures/conversation/steps.json');

async function inWorkFolder(use: (work: string) => Promise<void>): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'smux-app-'));
  try {
    await use(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Runs `use` beside the daemon of this Mac, through a door that only readings pass. */
async function withLive(
  work: string,
  use: (env: Record<string, string>) => Promise<void>,
) {
  const socket = join(work, 'api.sock');
  const door = serveReadings(socket);
  try {
    const command = join(work, 'stitchmux');
    await Bun.write(
      command,
      `#!/bin/sh\ncase "$1" in\n${READING_COMMANDS.join('|')}) exec '${SHIM_PATH}' "$@" ;;\n*) echo "Not a reading: $1" >&2; exit 1 ;;\nesac\n`,
    );
    chmodSync(command, 0o755);
    await use({ STITCHMUX_DESKTOP_SOCKET: socket, STITCHMUX_DESKTOP_COMMAND: command });
  } finally {
    door.stop();
  }
  if (door.refused.size > 0)
    throw new Error(`Looking at the app asked for more: ${[...door.refused].join(', ')}`);
}

/** Runs `use` beside the invented daemon; the socket is the only thing they share. */
async function withFixture(
  work: string,
  use: (env: Record<string, string>) => Promise<void>,
) {
  const socket = join(work, 'api.sock');
  const daemon = Bun.spawn(
    [process.execPath, join(import.meta.dir, 'fixture.ts'), socket],
    {
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  try {
    // It writes one line once it listens; the socket file alone appears a moment earlier.
    const { value: ready } = await daemon.stdout.getReader().read();
    if (!ready) throw new Error('The invented daemon did not start');
    // No command of the app may reach the installed StitchMux while its data is invented: this one
    // knows a picture and refuses the rest.
    const command = join(work, 'stitchmux');
    const shot = join(work, 'shot.png');
    await Bun.write(shot, appIcon());
    await Bun.write(
      command,
      `#!/bin/sh\ncase "$*" in\n*--image*) printf 'data:image/png;base64,'; /usr/bin/base64 -i '${shot}' ;;\n*) echo 'The invented StitchMux runs no commands' >&2; exit 1 ;;\nesac\n`,
    );
    // One dictated message has pictures: an invented `gv` knows that recording and no other.
    const voice = join(work, 'gv');
    const recording = JSON.stringify({
      spoken: {
        recording: { recordedAt: new Date().toISOString(), durationSeconds: 41.5 },
      },
      visuals: [1, 2].map((number) => ({ number, offsetMs: number * 9000, path: shot })),
      videos: [],
    });
    await Bun.write(
      voice,
      `#!/bin/sh\ncase "$1" in\nk3m9x2p7) echo '${recording}' ;;\n*) exit 1 ;;\nesac\n`,
    );
    for (const program of [command, voice]) chmodSync(program, 0o755);
    await use({
      STITCHMUX_DESKTOP_SOCKET: socket,
      STITCHMUX_DESKTOP_COMMAND: command,
      STITCHMUX_DESKTOP_VOICE: voice,
    });
  } finally {
    daemon.kill();
    await daemon.exited;
  }
}

async function runProgram(
  program: 'Checks' | 'Snapshots',
  args: string[],
  beside = withFixture,
): Promise<void> {
  await inWorkFolder(async (work) => {
    const { files } = await desktopSources();
    const own = { ...(await swiftFiles('Hidden')), ...(await swiftFiles(program)) };
    const path = await compileDesktop({ ...files, ...own }, work, {
      program,
      optimize: false,
    });
    const onScreen = async (screen: Record<string, string>) =>
      beside(work, async (env) => {
        const child = Bun.spawn([path, ...args], {
          cwd: work,
          env: { ...processEnv, ...env, ...screen, STITCHMUX_DESKTOP_STEPS: STEPS },
          stdout: 'pipe',
          stderr: 'inherit',
          timeout: 1_200_000,
        });
        // Said as it comes: of a run that is ended from outside this is all there is.
        const words = new TextDecoder();
        let said = '';
        for await (const chunk of child.stdout) {
          process.stdout.write(chunk);
          said += words.decode(chunk, { stream: true });
        }
        if ((await child.exited) !== 0)
          throw new Error(
            `${program} failed: ${child.signalCode ?? `exit ${child.exitCode}`}`,
          );
        // A program that AppKit ended on its way leaves with 0 as well.
        if (program === 'Checks' && !said.includes('All app checks passed'))
          throw new Error('Checks ended before the last one');
      });
    // Nobody sits at a machine of the CI, so its own screen will do.
    if (processEnv.CI) await onScreen({ [HIDDEN_SCREEN]: 'none' });
    else await withHiddenScreen(work, onScreen);
  });
}

switch (command) {
  case 'check': {
    const isGate = value === '--if-possible';
    const problem = isGate ? await compilerProblem() : null;
    if (problem !== null) {
      console.log(`Skipped, the app was not checked: ${problem}`);
      break;
    }
    try {
      await runProgram('Checks', []);
    } catch (error) {
      if (!isGate || !(error instanceof ScreensAsleep)) throw error;
      console.log(`Skipped, the app was compiled and not run: ${error.message}`);
    }
    break;
  }
  case 'snapshot': {
    if (!value || (option !== undefined && option !== '--story' && option !== '--live'))
      throw new Error('Usage: app.ts snapshot <output folder> [--story|--live]');
    const output = resolve(value);
    // Names, letters and accounts of a person are in these pictures.
    if (option === '--live' && !relative(CHECKOUT, output).startsWith('..'))
      throw new Error(
        'Live pictures do not go into the repository: name a folder outside it',
      );
    mkdirSync(output, { recursive: true });
    await runProgram(
      'Snapshots',
      option ? [output, option.slice(2)] : [output],
      option === '--live' ? withLive : withFixture,
    );
    break;
  }
  case 'dev':
    await inWorkFolder(async (work) => {
      const app = join(work, 'dev.noindex', `${DESKTOP_APP.name} Dev.app`);
      await buildDesktopApp(await desktopSources(), app, work, { dev: true });
      await withFixture(work, async (env) => {
        console.log(`${DESKTOP_APP.name} Dev shows invented sessions. Quit it to stop.`);
        // macOS gives a menu bar item only to an app that LaunchServices starts.
        const given = Object.entries(env).flatMap(([key, text]) => [
          '--env',
          `${key}=${text}`,
        ]);
        const opened = Bun.spawn(['/usr/bin/open', '-n', '-W', ...given, app], {
          stdout: 'inherit',
          stderr: 'inherit',
        });
        process.once('SIGINT', () => {
          const executable = join(app, 'Contents', 'MacOS', DESKTOP_APP.executable);
          Bun.spawnSync(['/usr/bin/pkill', '-f', executable]);
        });
        await opened.exited;
      });
    });
    break;
  case 'install':
    console.log(JSON.stringify(await installDesktop(await desktopSources()), null, 2));
    break;
  default:
    console.error(
      'Usage: app.ts <check [--if-possible]|snapshot <folder> [--story|--live]|dev|install>',
    );
    process.exit(2);
}
