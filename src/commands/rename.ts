import { forwardIfRemote } from '../fleet/forward.ts';
import { renameRegisteredSession } from '../session/rename.ts';
import { printLine } from '../util/stdout.ts';
import { parseFlags } from './flags.ts';
import { refusesSelf } from './guard.ts';

/**
 * `stitchmux rename <old-name> <new-name>` — rename a registered session without losing its
 * directory, profile/`envFile`, conversation UUID/history, chat settings, or pinned state.
 * Unlike `stitchmux rm` (which removes the registration while intentionally leaving provider
 * `.jsonl` history on disk), `rename` keeps the session registered under the new name and RC
 * identity (`<rcPrefix>-<new-name>`).
 */
export async function cmdRename(args: string[]): Promise<number> {
  const parsed = parseFlags('rename', args, [2, 2]);
  const [target, newName] = parsed.positionals;
  if (!target || !newName) {
    console.error('usage: stitchmux rename <old-name> <new-name> [--json] [--force]');
    return 1;
  }
  const force = parsed.bool('force');
  const json = parsed.bool('json');
  const fwdArgs = [newName, ...(json ? ['--json'] : []), ...(force ? ['--force'] : [])];
  const fwd = await forwardIfRemote(target, 'rename', fwdArgs);
  if (fwd.done) return fwd.code;
  const { m, session: oldName } = fwd;

  if (refusesSelf('rename', oldName, force)) return 1;

  try {
    const result = await renameRegisteredSession(m, oldName, newName);
    if (json) {
      await printLine(
        JSON.stringify({
          machine: m.rcPrefix,
          from: result.previous.name,
          to: result.renamed.name,
          rc: `${m.rcPrefix}-${result.renamed.name}`,
          uuid: result.renamed.uuid,
          dir: result.renamed.dir,
          restarted: result.restarted,
        }),
      );
    } else {
      await printLine(
        `renamed ${result.previous.name} → ${result.renamed.name} (rc: ${m.rcPrefix}-${result.renamed.name}${result.restarted ? ', restarted' : ''})`,
      );
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`rename: ${message}`);
    return 1;
  }
}
