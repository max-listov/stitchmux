import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';

const HERE = import.meta.dir;
const PROGRAM = '@PROGRAM@';

/** `install.sh`: the shell that finds Bun, and `main.ts` with everything it imports inside it. */
export async function buildInstaller(path: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [join(HERE, 'main.ts')],
    target: 'bun',
    minify: true,
  });
  const [program] = built.outputs;
  if (!built.success || program === undefined)
    throw new AggregateError(built.logs, 'install.sh');
  const text = (await program.text()).trim();
  if (text.includes('__STITCHMUX_INSTALLER__'))
    throw new Error('install.sh: the program ends it');
  const shell = await readFile(join(HERE, 'install.sh'), 'utf8');
  // A function: `$&` in the program is not a pattern of the replacement.
  await writeFileAtomic(
    path,
    shell.replace(PROGRAM, () => text),
    { mode: 0o755 },
  );
}
