import { basename, delimiter, dirname } from 'node:path';
import { processEnv } from '../env.ts';
import { SHIM_PATH } from '../util/env.ts';
import { PLATFORM } from '../util/home.ts';

/** Whether a terminal like this one finds `stitchmux` by its name. */
export const shimOnPath = (path: string = processEnv.PATH ?? ''): boolean =>
  path.split(delimiter).includes(dirname(SHIM_PATH));

/** What to run so that a terminal finds it. A person runs it: their shell's files are theirs. */
export function shimPathCommand(
  shell: string = basename(processEnv.SHELL ?? ''),
  platform: NodeJS.Platform = PLATFORM,
): string {
  if (shell === 'fish') return 'fish_add_path ~/.local/bin';
  const files: Partial<Record<string, string>> = {
    zsh: '~/.zshrc',
    bash: platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc',
  };
  const file = files[shell] ?? '~/.profile';
  return `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${file} && . ${file}`;
}
