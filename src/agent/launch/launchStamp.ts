import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { chatEnabledFor } from '../../config/chat.ts';
import { readEnvOverlayKeysSafe } from '../../runtime/envOverlay.ts';
import { hasNativeRuntime } from '../../runtime/modes.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { runningBundlePath } from '../../util/env.ts';
import { VERSION } from '../../util/version.ts';
import { providerFor } from '../index.ts';
import { envInput, type LaunchInput } from './launchInputs.ts';
import type { LaunchStamp } from './launchStampSchema.ts';

export interface RuntimeBundleInfo {
  readonly digest: string;
  readonly mtimeMs: number;
}

const sha = (s: string): string =>
  createHash('sha256').update(s).digest('hex').slice(0, 16);

let cachedBundlePath: string | null = null;
let cachedBundleStamp = '';
let cachedBundleInfo: RuntimeBundleInfo | null = null;

/**
 * Short SHA-256 digest and mtime of the installed `stitchmux.js` bundle on disk, cached by
 * `(path, size, mtimeMs)` so inventory reads stay O(1) across sessions and immediately observe
 * atomic bundle replacements from a development install or `stitchmux update`. Returns `null` outside an
 * on-disk bundle (live TypeScript source or single-file compiled binary).
 */
export function currentRuntimeBundleInfo(
  bundlePath: string | null = runningBundlePath(),
): RuntimeBundleInfo | null {
  if (bundlePath === null) return null;
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(bundlePath);
  } catch {
    return null;
  }
  const stamp = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  if (
    cachedBundlePath === bundlePath &&
    cachedBundleStamp === stamp &&
    cachedBundleInfo !== null
  ) {
    return cachedBundleInfo;
  }
  try {
    const digest = createHash('sha256')
      .update(readFileSync(bundlePath))
      .digest('hex')
      .slice(0, 16);
    const info: RuntimeBundleInfo = { digest, mtimeMs: stat.mtimeMs };
    cachedBundlePath = bundlePath;
    cachedBundleStamp = stamp;
    cachedBundleInfo = info;
    return info;
  } catch {
    return null;
  }
}

/**
 * Everything a launch reads that argv does not carry: the provider's own external files, plus the
 * environment the SUPERVISOR contributes. The env half is core-owned rather than provider-owned
 * because it comes from the supervisor's runtime loading the session directory's `.env`, which
 * happens identically whatever agent is being launched.
 */
export function launchInputsFor(s: Session, m: MachineConfig): LaunchInput[] {
  return [...providerFor(s).launchInputs(s, m), envInput(s)];
}

const digestMap = (inputs: readonly LaunchInput[]): Record<string, string | null> =>
  Object.fromEntries(inputs.map((i) => [i.reason, i.digest]));

/**
 * Compute the stamp a launch RIGHT NOW would produce. Pure with respect to the machine/session
 * records, so `_run` (writing it) and `list` (checking it) can never disagree about the recipe.
 *
 * Two normalizations, both load-bearing:
 *  - `historyPresent` is pinned, because the flag pair only differs on a session's very first start;
 *  - the conversation uuid is replaced by a placeholder wherever it appears, because Claude re-pins
 *    it whenever a conversation forks. Without this the first fork would mark a session "stale"
 *    although nothing about its configuration changed.
 * Everything else in argv — binary, prompt text, settings blob, mode, flags — IS the policy we want
 * to compare, which is why the hash is taken over the very argv the session is spawned with rather
 * than over a hand-picked list that could drift from it.
 */
export function computeStamp(
  s: Session,
  m: MachineConfig,
  cli: string,
  bundleInfo: RuntimeBundleInfo | null = currentRuntimeBundleInfo(),
): Omit<LaunchStamp, 'ts'> {
  const argv = providerFor(s).buildArgv(s, m, cli, true);
  const normalized = argv.map((a) => a.split(s.uuid).join('<uuid>'));
  return {
    version: VERSION,
    hash: sha(JSON.stringify(normalized)),
    // Deliberately NOT in the hash: argv is the recipe, and a secret must never be an argument. The
    // launch nevertheless hands the session capabilities through the environment, and those are the
    // one part of the recipe the hash cannot see — so they are recorded beside it, by NAME only.
    envKeys: [
      ...new Set([
        ...providerFor(s).launchEnvKeys(m),
        ...(s.delegation === undefined ? readEnvOverlayKeysSafe(m, s) : []),
      ]),
    ].sort(),
    // The three layers argv cannot see. Hashed, never stored in full: a rule set is somebody's
    // private text and an MCP table holds credentials, so the stamp keeps a fingerprint and nothing
    // that could be read back out of it.
    inputs: digestMap(launchInputsFor(s, m)),
    dir: s.dir,
    runtimeBundle: hasNativeRuntime(s) && bundleInfo !== null ? bundleInfo.digest : null,
    permissionMode: s.permissionMode ?? m.permissionMode,
    chatEnabled: chatEnabledFor(s, m),
    promptModules: [...s.promptModules].sort(),
    ...(s.launchRecipe === undefined ? {} : { launchRecipe: s.launchRecipe }),
    ...(s.modelSelection === undefined ? {} : { modelSelection: s.modelSelection }),
    ...(s.applicationPolicy === undefined
      ? {}
      : { applicationPolicy: s.applicationPolicy }),
  };
}

/**
 * The RESTART answer for one row, and why it could not be given.
 *
 * A recipe that cannot be built right now — its runtime's executable is not resolvable for this
 * reader — is neither "up to date" nor "stale": it is unmeasured, and says so with its cause. It
 * stays on its own row: one runtime this reader cannot resolve must not take every other row down.
 */
