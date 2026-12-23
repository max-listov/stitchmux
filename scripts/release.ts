#!/usr/bin/env bun

// DEV release tooling — runs ONLY from the source checkout (package.json scripts). This is
// NOT part of the `stitchmux` tool that ships to the fleet: clients have a bundle, no repo, no
// package.json, so they can never build or publish a release.
//
//   bun run release X.Y.Z "notes"  → git CEREMONY (the only human release entrypoint):
//                                    clean-tree guard → bun run check → bump package.json
//                                    → CHANGELOG section → commit "X.Y.Z: notes" → tag
//                                    vX.Y.Z → push. Publishing happens in CI off the tag —
//                                    there is NO local publish path (tag ↔ code ↔ assets
//                                    stay one atomic story; see .github/workflows/ci.yml).
//   bun scripts/release.ts --commit X.Y.Z "notes" → guards → bump + CHANGELOG → local commit
//   bun scripts/release.ts --tag X.Y.Z   → HEAD declares X.Y.Z → tag vX.Y.Z → push (pre-push gate)
//                                    The two halves of the ceremony, for a conductor that runs
//                                    the check between them and reports each step as it goes.
//   bun run stage                 → build bundle → the cache's staged/ (local `stitchmux update` test)
//   bun scripts/release.ts --ci-assets → the sealed release set (CI release job only)
//   bun scripts/release.ts --release-notes OUT X.Y.Z TAG REPO [ASSETS_DIR] → build validated GitHub Release notes

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePublicChangelogSection } from 'stitchdevkit/release/artifacts';
import { assertChangelogRelativeLinksExist } from 'stitchdevkit/release/library';
import { ProductReleaseManifestSchema } from 'stitchkit/products';
import { RELEASES_DIR, STAGED_BUNDLE } from '../src/config/paths.ts';
import { processEnv } from '../src/env.ts';
import { cacheBusted, LATEST_RELEASE_URL } from '../src/release/releaseFiles.ts';
import { BUNDLE_ASSET } from '../src/release/releaseSet.ts';
import { compareSemver, VERSION } from '../src/util/version.ts';
import { buildCodexRuntimeReader } from './build-codex-runtime-reader.ts';
import { buildMonitoringReader } from './build-monitoring-reader.ts';
import { buildBundle } from './bundle.ts';
import { rollChangelogText } from './changelog.ts';
import { buildInstaller } from './installer/build.ts';
import { sealReleaseSet } from './installer/releaseSet.ts';
import { packageClient } from './package-client.ts';
import { packageSourceAsync } from './package-source.ts';
import {
  buildStitchmuxReleaseNotes,
  formatChangelogFindings,
  validateStitchmuxChangelog,
} from './release-notes.ts';
import { settleNamedTasks } from './settle-tasks.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_JSON = join(ROOT, 'package.json');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');

function sha256(path: string): { bytes: number; hex: string } {
  const buf = readFileSync(path);
  return {
    bytes: buf.length,
    hex: new Bun.CryptoHasher('sha256').update(buf).digest('hex'),
  };
}

/** The folder of a release: every file its manifest lists, and nothing else. */
const RELEASE_SET = 'set';

/** The version published as latest; null when nothing is, or when it is older than release sets. */
async function publishedVersion(): Promise<string | null> {
  const answer = await fetch(cacheBusted(LATEST_RELEASE_URL, Date.now()));
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`${LATEST_RELEASE_URL} answers HTTP ${answer.status}`);
  return ProductReleaseManifestSchema.parse(await answer.json()).version;
}

async function git(
  argv: string[],
  capture = false,
): Promise<{ ok: boolean; out: string }> {
  const proc = Bun.spawn(['git', '-C', ROOT, ...argv], {
    stdout: capture ? 'pipe' : 'inherit',
    stderr: capture ? 'pipe' : 'inherit',
  });
  const out = capture ? (await new Response(proc.stdout).text()).trim() : '';
  return { ok: (await proc.exited) === 0, out };
}

