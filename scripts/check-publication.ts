#!/usr/bin/env bun
/**
 * What must not be published: DevKit's `owner-leaks` and any language but English over every text
 * file, and this project's own rules (`publication-privacy.ts`) over Markdown, or over the staged
 * additions of every file type.
 *
 * A checkout may name a private dictionary, a file outside this repository, in Git's
 * `stitchmux.privateNames`; its words are then forbidden too. Findings name the file, the line and
 * the rule and never repeat the protected text.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  scanLanguage,
  scanPublicationPatch,
  scanPublicationText,
} from './publication-privacy.ts';

const DEVKIT = resolve(import.meta.dir, '..', 'node_modules', '.bin', 'devkit');
const OwnerLeaks = z.object({
  checkedFiles: z.number(),
  privatePatternCount: z.number(),
  findings: z.array(z.object({ file: z.string(), line: z.number(), kind: z.string() })),
});

function git(args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0)
    throw new Error('Publication guard could not read Git state');
  return result.stdout.toString();
}

/** Every path is relative to `root`; `paths` narrows the scan, without it Git lists the files. */
function ownerLeaks(root: string, paths: string[], dictionary: string | null) {
  const run = Bun.spawnSync(
    [
      DEVKIT,
      'quality',
      'owner-leaks',
      '--root',
      root,
      '--json',
      ...(dictionary === null ? [] : ['--private-names', dictionary]),
      ...paths,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  // 1 is a list of findings; any other failure has checked nothing.
  if (run.exitCode !== 0 && run.exitCode !== 1)
    throw new Error(`DevKit owner-leaks did not run: ${run.stderr.toString().trim()}`);
  return OwnerLeaks.parse(JSON.parse(run.stdout.toString()));
}

function privateNames(): string | null {
  const read = Bun.spawnSync(
    ['git', 'config', '--path', '--get', 'stitchmux.privateNames'],
    {
      stdout: 'pipe',
      stderr: 'ignore',
    },
  );
  return read.exitCode === 0 ? read.stdout.toString().trim() : null;
}

function checkPublication(staged: boolean): number {
  const paths = (
    staged
      ? git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
      : git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
  )
    .split('\0')
    .filter(Boolean);
  let count = 0;
  const report = (path: string, line: number, rule: string) => {
    console.error(`${path}:${line}: publication privacy: ${rule}`);
    count++;
  };
  let scanned = 0;
  for (const path of new Set(paths)) {
    if (!staged && !existsSync(path)) continue;
    const text = staged
      ? git(['diff', '--cached', '--no-ext-diff', '--unified=0', '--', path])
      : readFileSync(path, 'utf8');
    if (!staged && text.includes('\0')) continue;
    const scan = staged
      ? scanPublicationPatch
      : path.endsWith('.md')
        ? scanPublicationText
        : scanLanguage;
    const findings = scan(text);
    scanned++;
    for (const finding of findings) report(path, finding.line, finding.rule);
  }

  let owner = { checkedFiles: 0, privatePatternCount: 0 };
  if (!staged) {
    const leaks = ownerLeaks(process.cwd(), [], privateNames());
    for (const found of leaks.findings) report(found.file, found.line, found.kind);
    owner = leaks;
  } else if (paths.length > 0) {
    // The reviewed bytes are the index, which may differ from the files on disk.
    const copy = mkdtempSync(join(tmpdir(), 'stitchmux-staged-'));
    try {
      git(['checkout-index', `--prefix=${copy}/`, '--', ...paths]);
      const leaks = ownerLeaks(copy, ['.'], privateNames());
      for (const found of leaks.findings) report(found.file, found.line, found.kind);
      owner = leaks;
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }
  console.log(
    `Publication privacy: ${scanned} ${staged ? 'staged files' : 'text files'}, ${owner.checkedFiles} files for owner leaks${owner.privatePatternCount > 0 ? ` and ${owner.privatePatternCount} private names` : ''}, ${count} findings`,
  );
  return count === 0 ? 0 : 1;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--staged'))
    throw new Error('Usage: check-publication.ts [--staged]');
  process.exitCode = checkPublication(args[0] === '--staged');
}
