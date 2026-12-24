import { existsSync, mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { installBoot, uninstallBoot } from '../boot/install.ts';
import { ensureEmbeddedArtifacts } from '../boot/installedApp.ts';
import { shimOnPath, shimPathCommand } from '../boot/shellPath.ts';
import { RC_PREFIX_RE } from '../chat/identitySchema.ts';
import { machineConfigPath } from '../config/location.ts';
import { loadMachineConfig, scaffoldMachineConfig } from '../config/machine.ts';
import { LATEST_RELEASE_URL } from '../release/releaseFiles.ts';
import { ensureStitchwire } from '../release/stitchwire.ts';
import { atomicWrite } from '../util/atomic.ts';
import { IS_DEV } from '../util/env.ts';
import { PLATFORM } from '../util/home.ts';
import { parseFlags } from './flags.ts';

/** The name a machine gets when nobody gives one: its own, as far as a session name allows. */
export function machineName(host: string): string {
  const name = (host.split('.')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  return RC_PREFIX_RE.test(name) ? name : 'local';
}

/**
 * Why a re-install may not rename. A machine's rcPrefix is its NAME on the fleet: every session
 * registers its Remote Control identity from it, so changing it orphans running sessions from the
 * names they are addressed by. Install doubles as the repair command, and a repair that renames the
 * patient is not a repair — which is exactly why the installer could not be pointed at a broken
 * machine before. Pure so the rule is testable without touching a boot manager.
 */
export function renameRefusal(
  current: string,
  requested: string | undefined,
  force: boolean,
): string | null {
  if (requested === undefined || requested === current || force) return null;
  return (
    `this machine is already '${current}' — refusing to rename it to '${requested}'. ` +
    "rcPrefix is the machine's fleet identity; renaming it changes every session's Remote Control name. " +
    'Pass --force if that is genuinely what you want.'
  );
}

export async function cmdInstall(args: string[]): Promise<number> {
  const flags = parseFlags('install', args, [0, 1]);
  if (flags.bool('artifacts-only')) {
    console.log(await ensureEmbeddedArtifacts());
    return 0;
  }
  const cfg = machineConfigPath();
  const rc = flags.positionals[0];
  const releaseUrl = flags.str('release-url');
  if (rc !== undefined && !RC_PREFIX_RE.test(rc)) {
    console.log(
      `'${rc}' cannot name a machine: lowercase letters, digits and '-', e.g. laptop, dev`,
    );
    return 1;
  }
  try {
    if (!existsSync(cfg)) {
      const name = rc ?? machineName(hostname());
      // A machine installed from a release follows the releases; a checkout follows its own tree.
      const follows = releaseUrl ?? (IS_DEV ? undefined : LATEST_RELEASE_URL);
      const scaffolded = scaffoldMachineConfig(name);
      mkdirSync(dirname(cfg), { recursive: true });
      await atomicWrite(
        cfg,
        `${JSON.stringify(follows === undefined ? scaffolded : { ...scaffolded, releaseUrl: follows, autoUpdate: true }, null, 2)}\n`,
      );
      console.log(
        `this machine is '${name}' to the others; ${cfg}${follows === undefined ? '' : ', updates itself'}`,
      );
    } else if (rc !== undefined || releaseUrl !== undefined) {
      const current = loadMachineConfig();
      const refusal = renameRefusal(current.rcPrefix, rc, flags.bool('force'));
      if (refusal !== null) {
        console.log(refusal);
        return 1;
      }
      // Re-install over an EXISTING config: apply the passed flags (the rest is preserved), so
      // `install --release-url …` actually rewires self-update instead of being silently ignored.
      const updated = {
        ...current,
        ...(rc === undefined ? {} : { rcPrefix: rc }),
        ...(releaseUrl !== undefined ? { releaseUrl, autoUpdate: true } : {}),
      };
      await atomicWrite(cfg, `${JSON.stringify(updated, null, 2)}\n`);
      console.log(
        `updated ${cfg}${rc === undefined ? '' : ` (rcPrefix=${rc})`}${releaseUrl !== undefined ? `, autoUpdate→${releaseUrl}` : ''}`,
      );
    }
  } catch (e) {
    console.log(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const m = loadMachineConfig();
  console.log(
    `detected: claude=${m.claudeBin ?? 'none'} tmux=${m.tmuxBin ?? 'none'} projects=${m.projectsDir}`,
  );
  await installBoot(m, {
    force: flags.bool('force'),
    restartTmux: flags.bool('restart-tmux'),
  });
  // A checkout's machine is set up by its developer, StitchWire included.
  if (!IS_DEV) {
    console.log(await ensureStitchwire());
  }
  console.log(
    `install complete (${PLATFORM === 'darwin' ? 'launchd' : 'systemd'}). daemon running.`,
  );
  if (!IS_DEV && !shimOnPath())
    console.log(
      `this terminal does not find stitchmux by its name yet. Run:\n  ${shimPathCommand()}`,
    );
  return 0;
}

export async function cmdUninstall(): Promise<number> {
  const m = loadMachineConfig();
  await uninstallBoot(m);
  console.log('uninstalled. sessions file + jsonl history kept on disk.');
  return 0;
}
