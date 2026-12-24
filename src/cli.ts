#!/usr/bin/env bun
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';
import { COMMANDS, cmdHelp } from './commands/help.ts';
import { retiredNotice } from './commands/retired.ts';
import { loadOnDemand } from './util/loadOnDemand.ts';
import { VERSION } from './util/version.ts';

/**
 * Every command is loaded at its case, not at the top of this file.
 *
 * The bundle is one file and is parsed whole either way; what a static import adds is EVALUATION —
 * the whole product's module graph runs before the verb is even read. That is paid by the two hooks
 * and the status-line tee, which Claude runs on every turn and on every transcript event: measured
 * at 208 ms of CPU to do about a millisecond of work, against 43 ms for the same work with nothing
 * else evaluated. Seventeen sessions on one machine turn that into a constant background load.
 *
 * So the rule is the whole dispatch, not an exception for the heavy ones. An exception invites the
 * question "is this one heavy enough", and the honest answer is that nobody knows: `list` reaches
 * the registry, `msg` reaches the chat ledger, and either can grow a dependency next week without
 * anyone noticing it landed on the hook path. The TUI was already lazy for exactly this reason.
 */
// load-on-demand: every verb runs this file, and the screen costs the most of all to evaluate.
async function launchTui(): Promise<number> {
  const { runTui } = await loadOnDemand(() => import('./tui/run.tsx'));
  return runTui();
}

/** positionals before a literal `--`, everything after it is passthrough flags. */
function splitDashDash(rest: string[]): { positionals: string[]; flags: string[] } {
  const i = rest.indexOf('--');
  if (i === -1) return { positionals: rest, flags: [] };
  return { positionals: rest.slice(0, i), flags: rest.slice(i + 1) };
}

/** Every public verb supports `<verb> --help` — derived from COMMANDS so the two
 *  lists can't drift (they did: transcript/doctor were help-routed but unlisted). */
const HELP_VERBS = new Set(['remove', ...COMMANDS.map((c) => c.verb)]);