export function launchStaleReasons(
  stamp: LaunchStamp | null,
  s: Session,
  m: MachineConfig,
  cli: string,
  bundleInfo: RuntimeBundleInfo | null = currentRuntimeBundleInfo(),
): { reasons: string[]; unknown: string | null } {
  let now: Omit<LaunchStamp, 'ts'>;
  try {
    now = computeStamp(s, m, cli, bundleInfo);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return {
      reasons: [],
      unknown: `launch recipe cannot be built: ${cause}`.slice(0, 200),
    };
  }
  return {
    reasons: staleReasons(stamp, now, { bundleMtimeMs: bundleInfo?.mtimeMs ?? null }),
    unknown: null,
  };
}

/**
 * What changed since this session started, in words a human can act on. Empty = up to date.
 * A MISSING stamp yields empty too: "we don't know" must never be displayed as "stale", or the
 * first upgrade of stitchmux itself would paint the whole fleet red for no reason.
 */
export function staleReasons(
  stamp: LaunchStamp | null,
  now: Omit<LaunchStamp, 'ts'>,
  options?: { readonly bundleMtimeMs?: number | null },
): string[] {
  if (stamp === null) return [];
  const out: string[] = [];
  // NOTE what is NOT compared: `version`. It was, and it did exactly what the paragraph above warns
  // against — a release touching only the daemon flagged 22 of 23 sessions, and re-launching any of
  // them would have produced a byte-identical recipe (measured: same hash, different version).
  // Nothing a restart could change escapes the checks below: the prompt, the hooks and statusline
  // (`--settings` is inline JSON in argv, not a path), the mode and every flag all live in the
  // hashed argv, while hooks themselves resolve the binary when they RUN, so a running session picks
  // up new supervisor code without restarting. A column that cries wolf across the whole fleet is
  // worse than no column: the real `chat`/`mode`/`config` drowns in it. `version` stays in the stamp
  // as diagnostics — "what was this launched on" — just not as a reason to act.
  // What the launch injects through the ENVIRONMENT — the identity pin, the chat capability. Not in
  // argv on purpose (a secret is not an argument), so the hash below cannot see it. A session started
  // before a capability existed keeps working and silently cannot use it; naming it here is what turns
  // that into something readable instead of something discovered by hitting a refusal.
  // `null` is unknown, never stale: a stamp written before this field existed says nothing about it.
  const envKeys = (xs: readonly string[] | null): string | null =>
    xs === null ? null : JSON.stringify([...xs].sort());
  const before = envKeys(stamp.envKeys);
  if (before !== null && before !== envKeys(now.envKeys)) out.push('env');
  // The layers outside argv: the global rule set, the MCP configuration, the env files mixed in by
  // the supervisor's runtime. Each carries its own word, because "restart to pick up the new rules"
  // and "restart to pick up the new MCP server" are different sentences to a person deciding whether
  // to bounce a session that is in the middle of something.
  //
  // A whole `inputs` map that is null is a stamp written before this existed: unknown, never stale.
  // A single entry that is null is different and load-bearing — it says the input is genuinely
  // absent here, and "absent then, present now" is exactly the change worth reporting.
  if (stamp.inputs !== null) {
    for (const reason of [
      ...new Set([...Object.keys(stamp.inputs), ...Object.keys(now.inputs ?? {})]),
    ].sort()) {
      if (stamp.inputs[reason] !== now.inputs?.[reason] && !out.includes(reason))
        out.push(reason);
    }
  }
  // Where a restart would put it. A moved checkout leaves the session registered on a path that may
  // still EXIST — a parent folder that kept the old name is the case that hides — so the honest
  // signal is that the declared directory differs from the one this session was launched in, not
  // that some path is missing.
  if (stamp.dir !== null && stamp.dir !== now.dir) out.push('dir');
  // Resident native owners execute the installed `stitchmux.js` bundle in-memory, so replacing the
  // bundle during a development install or `stitchmux update` only reaches them on restart. Interactive TUI
  // sessions keep `now.runtimeBundle === null` because their hooks re-resolve the binary per call.
  if (now.runtimeBundle !== undefined && now.runtimeBundle !== null) {
    const priorBundle = stamp.runtimeBundle ?? null;
    if (priorBundle !== null) {
      if (priorBundle !== now.runtimeBundle) out.push('runtime-bundle');
    } else if (
      stamp.version !== now.version ||
      (options?.bundleMtimeMs !== undefined &&
        options.bundleMtimeMs !== null &&
        stamp.ts < options.bundleMtimeMs)
    ) {
      out.push('runtime-bundle');
    }
  }
  if (stamp.chatEnabled !== now.chatEnabled) out.push('chat');
  if (stamp.permissionMode !== now.permissionMode) out.push('mode');
  // Sorted on BOTH sides, not just when written: a stamp on disk may predate the sorting, and
  // "the same modules in a different order" is not a change anyone should be asked to act on.
  const mods = (xs: readonly string[]): string => JSON.stringify([...xs].sort());
  if (mods(stamp.promptModules) !== mods(now.promptModules)) out.push('modules');
  if (
    stamp.launchRecipe !== undefined &&
    stableRecipe(stamp.launchRecipe) !== stableRecipe(now.launchRecipe)
  )
    out.push('recipe');
  if (
    JSON.stringify(stamp.applicationPolicy ?? null) !==
    JSON.stringify(now.applicationPolicy ?? null)
  )
    out.push('policy');
  // Anything else the launch recipe covers — a reworded prompt, ownerLang, extraFlags. Reported only
  // when nothing more specific explains it, so the message stays as precise as the evidence allows.
  if (out.length === 0 && stamp.hash !== now.hash) out.push('config');
  return out;
}

const stableRecipe = (recipe: LaunchStamp['launchRecipe']): string =>
  JSON.stringify(recipe ?? null);
