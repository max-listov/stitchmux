import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PRODUCT_INSTALLER_EXIT, type ProductInstallReport } from 'stitchkit/products';
import { ensureNativeBackend } from '../boot/nativeBackendInstall.ts';
import { shimOnPath, shimPathCommand } from '../boot/shellPath.ts';
import { machineConfigPath } from '../config/location.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { InstallRefusal, installBundle } from '../release/installBundle.ts';
import { restartDaemon, runningDaemon } from '../release/restartDaemon.ts';
import { SHIM_PATH } from '../util/env.ts';
import { PLATFORM } from '../util/home.ts';
import { printLine } from '../util/stdout.ts';
import { daemonState } from './doctorChecks.ts';

const say = (line: string): boolean =>
  process.stderr.write(`stitchmux-install: ${line}\n`);

/**
 * The second half of `install.sh`: it proved this bundle and started it to install itself.
 * Internal: `_install <bundle> <version> [--json]`.
 *
 * The last line of stdout is the report with `--json`, the last line of stderr the reason of a
 * failure, and the exit code one of the contract's.
 */
export async function cmdInstallRelease(args: string[]): Promise<number> {
  const [candidate, version, ...rest] = args;
  if (candidate === undefined || version === undefined)
    return fail(new InstallRefusal('_install is started by install.sh'));

  const stopped = new AbortController();
  let interrupted: number | null = null;
  const stop = (code: number) => () => {
    interrupted ??= code;
    stopped.abort(new Error('the installation was interrupted'));
  };
  const [onInt, onTerm] = [stop(130), stop(143)];
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const machine = existsSync(machineConfigPath()) ? loadMachineConfig() : null;
    // The lock records its owner through the backend this program finds beside itself.
    await ensureNativeBackend(undefined, join(dirname(dirname(candidate)), 'native'));

    const installed = await installBundle({ candidate, version, signal: stopped.signal });
    if (machine !== null) {
      const { state } = await daemonState(PLATFORM, machine.bootLabel);
      const running = runningDaemon(machine);
      const isStale =
        installed.action !== 'noop' || (running !== null && running !== version);
      if (isStale && (state === 'active' || running !== null)) {
        say('restarting the daemon; sessions keep running');
        await restartDaemon(machine, version);
      }
    }

    const report = {
      tool: 'stitchmux',
      ...installed,
      path: SHIM_PATH,
      configured: machine !== null,
    } satisfies ProductInstallReport;
    if (rest.includes('--json')) await printLine(JSON.stringify(report));
    else {
      say(
        installed.action === 'noop'
          ? `StitchMux ${version} is already installed; nothing changed`
          : `StitchMux ${version} is installed: ${SHIM_PATH}`,
      );
      const command = shimOnPath() ? 'stitchmux' : '~/.local/bin/stitchmux';
      if (!report.configured)
        say(`next: ${command} install — names this machine and starts the daemon`);
      else if (!shimOnPath())
        say(`this terminal does not find stitchmux; to fix it: ${shimPathCommand()}`);
    }
    return PRODUCT_INSTALLER_EXIT.done;
  } catch (error) {
    return interrupted ?? fail(error);
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
  }
}

function fail(error: unknown): number {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  return error instanceof InstallRefusal
    ? PRODUCT_INSTALLER_EXIT.refused
    : PRODUCT_INSTALLER_EXIT.failed;
}
