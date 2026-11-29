import { existsSync } from 'node:fs';
import { loadMachineConfig } from '../config/machine.ts';
import { DEFAULT_CONFIG_PATH } from '../config/paths.ts';
import { readMonitoringStatus } from '../monitoring/read.ts';
import type { MonitoringRowRead } from '../monitoring/schema.ts';
import { PLATFORM } from '../util/home.ts';
import { printLine } from '../util/stdout.ts';
import { VERSION } from '../util/version.ts';
import { daemonState } from './doctorChecks.ts';
import { parseFlags } from './flags.ts';

/** Lightweight local host probe without session enumeration, fleet hops, or daemon startup. */
export interface BriefStatusReport {
  version: string;
  configured: boolean;
  rcPrefix: string | null;
  daemonState: string;
  tmuxFound: boolean;
  claudeFound: boolean;
}

export async function buildBriefStatus(): Promise<BriefStatusReport> {
  const configPath = process.env.STITCHMUX_CONFIG ?? DEFAULT_CONFIG_PATH;
  const configured = existsSync(configPath);
  const m = loadMachineConfig();
  const daemon = await daemonState(PLATFORM, m.bootLabel).catch(() => ({
    manager: null,
    state: 'unknown',
  }));
  return {
    version: VERSION,
    configured,
    rcPrefix: configured ? m.rcPrefix : null,
    daemonState: daemon.state,
    tmuxFound: Boolean(m.tmuxBin && existsSync(m.tmuxBin)),
    claudeFound: Boolean(m.claudeBin && existsSync(m.claudeBin)),
  };
}

/** The statusLine's own cost, as a number rather than an impression: it runs per session on every
 *  transcript event, which is the most frequent thing this tool causes a machine to do. Summed from
 *  what the daemon already observed, so this reader still opens exactly one file. */
function renderLine(rows: readonly MonitoringRowRead[]): string {
  const measured = rows.filter((row) => row.statusLineRendersPerMinute !== null);
  if (measured.length === 0) return 'status-line: not measured yet';
  const total = measured.reduce((sum, row) => sum + (row.statusLineRendersPerMinute ?? 0), 0);
  return `status-line ${total.toFixed(1)} renders/min across ${measured.length} session${measured.length === 1 ? '' : 's'}`;
}

export async function cmdStatus(args: string[]): Promise<number> {
  const flags = parseFlags('status', args, [0, 0]);
  if (flags.bool('brief')) {
    const brief = await buildBriefStatus();
    const out = flags.bool('json')
      ? JSON.stringify(brief)
      : `stitchmux ${brief.version} · ${brief.configured ? `rcPrefix=${brief.rcPrefix}` : 'unconfigured'} · daemon=${brief.daemonState} · tmux=${brief.tmuxFound ? 'ok' : 'missing'} · claude=${brief.claudeFound ? 'ok' : 'missing'}`;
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
