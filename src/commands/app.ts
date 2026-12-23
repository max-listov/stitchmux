import {
  type DesktopStatus,
  desktopStatus,
  installDesktop,
  packagedSources,
  uninstallDesktop,
} from '../boot/desktop/install.ts';
import { printLine } from '../util/stdout.ts';
import { parseFlags } from './flags.ts';

/** `stitchmux app`: the optional macOS app — installed, looked at or removed, never required. */
export async function cmdApp(args: string[]): Promise<number> {
  const flags = parseFlags('app', args, [0, 1]);
  const action = flags.positionals[0] ?? 'status';
  const json = flags.bool('json');
  let status: DesktopStatus;
  if (action === 'install') {
    const sources = packagedSources();
    if (!json)
      console.log(
        'Compiling the app on this Mac. It takes a minute or two, longer on a busy one…',
      );
    status = await installDesktop(sources, { open: !flags.bool('no-open') });
  } else if (action === 'uninstall') status = await uninstallDesktop();
  else if (action === 'status') status = await desktopStatus();
  else
    throw new Error(
      `Unknown action '${action}': stitchmux app <install|status|uninstall>`,
    );
  if (json) await printLine(JSON.stringify(status));
  else console.log(describe(status));
  return 0;
}

function describe(status: DesktopStatus): string {
  if (!status.installed)
    return 'StitchMux Desktop is not installed. Install: stitchmux app install';
  return `StitchMux Desktop ${status.version}, ${status.running ? 'running' : 'not running'}: ${status.path}`;
}
