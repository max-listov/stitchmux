import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

function sourceArchiveSpec(
  outputDirectory: string,
  version: string,
): { readonly archive: string; readonly argv: readonly [string, ...string[]] } {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid source package version');
  const root = resolve(import.meta.dir, '..');
  mkdirSync(outputDirectory, { recursive: true });
  const archive = join(outputDirectory, `stitchmux-${version}.tgz`);
  return {
    archive,
    argv: [
      'git',
      '-C',
      root,
      'archive',
      '--format=tar.gz',
      '--prefix=package/',
      `--output=${archive}`,
      'HEAD',
    ],
  };
}

/** Deterministic archive of the exact release commit, including the native implementation. */
export function packageSource(outputDirectory: string, version: string): string {
  const { archive, argv } = sourceArchiveSpec(outputDirectory, version);
  const result = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw Error(result.stderr.toString());
  return archive;
}

/** Asynchronous variant so CI asset builds can pack source concurrently with other bundles. */
export async function packageSourceAsync(
  outputDirectory: string,
  version: string,
): Promise<string> {
  const { archive, argv } = sourceArchiveSpec(outputDirectory, version);
  const proc = Bun.spawn([...argv], { stdout: 'ignore', stderr: 'pipe' });
  const [stderr, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw Error(stderr);
  return archive;
}

if (import.meta.main) {
  const [outputDirectory, version] = Bun.argv.slice(2);
  if (!outputDirectory || !version)
    throw Error('package-source <output-directory> <version>');
  console.log(packageSource(resolve(outputDirectory), version));
}