// load-on-demand: a hook of Claude runs this file on every turn: 43 ms with its own command, 208 with all.
async function dispatch(verb: string | undefined, rest: string[]): Promise<number> {
  // `stitchmux <cmd> --help` → help for that command (before the command parses args).
  // Only inspect arguments before a literal `--`, so passthrough flags (e.g. `new ... -- --help`)
  // reach the command untouched.
  const helpArgs = splitDashDash(rest).positionals;
  if (
    verb !== undefined &&
    verb !== 'control' &&
    HELP_VERBS.has(verb) &&
    (helpArgs.includes('--help') || helpArgs.includes('-h'))
  ) {
    return cmdHelp(verb === 'remove' ? 'rm' : verb);
  }
  // Before any command parses: a token we RETIRED gets its replacement, not a generic usage line.
  // Here rather than in each command, so a new verb cannot forget it (see commands/retired.ts).
  const retired = retiredNotice(verb, rest);
  if (retired !== null) {
    console.log(retired);
    return 1;
  }
  switch (verb) {
    case 'usage':
      return (await loadOnDemand(() => import('./commands/usage.ts'))).cmdUsage(rest);
    case 'control':
      return (await loadOnDemand(() => import('./commands/control.ts'))).cmdControl(rest);
    case 'runtime':
      return (await loadOnDemand(() => import('./commands/runtime.ts'))).cmdRuntime(rest);
    case 'status':
      return (await loadOnDemand(() => import('./commands/status.ts'))).cmdStatus(rest);
    case 'list':
    case 'ls':
    case 'l':
      return (await loadOnDemand(() => import('./commands/list.ts'))).cmdList(rest);
    case 'new': {
      // Everything after `--` is the agent's own command line, passed through untouched.
      const { positionals, flags } = splitDashDash(rest);
      const own = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'new',
        positionals,
        [2, 2],
      );
      const agent = own.str('agent');
      const envFile = own.str('env-file');
      const profile = own.str('profile');
      const runtime = own.str('runtime');
      const timeoutSec = own.int('timeout');
      return (await loadOnDemand(() => import('./commands/new.ts'))).cmdNew(
        own.positionals[0],
        own.positionals[1],
        flags,
        {
          router: own.bool('router'),
          ...(agent === undefined ? {} : { agent }),
          ...(envFile === undefined ? {} : { envFile }),
          ...(profile === undefined ? {} : { profile }),
          ...(runtime === undefined ? {} : { runtime }),
          ...(timeoutSec === undefined ? {} : { timeoutSec }),
        },
      );
    }
    case 'rm':
    case 'remove': {
      const flags = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'rm',
        rest,
        [1, 1],
      );
      return (await loadOnDemand(() => import('./commands/rm.ts'))).cmdRm(
        flags.positionals[0],
        flags.bool('force'),
      );
    }
    case 'start': {
      const flags = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'start',
        rest,
        [1, 1],
      );
      return (await loadOnDemand(() => import('./commands/lifecycle.ts'))).cmdStart(
        flags.positionals[0],
      );
    }
    case 'stop': {
      const flags = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'stop',
        rest,
        [1, 1],
      );
      return (await loadOnDemand(() => import('./commands/lifecycle.ts'))).cmdStop(
        flags.positionals[0],
        flags.bool('force'),
      );
    }
    case 'sleep':
      return (await loadOnDemand(() => import('./commands/sleep.ts'))).cmdSleep(rest);
    case 'wake':
      return (await loadOnDemand(() => import('./commands/sleep.ts'))).cmdWake(rest);
    case 'pin':
      return (await loadOnDemand(() => import('./commands/sleep.ts'))).cmdPin(rest, true);
    case 'unpin':
      return (await loadOnDemand(() => import('./commands/sleep.ts'))).cmdPin(
        rest,
        false,
      );
    case 'attach':
      return (await loadOnDemand(() => import('./commands/sleep.ts'))).cmdAttach(rest);
    case 'restart': {
      // One session, or every session on this machine — never both.
      const flags = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'restart',
        rest,
        rest.includes('--all') ? [0, 0] : [1, 1],
      );
      const model = flags.str('model');
      const effort = flags.str('effort');
      if (flags.bool('all') && (model !== undefined || effort !== undefined)) {
        console.error('restart: --model and --effort change one session, not --all');
        return 1;
      }
      return flags.bool('all')
        ? (await loadOnDemand(() => import('./commands/restartAll.ts'))).cmdRestartAll()
        : (await loadOnDemand(() => import('./commands/lifecycle.ts'))).cmdRestart(
            flags.required(0),
            {
              ...(model === undefined ? {} : { model }),
              ...(effort === undefined ? {} : { effort }),
            },
          );
    }
    case 'renew':
      return (await loadOnDemand(() => import('./commands/renew.ts'))).cmdRenew(rest);
    case 'mode': {
      const flags = (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'mode',
        rest,
        [2, 2],
      );
      return (await loadOnDemand(() => import('./commands/mode.ts'))).cmdMode(
        flags.positionals[0],
        flags.positionals[1],
      );
    }
    case 'env-file':
      return (await loadOnDemand(() => import('./commands/envFile.ts'))).cmdEnvFile(rest);
    case 'dir':
      return (await loadOnDemand(() => import('./commands/dir.ts'))).cmdDir(rest);
    case 'rename':
      return (await loadOnDemand(() => import('./commands/rename.ts'))).cmdRename(rest);
    case 'role':
      return (await loadOnDemand(() => import('./commands/role.ts'))).cmdRole(rest);
    case 'relay':
      return (await loadOnDemand(() => import('./commands/relay.ts'))).cmdRelay(rest);
    case 'events':
      return (await loadOnDemand(() => import('./commands/events.ts'))).cmdEvents(rest);
    case 'send':
      return (await loadOnDemand(() => import('./commands/send.ts'))).cmdSend(
        rest[0],
        rest.slice(1),
      );
    case 'msg':
      return (await loadOnDemand(() => import('./commands/msg.ts'))).cmdMsg(rest);
    case '_chat-receive-v2':
      return (
        await loadOnDemand(() => import('./commands/receiveChat.ts'))
      ).cmdReceiveChat();
    case '_peer-read':
      return (await loadOnDemand(() => import('./commands/peerRead.ts'))).cmdPeerRead(
        rest,
      );
    case '_peer-operation':
      return (
        await loadOnDemand(() => import('./commands/peerOperation.ts'))
      ).cmdPeerOperation(rest);
    case '_codex-app-resolve':
      return (
        await loadOnDemand(() => import('./commands/resolveCodexApp.ts'))
      ).cmdResolveCodexApp(rest);
    case 'inbox':
      return (await loadOnDemand(() => import('./commands/inbox.ts'))).cmdInbox(rest);
    case 'chat':
      return (await loadOnDemand(() => import('./commands/chat.ts'))).cmdChat(rest);
    case 'router':
      return (await loadOnDemand(() => import('./commands/router.ts'))).cmdRouter(rest);
    case 'logs':
      return (await loadOnDemand(() => import('./commands/logs.ts'))).cmdLogs(rest);
    case 'transcript':
      return (await loadOnDemand(() => import('./commands/transcript.ts'))).cmdTranscript(
        rest,
      );
    case '_operation':
      return (await loadOnDemand(() => import('./commands/operation.ts'))).cmdOperation();
    case '_search-shard':
      return (
        await loadOnDemand(() => import('./commands/searchShard.ts'))
      ).cmdSearchShard();
    case 'search':
      return (await loadOnDemand(() => import('./commands/search.ts'))).cmdSearch(rest);
    case 'whois':
      return (await loadOnDemand(() => import('./commands/whois.ts'))).cmdWhois(rest);
    case 'wait':
      return (await loadOnDemand(() => import('./commands/wait.ts'))).cmdWait(rest);
    case 'state':
      return (await loadOnDemand(() => import('./commands/state.ts'))).cmdState(rest);
    case 'window':
      return (await loadOnDemand(() => import('./commands/window.ts'))).cmdWindow(rest);
    case 'models':
      return (await loadOnDemand(() => import('./commands/models.ts'))).cmdModels(rest);
    case 'app':
      return (await loadOnDemand(() => import('./commands/app.ts'))).cmdApp(rest);
    case 'doctor':
      return (await loadOnDemand(() => import('./commands/doctor.ts'))).cmdDoctor(rest);
    case 'fleet':
      return (await loadOnDemand(() => import('./commands/fleetList.ts'))).cmdFleet(rest);
    case 'profiles':
      return (await loadOnDemand(() => import('./commands/profiles.ts'))).cmdProfiles(
        rest,
      );
    case 'accounts':
      return (
        await loadOnDemand(() => import('./commands/accountsCommand.ts'))
      ).cmdAccounts(rest);
    case 'external':
      return (await loadOnDemand(() => import('./commands/external.ts'))).cmdExternal(
        rest,
      );
    case 'completions':
      return (
        await loadOnDemand(() => import('./commands/completions.ts'))
      ).cmdCompletions(rest);
    case 'ensure':
      return (await loadOnDemand(() => import('./commands/ensure.ts'))).cmdEnsure();
    case 'update':
      return (await loadOnDemand(() => import('./commands/update.ts'))).cmdUpdate(rest);
    case 'adopt':
      return (await loadOnDemand(() => import('./commands/adopt.ts'))).cmdAdopt(rest);
    case 'install':
      return (await loadOnDemand(() => import('./commands/install.ts'))).cmdInstall(rest);
    case 'uninstall':
      return (await loadOnDemand(() => import('./commands/install.ts'))).cmdUninstall();
    case 'daemon':
      return (await loadOnDemand(() => import('./commands/daemon.ts'))).cmdDaemon(rest); // never returns
    case '_attachment-validate':
      return (
        await loadOnDemand(() => import('./attachments/decoderCommand.ts'))
      ).cmdValidateAttachment();
    case '_install':
      return (
        await loadOnDemand(() => import('./commands/installRelease.ts'))
      ).cmdInstallRelease(rest);
    case '_run':
      return (await loadOnDemand(() => import('./commands/run.ts'))).cmdRun(rest[0]); // hidden: in-session relaunch loop (direct/native host)
    case '_bootstrap':
      return (await loadOnDemand(() => import('./commands/bootstrap.ts'))).cmdBootstrap(
        rest[0],
      ); // hidden: pending first-launch transaction
    case '_tui-prepare':
      return (
        await loadOnDemand(() => import('./commands/tuiSupervisor.ts'))
      ).cmdTuiPrepare(rest);
    case '_tui-after-exit':
      return (
        await loadOnDemand(() => import('./commands/tuiSupervisor.ts'))
      ).cmdTuiAfterExit(rest);
    case '_tui-settle':
      return (
        await loadOnDemand(() => import('./commands/tuiSupervisor.ts'))
      ).cmdTuiSettle(rest);
    case '_tui-bootstrap-prepare':
      return (
        await loadOnDemand(() => import('./commands/tuiBootstrap.ts'))
      ).cmdTuiBootstrapPrepare(rest);
    case '_tui-bootstrap-correlate':
      return (
        await loadOnDemand(() => import('./commands/tuiBootstrap.ts'))
      ).cmdTuiBootstrapCorrelate(rest);
    case '_restart-worker':
      return (
        await loadOnDemand(() => import('./commands/lifecycle.ts'))
      ).cmdRestartWorker(rest[0]); // hidden: detached restart helper
    case '_restart-all-worker':
      return (
        await loadOnDemand(() => import('./commands/restartAll.ts'))
      ).cmdRestartAllWorker(); // hidden: detached fleet-sweep driver (restart --all)
    case 'stop-hook':
      return (await loadOnDemand(() => import('./commands/stopHook.ts'))).cmdStopHook(); // hidden: Claude Stop-hook — injects deferred chat mail at end-of-turn
    case 'hook-status':
      return (
        await loadOnDemand(() => import('./commands/hookStatus.ts'))
      ).cmdHookStatus(); // hidden: Claude lifecycle hooks → working/idle status file
    case 'status-line':
      return (
        await loadOnDemand(() => import('./commands/statusLine.ts'))
      ).cmdStatusLine(); // hidden: Claude statusLine tee → context% metrics + render original
    case 'control-native-stream':
      return (
        await loadOnDemand(() => import('./commands/controlNativeStream.ts'))
      ).cmdControlNativeStream();
    case 'version':
    case '-v':
    case '--version':
      console.log(`stitchmux ${VERSION}`);
      return 0;
    case 'help':
    case '-h':
    case '--help':
      return cmdHelp(rest[0]);
    case 'tui':
      (await loadOnDemand(() => import('./commands/flags.ts'))).parseFlags(
        'tui',
        rest,
        [0, 0],
      );
      return launchTui();
    case undefined:
      // bare `stitchmux` → interactive TUI on a real terminal; piped/non-TTY → help.
      return process.stdout.isTTY ? launchTui() : cmdHelp();
    default:
      cmdHelp();
      return 1; // unknown verb → help, nonzero
  }
}

