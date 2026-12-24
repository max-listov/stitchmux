import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { TERMINAL_MODES_RESET } from '../src/tmux/attach.ts';
import {
  ALT_SCREEN_EXIT,
  installCrashTrail,
  installExitOnTerminalDeath,
  restoreTerminalModes,
} from '../src/tui/lifecycle.ts';

// Same background-pty harness as test/tui-terminal-death.test.ts to prove shared lifecycle
// exits cleanly without stopping on SIGTTOU when SIGHUP/SIGTERM arrive after backgrounding.
const PTY_HARNESS = `
import os, pty, sys, time, signal, json, select, termios
argv, out, sig = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3]
ready = out + '.ready'
pid, fd = pty.fork()
if pid == 0:
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    child = os.fork()
    if child == 0:
        signal.signal(signal.SIGTTOU, signal.SIG_DFL)
        os.setpgid(0, 0)
        while os.tcgetpgrp(0) != os.getpgrp():
            time.sleep(0.01)
        os.execvp(argv[0], argv)
    os.setpgid(child, child)
    os.tcsetpgrp(0, child)
    deadline = time.time() + 15
    while not os.path.exists(ready) and time.time() < deadline:
        time.sleep(0.03)
    raw = False
    while time.time() < deadline:
        if not termios.tcgetattr(0)[3] & termios.ICANON:
            raw = True
            break
        time.sleep(0.03)
    if not raw:
        with open(out, 'w') as f:
            f.write('never raw')
        os.kill(child, signal.SIGKILL)
        os._exit(0)
    os.tcsetpgrp(0, os.getpgrp())
    os.kill(child, getattr(signal, sig))
    result = 'alive'
    end = time.time() + 1.5
    while time.time() < end:
        w, status = os.waitpid(child, os.WNOHANG | os.WUNTRACED)
        if w == child:
            if os.WIFSTOPPED(status):
                result = 'stopped:' + signal.Signals(os.WSTOPSIG(status)).name
            elif os.WIFSIGNALED(status):
                result = 'killed:' + signal.Signals(os.WTERMSIG(status)).name
            else:
                result = 'exited'
            break
        time.sleep(0.02)
    if result == 'alive' or result.startswith('stopped'):
        os.kill(child, signal.SIGKILL)
    with open(out, 'w') as f:
        f.write(result)
    os._exit(0)
seen = 0
while True:
    try:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            data = os.read(fd, 65536)
            if not data:
                break
            seen += len(data)
            if seen > 0 and not os.path.exists(ready):
                open(ready, 'w').close()
    except OSError:
        break
    w, _ = os.waitpid(pid, os.WNOHANG)
    if w == pid:
        break
`;

async function runPtySignal(
  argv: string[],
  signal: 'SIGHUP' | 'SIGTERM',
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-native-pty-'));
  try {
    const harness = join(dir, 'harness.py');
    const out = join(dir, 'out');
    writeFileSync(harness, PTY_HARNESS);
    const proc = Bun.spawn(['python3', harness, JSON.stringify(argv), out, signal], {
      stdout: 'ignore',
      stderr: 'inherit',
    });
    await proc.exited;
    return existsSync(out) ? readFileSync(out, 'utf8') : 'no result';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('shared terminal lifecycle (src/tui/lifecycle.ts)', () => {
  test('restoreTerminalModes writes TERMINAL_MODES_RESET without alt-screen exit unless clearAltScreen:true', () => {
    const inlineBuf: string[] = [];
    const inlineStream = new PassThrough();
    inlineStream.on('data', (chunk) => inlineBuf.push(String(chunk)));
    restoreTerminalModes({ stream: inlineStream });
    expect(inlineBuf.join('')).toBe(TERMINAL_MODES_RESET);
    expect(inlineBuf.join('')).not.toContain(ALT_SCREEN_EXIT);

    const explicitFalseBuf: string[] = [];
    const explicitFalseStream = new PassThrough();
    explicitFalseStream.on('data', (chunk) => explicitFalseBuf.push(String(chunk)));
    restoreTerminalModes({ clearAltScreen: false, stream: explicitFalseStream });
    expect(explicitFalseBuf.join('')).toBe(TERMINAL_MODES_RESET);
    expect(explicitFalseBuf.join('')).not.toContain(ALT_SCREEN_EXIT);

    const altBuf: string[] = [];
    const altStream = new PassThrough();
    altStream.on('data', (chunk) => altBuf.push(String(chunk)));
    restoreTerminalModes({ clearAltScreen: true, stream: altStream });
    expect(altBuf.join('')).toBe(`${TERMINAL_MODES_RESET}${ALT_SCREEN_EXIT}`);
  });

  test('installCrashTrail and installExitOnTerminalDeath are idempotent across repeated calls', () => {
    const releaseCrash1 = installCrashTrail();
    const uncaughtAfter1 = process.listenerCount('uncaughtException');
    const rejectionAfter1 = process.listenerCount('unhandledRejection');
    const releaseCrash2 = installCrashTrail({ clearAltScreen: true });
    expect(process.listenerCount('uncaughtException')).toBe(uncaughtAfter1);
    expect(process.listenerCount('unhandledRejection')).toBe(rejectionAfter1);
    releaseCrash1();
    releaseCrash2();

    const releaseDeath1 = installExitOnTerminalDeath(() => {});
    const hupAfter1 = process.listenerCount('SIGHUP');
    const termAfter1 = process.listenerCount('SIGTERM');
    const releaseDeath2 = installExitOnTerminalDeath(() => {}, { clearAltScreen: true });
    expect(process.listenerCount('SIGHUP')).toBe(hupAfter1);
    expect(process.listenerCount('SIGTERM')).toBe(termAfter1);
    releaseDeath1();
    releaseDeath2();
  });

  test('real PTY: installExitOnTerminalDeath exits cleanly on background SIGHUP and SIGTERM without SIGTTOU stop', async () => {
    const lifecyclePath = join(import.meta.dir, '..', 'src', 'tui', 'lifecycle.ts');
    const childCode = [
      `import { installExitOnTerminalDeath } from ${JSON.stringify(lifecyclePath)};`,
      'process.stdin.setRawMode(true);',
      'installExitOnTerminalDeath(() => {}, { clearAltScreen: true });',
      "process.stdout.write('ready');",
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const argv = [process.execPath, '--no-env-file', '-e', childCode];
    expect(await runPtySignal(argv, 'SIGHUP')).toBe('exited');
    expect(await runPtySignal(argv, 'SIGTERM')).toBe('exited');

    // Negative control: unprotected raw-mode restore from background stops on SIGTTOU
    const controlCode = [
      'process.stdin.setRawMode(true);',
      "process.on('SIGHUP', () => { process.stdin.setRawMode(false); process.exit(0); });",
      "process.stdout.write('ready');",
      'setInterval(() => {}, 1000);',
    ].join(' ');
    expect(
      await runPtySignal(
        [process.execPath, '--no-env-file', '-e', controlCode],
        'SIGHUP',
      ),
    ).toBe('stopped:SIGTTOU');
  });
});
