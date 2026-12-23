import { forwardIfRemote } from '../fleet/forward.ts';
import { readRuntimeDiagnostics } from '../runtime/diagnostics.ts';
import { isDirectSessionRunning } from '../session/directHost.ts';
import { hasTmuxHost } from '../session/hostKind.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import { capturePane, hasTmuxSession } from '../tmux/tmux.ts';
import { printLine } from '../util/stdout.ts';
import { parseFlags, UsageError } from './flags.ts';
import { usageLine } from './help.ts';

export async function cmdLogs(args: string[]): Promise<number> {
  const flags = parseFlags('logs', args, [1, 2]);
  let name = flags.required(0);
  const lineArg = flags.positionals[1];
  if (lineArg !== undefined && !/^[1-9]\d*$/.test(lineArg))
    throw new UsageError(
      `lines expects a whole number from 1, got '${lineArg}'\n${usageLine('logs')}`,
    );
  const fwd = await forwardIfRemote(
    name,
    'logs',
    args.filter((arg) => arg !== name),
  );
  if (fwd.done) return fwd.code;
  const { session, m } = fwd;
  name = session;
  // A name this machine does not have is a miss by address, not an empty capture: "nothing to
  // capture" is true of a stopped session and false of a typo, and both exited zero.
  if (!findSession(loadSessions(m), name)) {
    console.error(`unknown session: ${name}`);
    return 1;
  }
  const json = flags.bool('json');
  const lines = lineArg ? Number.parseInt(lineArg, 10) : 100;
  // A session whose runtime failed has no pane left to capture, and that is exactly the moment its
  // logs are asked for. Printing nothing then answers "the pane was empty" to the question "why did
  // this die" — two facts that look identical and mean opposite things. The recorded diagnostic is
  // the answer, it is on this machine already, and until now nothing could reach it: the files are
  // named by a hash of session and stage, and the stage was never printed anywhere.
  const hasPane = hasTmuxHost(m) && (await hasTmuxSession(m, name));
  const running = hasPane || (await isDirectSessionRunning(m, name));
  const text = hasPane ? await capturePane(m, name, lines) : '';
  const diagnostics = hasPane
    ? { matched: [], unattributed: 0 }
    : await readRuntimeDiagnostics(m, name);
  if (json) {
    await printLine(
      JSON.stringify({
        session: name,
        capturedAt: new Date().toISOString(),
        lines,
        running,
        text,
        diagnostics: diagnostics.matched,
        unattributedDiagnostics: diagnostics.unattributed,
      }),
    );
    return 0;
  }
  if (hasPane) {
    process.stdout.write(text);
    return 0;
  }
  process.stdout.write(
    running
      ? `${name} is running headless under DirectSessionHost — no tmux pane to capture.\n`
      : `${name} has no live pane — nothing to capture.\n`,
  );
  if (diagnostics.matched.length === 0) {
    process.stdout.write(
      diagnostics.unattributed === 0
        ? 'No runtime diagnostic was recorded for it.\n'
        : `No runtime diagnostic names it. ${diagnostics.unattributed} were recorded before the session name was stored; which session each belongs to is not recoverable.\n`,
    );
    return 0;
  }
  for (const entry of diagnostics.matched) {
    process.stdout.write(`\n${entry.at} · ${entry.stage}\n${entry.detail.trimEnd()}\n`);
    if (entry.stderr !== null && entry.stderr.trim() !== '')
      process.stdout.write(`stderr:\n${entry.stderr.trimEnd()}\n`);
  }
  return 0;
}