async function doStage(): Promise<number> {
  if (!(await buildBundle(STAGED_BUNDLE))) return fail('build failed');
  console.log(`staged v${VERSION} → ${STAGED_BUNDLE}`);
  console.log('apply locally: stitchmux update');
  return 0;
}

export interface CiAssetsDependencies {
  readonly buildBundle: (outputPath: string) => Promise<boolean>;
  readonly buildInstaller: (outputPath: string) => Promise<void>;
  readonly sealReleaseSet: typeof sealReleaseSet;
  readonly publishedVersion: typeof publishedVersion;
  readonly buildMonitoringReader: (outputDirectory: string) => Promise<void>;
  readonly buildCodexRuntimeReader: (outputDirectory: string) => Promise<void>;
  readonly packageClient: (outputDirectory: string) => Promise<unknown>;
  readonly packageSource: (outputDirectory: string, version: string) => Promise<string>;
}

/**
 * Build all independent CI release assets concurrently, settling every sibling task before
 * reporting a failure, then seal them: the list a release is signed over names every file.
 */
export async function buildCiAssets(input: {
  readonly version: string;
  readonly signingKey: string;
  readonly outputDirectory: string;
  readonly deps?: Partial<CiAssetsDependencies>;
}): Promise<void> {
  if (input.signingKey === '') {
    throw new Error(
      '--ci-assets needs STITCHMUX_RELEASE_SIGNING_KEY: an unsigned release is refused by the fleet',
    );
  }
  const deps: CiAssetsDependencies = {
    buildBundle: input.deps?.buildBundle ?? buildBundle,
    buildInstaller: input.deps?.buildInstaller ?? buildInstaller,
    sealReleaseSet: input.deps?.sealReleaseSet ?? sealReleaseSet,
    publishedVersion: input.deps?.publishedVersion ?? publishedVersion,
    buildMonitoringReader: input.deps?.buildMonitoringReader ?? buildMonitoringReader,
    buildCodexRuntimeReader:
      input.deps?.buildCodexRuntimeReader ?? buildCodexRuntimeReader,
    packageClient: input.deps?.packageClient ?? packageClient,
    packageSource: input.deps?.packageSource ?? packageSourceAsync,
  };
  // The fleet takes what is latest, so a version below it would be offered to nobody.
  const published = await deps.publishedVersion();
  if (published !== null && compareSemver(input.version, published) <= 0)
    throw new Error(`v${published} is already published, v${input.version} is not newer`);
  // A file left by an earlier build would be listed as a file of this release.
  const set = join(input.outputDirectory, RELEASE_SET);
  rmSync(set, { recursive: true, force: true });
  mkdirSync(set, { recursive: true });

  await settleNamedTasks('CI asset build failed', [
    [
      'bundle',
      (async () => {
        if (!(await deps.buildBundle(join(set, BUNDLE_ASSET))))
          throw new Error('build failed');
      })(),
    ],
    ['installer', deps.buildInstaller(join(set, 'install.sh'))],
    ['monitoring-reader', deps.buildMonitoringReader(set)],
    ['codex-runtime-reader', deps.buildCodexRuntimeReader(set)],
    ['control-client', deps.packageClient(set)],
    ['source-archive', deps.packageSource(set, input.version)],
  ]);
  await deps.sealReleaseSet({
    folder: set,
    version: input.version,
    signingKey: input.signingKey,
  });
}

/** Build CI's fleet assets and npm candidate from the tagged checkout.
 * The workflow installs the exact SDK archive before publishing it and opening the GitHub release. */
