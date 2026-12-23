import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { ReleaseContentDeclarationSchema } from 'stitchdevkit/release/artifacts';
import { validateStitchmuxChangelog } from '../scripts/release-notes.ts';
import { compareSemver } from '../src/util/version.ts';

// The changelog is the release notes: CI publishes a version's section as its GitHub Release, and
// `bun run release` rolls `[Unreleased]` into it. Three shapes broke it once without any check
// noticing — a version section above `[Unreleased]`, a failed tag's section renamed away to the
// next version, and a heading with a hyphen instead of the dash the extractor reads.

const ROOT = join(import.meta.dir, '..');
const text = await Bun.file(join(ROOT, 'CHANGELOG.md')).text();
const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? '');
const VERSION_HEADING = /^\[(\d+)\.(\d+)\.(\d+)\] — \d{4}-\d{2}-\d{2}$/;

const versionOf = (heading: string) => {
  const match = VERSION_HEADING.exec(heading);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};
const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i++)
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

function unreleasedBody(markdown: string): string {
  const marker = '## [Unreleased]';
  const start = markdown.indexOf(marker);
  if (start === -1) return '';
  const after = start + marker.length;
  const next = markdown.indexOf('\n## [', after);
  return (next === -1 ? markdown.slice(after) : markdown.slice(after, next)).trim();
}

test('[Unreleased] comes first, and every other section is `[X.Y.Z] — YYYY-MM-DD`', () => {
  expect(headings[0]).toBe('[Unreleased]');
  expect(headings.slice(1).filter((heading) => versionOf(heading) === null)).toEqual([]);
});

test('versions run strictly from newest to oldest', () => {
  const versions = headings.slice(1).map((heading) => versionOf(heading) ?? [0, 0, 0]);
  const outOfOrder = versions
    .map((version, i) => [headings[i + 1], version] as const)
    .filter(([, version], i) => i > 0 && !newer(versions[i - 1] ?? [], version))
    .map(([heading]) => heading);
  expect(outOfOrder).toEqual([]);
});

test('non-empty [Unreleased] and releases from 0.103.0 onward satisfy Keep a Changelog 2.0.0', async () => {
  if (unreleasedBody(text) !== '') {
    const unreleased = await validateStitchmuxChangelog({
      root: ROOT,
      version: 'Unreleased',
      requireDate: false,
    });
    expect(unreleased.errors).toEqual([]);
    expect(unreleased.warnings).toEqual([]);
    expect(unreleased.ok).toBe(true);
    expect(unreleased.summary).not.toBeNull();
  }
  const latestMatch = headings[1]?.match(/^\[(\d+\.\d+\.\d+)\]/);
  const latestVersion = latestMatch?.[1];
  if (latestVersion !== undefined && compareSemver(latestVersion, '0.103.0') >= 0) {
    const latest = await validateStitchmuxChangelog({
      root: ROOT,
      version: latestVersion,
      requireDate: true,
    });
    expect(latest.errors).toEqual([]);
    expect(latest.warnings).toEqual([]);
    expect(latest.ok).toBe(true);
  }
});

test('package.json releaseUnits satisfy StitchDevKit ReleaseContentDeclarationSchema', async () => {
  const pkg = await Bun.file(join(ROOT, 'package.json')).json();
  const parsed = ReleaseContentDeclarationSchema.parse({ units: pkg.releaseUnits });
  expect(parsed.units).toHaveLength(1);
  expect(parsed.units[0]).toMatchObject({
    id: 'stitchmux',
    kind: 'package',
    manifest: 'package.json',
    tagPrefix: 'v',
    changelog: 'CHANGELOG.md',
    zeroMajorBreaking: 'minor',
  });
});

const tags = Bun.spawnSync(['git', 'tag', '--list', 'v*'], { cwd: ROOT })
  .stdout.toString()
  .split('\n')
  .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));

// A checkout without tags (a shallow CI clone) has nothing to compare against.
test.skipIf(tags.length === 0)('every release tag has its own section', () => {
  const sections = new Set(
    headings.map((heading) => heading.match(/^\[([^\]]+)\]/)?.[1]),
  );
  expect(tags.filter((tag) => !sections.has(tag.slice(1)))).toEqual([]);
});
