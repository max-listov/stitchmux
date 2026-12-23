import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rollChangelogText } from '../scripts/changelog.ts';
import {
  buildStitchmuxReleaseNotes,
  validateStitchmuxChangelog,
} from '../scripts/release-notes.ts';
import { RELEASE_KEY_ID } from '../src/release/trust.ts';

function sha256Hex(content: string): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex');
}

test('a rolled release is separated from the previous one by a blank line', () => {
  const src =
    '# Changelog\n\n## [Unreleased]\n\n- new thing\n\n## [0.1.0] — 2026-01-01\n\n- old\n';
  expect(rollChangelogText(src, '0.2.0', 'Headline', '2026-02-02')).toBe(
    '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] — 2026-02-02\n\nHeadline\n\n- new thing\n\n## [0.1.0] — 2026-01-01\n\n- old\n',
  );
});

test('the first release in a file and an empty Unreleased behave', () => {
  expect(rollChangelogText('## [Unreleased]\n\n- a\n', '0.1.0', '', 'd')).toBe(
    '## [Unreleased]\n\n## [0.1.0] — d\n\n- a\n',
  );
  expect(
    rollChangelogText('## [Unreleased]\n\n## [0.1.0] — d\n', '0.2.0', '', 'e'),
  ).toBeNull();
});

test('rolling a Keep a Changelog 2.0.0 Unreleased keeps an existing summary and prepends notes when absent', () => {
  const withSummary = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    'Expose active session model in whois output.',
    '',
    '### Added',
    '',
    '- Added active model field to session identity.',
    '',
    '## [0.102.2] — 2026-12-05',
    '',
    'Previous summary.',
    '',
  ].join('\n');
  expect(rollChangelogText(withSummary, '0.103.0', 'Duplicate note', '2026-12-06')).toBe(
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [0.103.0] — 2026-12-06',
      '',
      'Expose active session model in whois output.',
      '',
      '### Added',
      '',
      '- Added active model field to session identity.',
      '',
      '## [0.102.2] — 2026-12-05',
      '',
      'Previous summary.',
      '',
    ].join('\n'),
  );

  const withoutSummary = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '### Added',
    '',
    '- Added active model field to session identity.',
    '',
  ].join('\n');
  expect(
    rollChangelogText(
      withoutSummary,
      '0.103.0',
      'Expose active session model.',
      '2026-12-06',
    ),
  ).toBe(
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [0.103.0] — 2026-12-06',
      '',
      'Expose active session model.',
      '',
      '### Added',
      '',
      '- Added active model field to session identity.',
      '',
    ].join('\n'),
  );
});

