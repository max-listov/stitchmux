import { existsSync } from 'node:fs';
import type { ProductBriefStatus } from 'stitchkit/products';
import { machineConfigPath } from '../config/location.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { readMonitoringStatus } from '../monitoring/read.ts';
import type { MonitoringRowRead } from '../monitoring/schema.ts';
import { runningDaemon } from '../release/restartDaemon.ts';
import { PLATFORM } from '../util/home.ts';
import { printLine } from '../util/stdout.ts';
import { VERSION } from '../util/version.ts';
import { daemonState } from './doctorChecks.ts';
import { parseFlags } from './flags.ts';

/**
 * What this installation says about itself, in the fields every product of the family answers with
 * and a few of its own. It lists no session, reaches no other machine and starts no daemon.
 */
export interface BriefStatusReport extends ProductBriefStatus {
  tool: 'stitchmux';
  daemonVersion: string | null;
  rcPrefix: string | null;
  tmuxFound: boolean;
  claudeFound: boolean;
  /** Why the state is not the whole truth: a configuration that does not load. */
  problem: string | null;
}

export async function buildBriefStatus(): Promise<BriefStatusReport> {
  const status = {
    tool: 'stitchmux',
    version: VERSION,
    daemonVersion: null,
    configured: existsSync(machineConfigPath()),
    daemonState: 'unconfigured',
    update: null,
    rcPrefix: null,
    tmuxFound: false,
    claudeFound: false,
    problem: null,
  } satisfies BriefStatusReport;
  try {
    const m = loadMachineConfig();
    const found = {
      ...status,
      tmuxFound: Boolean(m.tmuxBin && existsSync(m.tmuxBin)),
      claudeFound: Boolean(m.claudeBin && existsSync(m.claudeBin)),
    };
    if (!status.configured) return found;
    // The daemon's own snapshot says which version runs; without one, its manager says whether.
    const daemonVersion = runningDaemon(m);
    const isRunning =
      daemonVersion !== null ||
      (await daemonState(PLATFORM, m.bootLabel)).state === 'active';
    return {
      ...found,
      daemonVersion,
      daemonState: isRunning ? 'running' : 'stopped',
      rcPrefix: m.rcPrefix,
    };
  } catch (error) {
    // The exit code is 0 in every state: the line is how an application learns what is wrong.
    return {
      ...status,
      daemonState: status.configured ? 'stopped' : 'unconfigured',
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The statusLine's own cost, as a number rather than an impression: it runs per session on every
 *  transcript event, which is the most frequent thing this tool causes a machine to do. Summed from
 *  what the daemon already observed, so this reader still opens exactly one file. */
function renderLine(rows: readonly MonitoringRowRead[]): string {
  const measured = rows.filter((row) => row.statusLineRendersPerMinute !== null);
  if (measured.length === 0) return 'status-line: not measured yet';
  const total = measured.reduce(
    (sum, row) => sum + (row.statusLineRendersPerMinute ?? 0),
    0,
  );
  return `status-line ${total.toFixed(1)} renders/min across ${measured.length} session${measured.length === 1 ? '' : 's'}`;
}

export async function cmdStatus(args: string[]): Promise<number> {
  const flags = parseFlags('status', args, [0, 0]);
  if (flags.bool('brief')) {
    const brief = await buildBriefStatus();
    const out = flags.bool('json')
      ? JSON.stringify(brief)
      : `stitchmux ${brief.version} · ${brief.configured ? `rcPrefix=${brief.rcPrefix}` : 'unconfigured'} · daemon=${brief.daemonState}${brief.daemonVersion === null || brief.daemonVersion === brief.version ? '' : ` (${brief.daemonVersion})`} · tmux=${brief.tmuxFound ? 'ok' : 'missing'} · claude=${brief.claudeFound ? 'ok' : 'missing'}${brief.problem === null ? '' : ` · ${brief.problem}`}`;
    await printLine(out);
    return 0;
  }
  const result = readMonitoringStatus(loadMachineConfig());
  const text = flags.bool('json')
    ? JSON.stringify(result)
    : result.snapshot === null
      ? `status ${result.status}: ${result.reason}`
      : [
          `status live · ${result.snapshot.sessions.length} managed · ${result.snapshot.omitted} omitted`,
          renderLine(result.snapshot.sessions),
          ...result.snapshot.sessions.map(
            (s) => `${s.rc} ${s.agent} ${s.state} ${s.model ?? 'unknown'} ${s.dir}`,
          ),
        ].join('\n');
  await new Promise<void>((resolve, reject) =>
    process.stdout.write(`${text}\n`, (error) => (error ? reject(error) : resolve())),
  );
  return result.status === 'live' ? 0 : result.status === 'stale' ? 2 : 3;
}