async function doCiAssets(): Promise<number> {
  try {
    await buildCiAssets({
      version: VERSION,
      signingKey: processEnv.STITCHMUX_RELEASE_SIGNING_KEY ?? '',
      outputDirectory: RELEASES_DIR,
    });
    const { hex } = sha256(join(RELEASES_DIR, RELEASE_SET, BUNDLE_ASSET));
    console.log(
      `assets ready: ${join(RELEASES_DIR, RELEASE_SET)} (bundle sha256 ${hex.slice(0, 12)}…)`,
    );
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function rollChangelog(version: string, notes: string, today: string): string | null {
  return rollChangelogText(readFileSync(CHANGELOG, 'utf8'), version, notes, today);
}

/** A release is cut from a clean main whose tag does not exist yet; null when it may proceed. */
async function releasableTree(version: string): Promise<string | null> {
  if (!/^\d+\.\d+\.\d+$/.test(version))
    return `bad version '${version}' (expected X.Y.Z)`;
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], true)).out;
  if (branch !== 'main' && branch !== 'master')
    return `releases cut from main only (on '${branch}')`;
  const dirty = (await git(['status', '--porcelain'], true)).out;
  if (dirty !== '') return `working tree is dirty — commit or stash first:\n${dirty}`;
  if (
    (await git(['rev-parse', '--verify', '--quiet', `refs/tags/v${version}`], true)).ok
  ) {
    return `tag v${version} already exists — releases are immutable`;
  }
  return null;
}

