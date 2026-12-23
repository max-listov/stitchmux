import { supportsManagedInput } from '../agent/index.ts';
import { chatEnabledFor } from '../config/chat.ts';
import { fleetAccounts } from '../fleet/accounts.ts';
import type { FleetAccount } from '../fleet/fleetSchema.ts';
import { collectRows } from '../inventory/rows.ts';
import { profileViews, sessionAccount, viewsBySession } from '../quota/view.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import {
  formatPlanLimits,
  humanizeUntil,
  planWindowLabel,
} from '../runtime/planLimits.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import type { MachineConfig, Session } from '../types.ts';

/**
 * Whether the account a session runs on can pay for the turn a letter asks of it.
 *
 * A letter to a session whose plan window is full was accepted and then sat there: the session could
 * not take a turn until the window reset, days later, while its sender believed the work had begun.
 * So a full window is a refusal, said at the moment of sending, with the sessions of the same project
 * that still have plan left.
 *
 * Only a window that covers the whole plan counts. A window scoped to one model stops only that
 * model, and a session is not tied to one; telling the scope from the session's model would be a
 * guess the letter is refused on. A window past its own reset is not full either: it describes an
 * interval that is over. A full window stays full until its reset — what was used is not given back
 * inside a window — so an old reading of 100 % is still a true one.
 *
 * Unknown is its own answer. A runtime that publishes no limits, an account nothing has measured, a
 * probe that failed: none of them is 0 % or 100 %, so the letter goes and the sender is told the limit
 * was not known.
 */
export type PlanStanding =
  | { kind: 'exhausted'; account: FleetAccount; resetsAt: string | null; window: string }
  | { kind: 'unknown'; account: FleetAccount | null; reason: string }
  | { kind: 'open'; account: FleetAccount };

/** The accounts of this machine's sessions, grouped the way `fleet` groups them. */
export interface LocalPlans {
  accountOf(session: string): FleetAccount | null;
}

export function localPlans(
  m: MachineConfig,
  sessions: readonly Session[],
  now = Date.now(),
): LocalPlans {
  // The same grouping as the `accounts` block — one account's windows are measured by whichever of
  // its sessions or profiles spoke last, not by the session the letter is for.
  const views = profileViews(m, sessions);
  const byProfile = viewsBySession(views, sessions, m);
  const rows = sessions
    .filter((s) => !s.archived)
    .map((s) => {
      const read = hasNativeRuntime(s) ? readManagedRuntimeStatus(m, s, now) : null;
      const plan = sessionAccount(read, byProfile.get(s.name));
      return {
        name: s.name,
        account: plan.account,
        costUsd: null,
        planLimits: plan.limits,
      };
    });
  const accounts = fleetAccounts(
    [{ machine: m.rcPrefix, sessions: rows }],
    now,
    views.map((view) => ({ machine: m.rcPrefix, view })),
  );
  return {
    accountOf: (session) =>
      accounts.find((account) => account.sessions.includes(`${m.rcPrefix}:${session}`)) ??
      null,
  };
}

/**
 * The standing of one account. `notBefore` is when the letter comes due: a letter timed past the
 * reset finds a fresh window, so it is not refused — the way to send for after the reset.
 */
export function planStanding(
  account: FleetAccount | null,
  notBefore: number | null,
  now = Date.now(),
): PlanStanding {
  if (account === null)
    return { kind: 'unknown', account, reason: 'no account is known for it' };
  const limits = account.limits;
  if (limits === null)
    return { kind: 'unknown', account, reason: 'nothing has measured it' };
  if (limits.answer === 'no-plan-limit') return { kind: 'open', account };
  if (limits.answer === 'unpublished')
    return { kind: 'unknown', account, reason: 'its runtime does not publish limits' };
  const due = Math.max(now, notBefore ?? now);
  const plan = limits.windows.filter(
    (window) =>
      window.scope === null &&
      (window.resetsAt === null || Date.parse(window.resetsAt) > now),
  );
  const full = plan
    .filter((window) => window.percent >= 100)
    .filter((window) => window.resetsAt === null || Date.parse(window.resetsAt) > due)
    // The window that frees last is the one the letter waits for.
    .sort(
      (a, b) =>
        (b.resetsAt === null ? Number.POSITIVE_INFINITY : Date.parse(b.resetsAt)) -
        (a.resetsAt === null ? Number.POSITIVE_INFINITY : Date.parse(a.resetsAt)),
    )[0];
  if (full !== undefined)
    return {
      kind: 'exhausted',
      account,
      resetsAt: full.resetsAt,
      window: planWindowLabel(full),
    };
  if (plan.length === 0)
    return {
      kind: 'unknown',
      account,
      reason:
        limits.error === null
          ? 'no current plan window is reported'
          : `the last read failed: ${limits.error}`,
    };
  return { kind: 'open', account };
}

