import { loadMachineConfig } from '../config/machine.ts';
import {
  type AccountProfileInput,
  fleetAccounts,
  fleetMachineProfiles,
} from '../fleet/accounts.ts';
import { collectFleet, fleetView } from '../fleet/fleetList.ts';
import { refreshPeers } from '../fleet/peerAccounts.ts';
import { collectRows } from '../inventory/rows.ts';
import { refreshQuota } from '../quota/refresh.ts';
import type { QuotaProvider } from '../quota/store.ts';
import { machineProfiles } from '../quota/view.ts';
import { loadSessions } from '../session/registry.ts';
import { printLine } from '../util/stdout.ts';
import { VERSION } from '../util/version.ts';
import { accountLines } from './accounts.ts';
import { parseFlags } from './flags.ts';

/** A profile the quota layer found but could not name an account for, or could not read. */
interface AccountProblem {
  machine: string;
  profile: string;
  provider: QuotaProvider;
  /** Why: the newest probe's error, or that nothing has asked yet. */
  reason: string;
  /** How many of that machine's sessions run under the profile: zero means the problem stops nothing. */
  sessions: number;
}

function problemsOf(profiles: readonly AccountProfileInput[]): AccountProblem[] {
  const out: AccountProblem[] = [];
  for (const { machine, view } of profiles) {
    if (view.error === null && (view.account !== null || view.limits !== null)) continue;
    out.push({
      machine,
      profile: view.home ?? 'default',
      provider: view.provider,
      reason:
        view.error ??
        (view.attemptedAt === null
          ? 'no probe has read this profile yet'
          : 'the probe did not name an account'),
      sessions: view.sessions.length,
    });
  }
  return out;
}

/**
 * `stitchmux accounts` — every signed-in account in one answer.
 *
 * The same grouping `fleet` prints under its sessions, asked for on its own: Claude, Codex and
 * Antigravity accounts across the fleet, each with its plan windows, the source of every number and
 * its age, and the profiles on every machine that no session runs under. `--refresh` asks the
 * vendors now.
 */
export async function cmdAccounts(args: string[] = []): Promise<number> {
  const flags = parseFlags('accounts', args, [0, 0]);
  const m = loadMachineConfig();
  const sessions = loadSessions(m);
  const localOnly = flags.bool('local');
  // Every machine is asked at once, this one included: a refresh that re-read only this machine
  // printed a peer's hour-old failure as the current answer, after that peer had signed in again.
  const peerRefresh = flags.bool('refresh')
    ? await Promise.all([
        refreshQuota(m, sessions, { force: true }),
        localOnly ? Promise.resolve([]) : refreshPeers(m),
      ]).then(([, peers]) => peers)
    : [];
  const localProfiles = machineProfiles(m, sessions);
  const machines = localOnly
    ? [
        {
          machine: m.rcPrefix,
          sessions: (await collectRows(m)).map((r) => ({
            name: r.session.name,
            account: r.account,
            costUsd: r.costUsd,
            planLimits: r.planLimits,
          })),
        },
      ]
    : fleetView(await collectFleet(m)).machines;
  const profiles = localOnly
    ? localProfiles
    : fleetMachineProfiles(machines as Parameters<typeof fleetMachineProfiles>[0], localProfiles);
  const now = Date.now();
  const accounts = fleetAccounts(machines, now, profiles);
  const problems = problemsOf(profiles);
  if (flags.bool('json')) {
    await printLine(
      JSON.stringify({
        version: VERSION,
        generatedAt: new Date(now).toISOString(),
        accounts,
        problems,
        ...(flags.bool('refresh') && !localOnly ? { refreshed: peerRefresh } : {}),
      }),
    );
    return 0;
  }
  const lines = accountLines(machines, now, profiles);
  if (lines.length === 0) console.log('no signed-in account found');
  for (const line of lines) console.log(line);
  for (const p of problems)
    console.log(
      `  ${p.machine}: ${p.provider} profile ${p.profile} — ${p.reason}${p.sessions === 0 ? ' (no sessions use it)' : ''}`,
    );
  for (const peer of peerRefresh)
    if (!peer.ok) console.log(`  ${peer.machine}: not re-read — ${peer.error}`);
  return 0;
}