test('buildStitchmuxReleaseNotes rewrites links, lists signed asset SHA-256 digests, and fails closed on invalid changelogs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-release-notes-'));
  const assetsDir = join(root, 'assets');
  try {
    mkdirSync(join(root, 'docs', 'architecture'), { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(
      join(root, 'docs', 'architecture', 'session-identity.md'),
      '# Identity\n',
    );
    writeFileSync(join(assetsDir, 'install.sh'), '#!/bin/sh\necho install\n');
    writeFileSync(
      join(assetsDir, 'stitchmux.js'),
      '#!/usr/bin/env bun\nconsole.log("ok");\n',
    );
    writeFileSync(join(assetsDir, 'SHA256SUMS.sig'), 'signature');
    writeFileSync(join(assetsDir, 'stitchmux-client-0.103.0.tgz'), 'client-archive');
    writeFileSync(join(assetsDir, 'monitoring-reader.js'), 'export const m = 1;\n');
    writeFileSync(join(assetsDir, 'codex-runtime-reader.js'), 'export const c = 1;\n');
    writeFileSync(join(assetsDir, 'stitchmux-0.103.0.tgz'), 'source-archive');

    const validChangelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [0.103.0] — 2026-12-06',
      '',
      'Expose active session model in whois output and adopt Keep a Changelog 2.0.0 release notes.',
      '',
      '### Added',
      '',
      '- Expose active model on session identity ([session-identity.md](docs/architecture/session-identity.md)).',
      '',
      '## [0.102.2] — 2026-12-05',
      '',
      'Previous release summary.',
      '',
    ].join('\n');
    writeFileSync(join(root, 'CHANGELOG.md'), validChangelog);

    const warnings: string[] = [];
    const notes = await buildStitchmuxReleaseNotes({
      root,
      version: '0.103.0',
      tag: 'v0.103.0',
      repository: 'max-listov/stitchmux',
      assetsDirectory: assetsDir,
      onWarning: (warning) => warnings.push(warning.code),
    });
    expect(warnings).toEqual([]);
    expect(notes).toContain(
      '[session-identity.md](https://github.com/max-listov/stitchmux/blob/v0.103.0/docs/architecture/session-identity.md)',
    );
    expect(notes).toContain(`### Signed Assets (\`keyId: ${RELEASE_KEY_ID}\`)`);
    expect(notes).toContain(
      `\`stitchmux.js\` (SHA-256 \`${sha256Hex('#!/usr/bin/env bun\nconsole.log("ok");\n')}\`)`,
    );
    expect(notes).toContain(
      `\`install.sh\` (SHA-256 \`${sha256Hex('#!/bin/sh\necho install\n')}\`)`,
    );
    expect(notes).toContain('`SHA256SUMS.sig` (Ed25519 signature over SHA256SUMS');
    expect(notes).toContain(
      '**Full Changelog:** https://github.com/max-listov/stitchmux/compare/v0.102.2...v0.103.0',
    );

    // Negative controls: missing summary, summary > 160 chars, missing subsection heading,
    // breaking in patch, missing Who must act, broken relative link, Cyrillic, missing asset.
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.103.0] — 2026-12-06\n\n### Added\n\n- No summary.\n',
    );
    const missingSummary = await validateStitchmuxChangelog({ root, version: '0.103.0' });
    expect(missingSummary.ok).toBe(false);
    expect(missingSummary.errors.some((e) => e.code === 'invalid-summary')).toBe(true);

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      `# Changelog\n\n## [0.103.0] — 2026-12-06\n\n${'A'.repeat(161)}\n\n### Added\n\n- Too long summary.\n`,
    );
    const longSummary = await validateStitchmuxChangelog({ root, version: '0.103.0' });
    expect(longSummary.ok).toBe(false);
    expect(
      longSummary.errors.some(
        (e) => e.code === 'invalid-summary' && e.message.includes('too-long'),
      ),
    ).toBe(true);

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.102.3] — 2026-12-06\n\nValid plain summary paragraph.\n\n### ⚠️ Breaking changes\n\n**Who must act:** All CLI callers.\n\n- Removed legacy flag.\n\n## [0.102.2] — 2026-12-05\n\nPrevious release.\n',
    );
    const breakingInPatch = await validateStitchmuxChangelog({
      root,
      version: '0.102.3',
    });
    expect(breakingInPatch.ok).toBe(false);
    expect(breakingInPatch.errors.some((e) => e.code === 'breaking-in-patch')).toBe(true);

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.103.0] — 2026-12-06\n\nValid plain summary paragraph.\n\n### ⚠️ Breaking changes\n\n- Removed legacy flag without audience notice.\n\n## [0.102.2] — 2026-12-05\n\nPrevious release.\n',
    );
    const missingAudience = await validateStitchmuxChangelog({
      root,
      version: '0.103.0',
    });
    expect(missingAudience.ok).toBe(false);
    expect(
      missingAudience.errors.some((e) => e.code === 'missing-breaking-audience'),
    ).toBe(true);

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.103.0] — 2026-12-06\n\nValid plain summary paragraph.\n\n- Orphan bullet without section.\n',
    );
    const missingSection = await validateStitchmuxChangelog({ root, version: '0.103.0' });
    expect(missingSection.ok).toBe(false);
    expect(missingSection.errors.some((e) => e.code === 'missing-section-heading')).toBe(
      true,
    );

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.103.0] — 2026-12-06\n\nValid plain summary paragraph.\n\n### Added\n\n- Link to [missing](docs/does-not-exist.md).\n',
    );
    const brokenLink = await validateStitchmuxChangelog({ root, version: '0.103.0' });
    expect(brokenLink.ok).toBe(false);
    expect(brokenLink.errors.some((e) => e.code === 'broken-relative-link')).toBe(true);

    writeFileSync(
      join(root, 'CHANGELOG.md'),
      '# Changelog\n\n## [0.103.0] — 2026-12-06\n\nValid plain summary paragraph.\n\n### Added\n\n- \u041f\u0440\u0438\u0432\u0435\u0442 non-English changelog line.\n',
    );
    await expect(
      buildStitchmuxReleaseNotes({
        root,
        version: '0.103.0',
        tag: 'v0.103.0',
        repository: 'max-listov/stitchmux',
        assetsDirectory: assetsDir,
      }),
    ).rejects.toThrow(/non-english-cyrillic/);

    writeFileSync(join(root, 'CHANGELOG.md'), validChangelog);
    rmSync(join(assetsDir, 'stitchmux-0.103.0.tgz'));
    await expect(
      buildStitchmuxReleaseNotes({
        root,
        version: '0.103.0',
        tag: 'v0.103.0',
        repository: 'max-listov/stitchmux',
        assetsDirectory: assetsDir,
      }),
    ).rejects.toThrow(/missing required release asset/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