/**
 * A command that throws says one sentence, not a slice of its own bundle.
 *
 * An uncaught throw here is printed by the runtime with a source excerpt from the built file —
 * line numbers in the forty-thousands and a fragment of an unrelated helper — landing where a
 * person is waiting for a cause. It also loses the one fact a caller needs, because a thrown
 * command and a refused one become the same non-zero. The cause is not discarded: the full error
 * and its stack go to the log file, which is where this project keeps its own internals.
 */
try {
  // Let Bun drain stdout/stderr before exiting. `process.exit()` can discard a large JSON response
  // while a pipeline is still reading it; assigning the code preserves command failures without
  // terminating the event loop ahead of its pending writes.
  if (!bootstrapPackageProcess())
    process.exitCode = await dispatch(Bun.argv[2], Bun.argv.slice(3));
} catch (error) {
  // load-on-demand: a command that succeeds, a hook on every turn among them, never pays for this.
  const { UsageError } = await loadOnDemand(() => import('./commands/flags.ts'));
  // A command line the command cannot read is the caller's mistake, said with the usage line — not a
  // failure of the command, so it is not logged as one.
  if (!(error instanceof UsageError)) {
    // load-on-demand: the log costs 26 ms and only a failure writes to it here.
    const { log, setStderrLogging } = await loadOnDemand(() => import('./util/log.ts'));
    setStderrLogging(false);
    log.error({
      msg: 'command failed',
      command: Bun.argv[2] ?? null,
      err:
        error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ''}`
          : String(error),
    });
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
