import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processEnv } from '../../src/env.ts';

/** The program on the hidden screen finds the number of its display here. */
export const HIDDEN_SCREEN = 'HIDDEN_SCREEN';

/** In points. Tall enough for a whole page in one window. */
const SIZE = { width: 1800, height: 2000 };

/** What the helper leaves with when every screen of this Mac sleeps. */
const ASLEEP = 3;

/** Nothing could be drawn: that says nothing of the program. */
export class ScreensAsleep extends Error {}

async function compile(source: string, output: string, kind: string[]): Promise<string> {
  const command = [
    '/usr/bin/xcrun',
    'clang',
    '-fobjc-arc',
    '-framework',
    'AppKit',
    ...kind,
  ];
  const child = Bun.spawn([...command, join(import.meta.dir, source), '-o', output], {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const said = await new Response(child.stderr).text();
  if ((await child.exited) !== 0)
    throw new Error(`${source} did not compile: ${said.trim()}`);
  return output;
}

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    yield* lines;
  }
}

/** The number of the display. Until there is one the helper says what it waits for. */
async function displayOf(answers: AsyncGenerator<string>): Promise<number> {
  for (;;) {
    const { value } = await answers.next();
    const [, number, reason] = /^(\d+) ?(.*)$/.exec(value ?? '') ?? [];
    if (number !== '0') return Number(number);
    console.error(`Waiting for the hidden screen. ${reason}`);
  }
}

/**
 * Runs `use` beside a display that no person sees, and takes the display away after. A program that
 * is given the environment opens its windows there and cannot take the focus: the windows are live,
 * with glass and shadows, and the screens and the keyboard of whoever sits at this Mac stay theirs.
 *
 * There is no way back to the real screen: without a hidden one this throws. A Mac has one at a time,
 * so while another run has it this one waits, and says so. It also waits while another program keeps a
 * window beyond the edge of the screens: macOS would bring it to the person.
 */
export async function withHiddenScreen<T>(
  work: string,
  use: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const [program, focus] = await Promise.all([
    compile('host.m', join(work, 'hidden-screen'), []),
    // The functions it answers for are private, so the linker is told to leave them to the system.
    compile('focus.m', join(work, 'focus.dylib'), [
      '-dynamiclib',
      '-Wl,-undefined,dynamic_lookup',
    ]),
  ]);
  const host = Bun.spawn([program, String(SIZE.width), String(SIZE.height)], {
    // It leaves when this end closes, also when this process is killed.
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const answers = linesOf(host.stdout);
  try {
    const display = await displayOf(answers);
    if (!Number.isInteger(display) || display <= 0) {
      const reason = (await new Response(host.stderr).text()).trim();
      if ((await host.exited) === ASLEEP) throw new ScreensAsleep(reason);
      throw new Error(
        `There is no hidden screen: ${reason || 'it did not answer in time'}`,
      );
    }
    const result = await use({
      [HIDDEN_SCREEN]: String(display),
      HIDDEN_SCREEN_HELPER: String(host.pid),
      DYLD_INSERT_LIBRARIES: focus,
    }).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    // The program ends with the helper, so the reason of the helper comes first.
    await Promise.race([host.exited, Bun.sleep(100)]);
    if (host.exitCode !== null || host.signalCode !== null) {
      const reason = (await new Response(host.stderr).text()).trim();
      if (host.exitCode === ASLEEP) throw new ScreensAsleep(reason);
      throw new Error(
        `The hidden screen left before the program: ${reason || (host.signalCode ?? `exit ${host.exitCode}`)}`,
      );
    }
    if ('error' in result) throw result.error;
    return result.value;
  } finally {
    host.stdin.end();
    // The display goes at a moment when that brings nothing to the person.
    for await (const line of answers)
      console.error(`Taking the hidden screen away. ${line.slice(2)}`);
    await host.exited;
  }
}

/** Any program, with nothing of this one in it: `bun scripts/hidden-screen/index.ts <program> [arguments]`. */
if (import.meta.main) {
  const command = Bun.argv.slice(2);
  if (command.length === 0) {
    console.error('Usage: index.ts <program> [arguments]');
    process.exit(2);
  }
  const work = await mkdtemp(join(tmpdir(), 'hidden-screen-'));
  try {
    process.exitCode = await withHiddenScreen(
      work,
      (env) =>
        Bun.spawn(command, {
          env: { ...processEnv, ...env },
          stdin: 'ignore',
          stdout: 'inherit',
          stderr: 'inherit',
        }).exited,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