const accountName = (account: FleetAccount): string =>
  account.provider === null ? account.label : `${account.label} (${account.provider})`;

/**
 * Whether this machine refuses a letter to a spent account: its own default
 * (`refuseLettersAtPlanLimit`, on unless turned off), unless the letter itself asked to be accepted.
 * A letter cannot ask to be refused where the machine accepts — the override only widens.
 */
export function refusesAtPlanLimit(
  m: Pick<MachineConfig, 'refuseLettersAtPlanLimit'>,
  despitePlanLimit: boolean,
): boolean {
  return m.refuseLettersAtPlanLimit && !despitePlanLimit;
}

/** What the sender is told when a letter to a spent account was accepted anyway. */
export function acceptedDespiteNote(
  name: string,
  standing: Extract<PlanStanding, { kind: 'exhausted' }>,
): string {
  const resets =
    standing.resetsAt === null ? 'no reset time reported' : `resets ${standing.resetsAt}`;
  return `'${name}' is on ${accountName(standing.account)}, at 100% of the ${standing.window} plan window (${resets}); accepted anyway — it waits until the session can take a turn`;
}

/** The sentence a sender reads beside an accepted letter when the limit was not known. */
export function unknownPlanNote(name: string, standing: PlanStanding): string | null {
  if (standing.kind !== 'unknown') return null;
  const whose = standing.account === null ? '' : ` ${accountName(standing.account)}`;
  return `plan limit of '${name}' is unknown — account${whose}: ${standing.reason}`;
}

/**
 * The refusal: whose account, which window, when it resets, and where the letter can go instead —
 * the sessions in the same directory on an account that is not full, with what it takes to reach
 * them. `timedHint` is offered only where a timed letter is possible (`--after` is local-only).
 */
export async function exhaustedRefusal(
  m: MachineConfig,
  sessions: readonly Session[],
  recipient: Session,
  standing: Extract<PlanStanding, { kind: 'exhausted' }>,
  plans: LocalPlans,
  opts: { timedHint: boolean; now?: number },
): Promise<string> {
  const now = opts.now ?? Date.now();
  const resets =
    standing.resetsAt === null
      ? 'with no reset time reported'
      : `until ${standing.resetsAt} (in ${humanizeUntil(Date.parse(standing.resetsAt) - now)})`;
  const lines = [
    `recipient '${recipient.name}' cannot take a turn: its account ${accountName(standing.account)} is at 100% of the ${standing.window} plan window ${resets} — plan ${formatPlanLimits(standing.account.limits, now)}. The letter was not accepted.`,
  ];
  const dir = recipient.dir.replace(/\/+$/, '');
  const siblings = sessions.filter(
    (s) =>
      s.name !== recipient.name &&
      !s.archived &&
      s.dir.replace(/\/+$/, '') === dir &&
      supportsManagedInput(s),
  );
  const candidates = siblings
    .map((s) => ({ s, standing: planStanding(plans.accountOf(s.name), null, now) }))
    .filter(
      (c) =>
        c.standing.kind !== 'exhausted' && c.standing.account?.id !== standing.account.id,
    )
    .sort(
      (a, b) => Number(b.standing.kind === 'open') - Number(a.standing.kind === 'open'),
    );
  if (candidates.length === 0) {
    lines.push(
      `  no other session of the same project (${dir}) is on an account with plan left`,
    );
  } else {
    // Only on the way to a refusal: a row costs a look at tmux, which an accepted letter never pays.
    const rows = new Map(
      (await collectRows(m)).map((row) => [row.session.name, row] as const),
    );
    lines.push(`  sessions of the same project (${dir}) on another account:`);
    for (const { s, standing: theirs } of candidates) {
      const address = `${m.rcPrefix}:${s.name}`;
      const row = rows.get(s.name);
      const running = row?.running === true;
      const chat = chatEnabledFor(s, m);
      const state = running
        ? (row?.state ?? 'running')
        : row?.sleeping
          ? 'sleeping'
          : 'stopped';
      const plan =
        theirs.account === null
          ? 'account unknown'
          : `${accountName(theirs.account)}, plan ${formatPlanLimits(theirs.account.limits, now)}`;
      const steps = [
        ...(running ? [] : [`stitchmux start ${address}`]),
        ...(chat ? [] : [`stitchmux chat on ${address}`]),
      ];
      lines.push(
        `    ${address} — ${plan} · ${state}, chat ${chat ? 'on' : 'off'}${steps.length === 0 ? '' : ` → ${steps.join(' && ')}`}`,
      );
    }
  }
  if (opts.timedHint && standing.resetsAt !== null) {
    const seconds = Math.ceil((Date.parse(standing.resetsAt) - now) / 1000) + 60;
    lines.push(`  or send it timed past the reset: --after ${seconds}`);
  }
  return lines.join('\n');
}