async function gate(): Promise<boolean> {
  console.log('pre-gate: bun run check …');
  const check = Bun.spawn(['bun', 'run', 'check'], {
    cwd: ROOT,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return (await check.exited) === 0;
}

/** The release commit: version bump and the `[Unreleased]` CHANGELOG section rolled into
 *  `[X.Y.Z]`. Local only — nothing leaves the machine until `--tag`. */
async function doCommit(version: string, notes: string): Promise<number> {
  const refused = await releasableTree(version);
  if (refused !== null) return fail(refused);
  if (compareSemver(version, VERSION) <= 0)
    return fail(`version ${version} must be > current ${VERSION}`);

  // bump version — targeted textual replace keeps package.json formatting untouched
  const pkg = readFileSync(PKG_JSON, 'utf8');
  const bumped = pkg.replace(`"version": "${VERSION}"`, `"version": "${version}"`);
  if (bumped === pkg)
    return fail(`could not find "version": "${VERSION}" in package.json`);

  const today = new Date().toISOString().slice(0, 10);
  const rolled = rollChangelog(version, notes, today);
  if (rolled === null)
    return fail(
      'CHANGELOG.md: no [Unreleased] content and no notes — nothing to release',
    );

  const validation = validatePublicChangelogSection({
    markdown: rolled,
    version,
    policy: { requireDate: true },
  });
  if (!validation.ok || validation.sectionBody === null) {
    return fail(
      `CHANGELOG.md [${version}] failed Keep a Changelog 2.0.0 validation:\n${formatChangelogFindings(validation.errors)}`,
    );
  }
  try {
    await assertChangelogRelativeLinksExist({
      root: ROOT,
      markdown: validation.sectionBody,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  writeFileSync(PKG_JSON, bumped);
  writeFileSync(CHANGELOG, rolled);

  const commitNotes = notes.trim() || validation.summary || '';
  const msg = commitNotes === '' ? `${version}` : `${version}: ${commitNotes}`;
  for (const step of [
    ['add', 'package.json', 'CHANGELOG.md'],
    ['commit', '-m', msg],
  ]) {
    if (!(await git(step)).ok)
      return fail(`git ${step[0]} failed — resolve manually (tree may hold the bump)`);
  }
  console.log(
    `release commit ${version}: ${(await git(['rev-parse', 'HEAD'], true)).out}`,
  );
  return 0;
}

/** Tag the release commit at HEAD and push both. HEAD must already declare the version and carry
 *  its CHANGELOG section — the same facts CI checks before it publishes. */
async function doTag(version: string): Promise<number> {
  // A tag publishes. The conductor that records every release in the maintainer's publication
  // journal sets this; a bare `--tag` or ceremony would publish a release nobody recorded, which
  // is how three releases once left no trace. Setting it by hand is a deliberate unrecorded release.
  if (processEnv.STITCHMUX_RELEASE_RECORDED !== '1')
    return fail(
      `refusing to tag v${version}: a release is tagged by the conductor that records it. ` +
        'Export STITCHMUX_RELEASE_RECORDED=1 only to release without a record.',
    );
  const refused = await releasableTree(version);
  if (refused !== null) return fail(refused);
  // Read from disk: the imported VERSION predates a `--commit` made in this same process.
  const declared = JSON.parse(readFileSync(PKG_JSON, 'utf8')).version;
  if (declared !== version)
    return fail(`package.json declares ${declared}, not ${version}`);
  const validation = await validateStitchmuxChangelog({
    root: ROOT,
    version,
    requireDate: true,
  });
  if (!validation.ok) {
    return fail(
      `CHANGELOG.md [${version}] failed Keep a Changelog 2.0.0 validation:\n${formatChangelogFindings(validation.errors)}`,
    );
  }
  for (const step of [
    ['tag', `v${version}`],
    ['push', 'origin', 'HEAD', `refs/tags/v${version}`],
  ]) {
    if (!(await git(step)).ok) return fail(`git ${step[0]} failed — resolve manually`);
  }
  console.log(
    `\nv${version} tagged and pushed — CI takes it from here (gate → build → publish).`,
  );
  console.log(
    'watch: gh run watch   ·   fleet picks the release up via releaseUrl within ~5 min',
  );
  return 0;
}

/**
 * The one-shot entrypoint: `bun run release X.Y.Z "notes"` = guards → check → `--commit` →
 * `--tag`. Local side is ONLY the git ceremony; CI builds and publishes off the tag, so the tag
 * always points at exactly the commit the assets are built from. A conductor that reports each
 * step runs `--commit`, the check and `--tag` itself.
 */
async function doCeremony(version: string, notes: string): Promise<number> {
  const refused = await releasableTree(version);
  if (refused !== null) return fail(refused);
  if (compareSemver(version, VERSION) <= 0)
    return fail(`version ${version} must be > current ${VERSION}`);
  if (!(await gate())) return fail('check failed — nothing released');
  const committed = await doCommit(version, notes);
  return committed !== 0 ? committed : await doTag(version);
}

function fail(msg: string): number {
  console.error(`release: ${msg}`);
  return 1;
}

async function doReleaseNotes(
  outFile: string,
  version: string,
  tag: string,
  repository: string,
  assetsDirectory?: string,
): Promise<number> {
  try {
    const body = await buildStitchmuxReleaseNotes({
      root: ROOT,
      version,
      tag,
      repository,
      ...(assetsDirectory === undefined ? {} : { assetsDirectory }),
      onWarning: (warning) => {
        console.error(
          `release-notes warning [${warning.code}]${warning.line === undefined ? '' : ` line ${warning.line}`}: ${warning.message}`,
        );
      },
    });
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, body);
    console.log(
      `release notes ready: ${outFile} (${Buffer.byteLength(body, 'utf8')} bytes)`,
    );
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith('--'));
  let code: number;
  if (args.includes('--stage')) {
    code = await doStage();
  } else if (args.includes('--ci-assets')) {
    code = await doCiAssets();
  } else if (args.includes('--release-notes')) {
    const [outFile, version, tag, repository, assetsDirectory] = positional;
    code =
      outFile === undefined ||
      version === undefined ||
      tag === undefined ||
      repository === undefined
        ? fail('--release-notes <out-file> <version> <tag> <repository> [assets-dir]')
        : await doReleaseNotes(outFile, version, tag, repository, assetsDirectory);
  } else if (args.includes('--commit') && positional[0] !== undefined) {
    code = await doCommit(positional[0], positional.slice(1).join(' '));
  } else if (args.includes('--tag') && positional[0] !== undefined) {
    code = await doTag(positional[0]);
  } else if (positional.length > 0 && positional[0] !== undefined) {
    code = await doCeremony(positional[0], positional.slice(1).join(' '));
  } else {
    console.log(
      'usage: bun run release X.Y.Z "notes"   (or: --commit X.Y.Z "notes" · --tag X.Y.Z · --stage · --ci-assets · --release-notes OUT X.Y.Z TAG REPO [ASSETS_DIR])',
    );
    code = 1;
  }
  process.exit(code);
}
