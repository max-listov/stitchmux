import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  scanPublicationPatch,
  scanPublicationText,
} from '../scripts/publication-privacy.ts';

const machineLabel = ['NODE', 'DEV'].join('-');
const homePath = ['/Users', 'fixture-account', 'work'].join('/');
const homeLayout = ['~', 'home', 'fixture-project', 'src'].join('/');

describe('public publication boundary', () => {
  test('generic placeholders and technical release evidence remain public', () => {
    expect(
      scanPublicationText(
        'host-A, agent-A, /Users/user/work, /home/user/work\nSHA-256: abc\nv0.1.0',
      ),
    ).toEqual([]);
  });

  test('structural coordination fields and machine shapes fail without a private denylist', () => {
    const field = ['responsible', ': Codex · fixture'].join('');
    expect(scanPublicationText(`${field}\nRollout ${machineLabel}`)).toEqual([
      { line: 1, rule: 'operational-coordination-field' },
      { line: 2, rule: 'deployment-machine-label' },
    ]);
    const fixtureId = ['12345678', '1234', '1234', '1234', '123456789012'].join('-');
    const route = `Report to thread ${fixtureId}`;
    expect(scanPublicationText(route)[0]?.rule).toBe('private-return-route');
    expect(scanPublicationText(homeLayout)[0]?.rule).toBe('private-home-layout');
    // Absolute home paths are DevKit's to find: the staged gate below runs both.
    expect(scanPublicationText(homePath)).toEqual([]);
    // The executor journal of a private task, carried into a public document by its frontmatter.
    const journal = ['participants', ':'].join('');
    expect(scanPublicationText(`---\n${journal}\n  - role: authored\n---`)).toEqual([
      { line: 2, rule: 'operational-coordination-field' },
    ]);
    // An indented key in code or a nested object is not the journal.
    expect(scanPublicationText(`  ${journal} []`)).toEqual([]);
  });

  test('a fleet address is caught in the two shapes it arrives in, and nowhere else', () => {
    // Measured against this repository's own history rather than imagined: every generic example
    // it has ever carried is below, and so is every colon-bearing token that is not an address.
    const caught = (text: string) =>
      scanPublicationText(text).some((finding) => finding.rule === 'fleet-address');
    // Composed, not written: the literal would be the very shape this rule rejects, and the staged
    // guard reads every file type — so the test would fail on itself at commit time.
    const real = `${'build'}:${'internal'}`;

    // The two anchors. A command is how an address is written to be RUN; code is how it is written
    // to be READ, and the leak that prompted this rule was the first of those.
    expect(caught(`stitchmux wait ${real} --timeout 600`)).toBe(true);
    expect(caught(`| build | \`${real}\` | idle |`)).toBe(true);

    // Every placeholder this repository actually uses. A rule that failed on these would be turned
    // off within a day, and the hyphen is not what makes them safe — real session names have
    // hyphens too. The vocabulary is.
    for (const safe of [
      'stitchmux msg host-b:api "text"',
      'stitchmux restart host-b:api',
      'stitchmux msg host-a:agent-a "x"',
      'stitchmux send host-a:router /compact',
      'stitchmux msg machine:session "x"',
      'stitchmux msg machine:name "x"',
      'stitchmux wait <machine>:<session>',
      '`host-a:agent-b`',
    ])
      expect(caught(safe)).toBe(false);

    // Colons that are not addresses: module namespaces and this project's own event names.
    for (const other of [
      '`node:fs`',
      '`bun:sqlite`',
      '`stitchmux:turn-closed`',
      'https://example.com/x',
    ])
      expect(caught(other)).toBe(false);

    // The residual gap, asserted so it is a known limit rather than a belief: an address in bare
    // prose, with neither a command nor backticks, is not seen. Widening to that shape would flag
    // ordinary prose colons, and a noisy rule is a rule nobody keeps.
    expect(caught(`address ${real} holds the queue`)).toBe(false);
  });

  test('the companion is forbidden by its address, not by its name', () => {
    // The name alone is PUBLIC in this project — `stitchmux-dev` is the launcher that runs the CLI
    // from source, and it appears in the README and the architecture notes. Only the repository
    // address means the private companion, and a rule that failed on the launcher would be
    // switched off within a day for being wrong about correct documentation.
    const rules = (text: string) =>
      scanPublicationText(text).map((finding) => finding.rule);
    // Composed rather than written: a test that spells the forbidden address out would put it in
    // this repository, which is the leak the rule exists to prevent — and the staged guard, which
    // reads every file type rather than Markdown alone, would then fail on its own test.
    const address = `max-listov/${'stitch'}${'mux'}-dev`;
    expect(rules(`the queue lives in ${address}`)).toContain(
      'private-companion-repository',
    );
    expect(rules('run stitchmux-dev to start from source')).toEqual([]);
    expect(rules('`~/.local/bin/stitchmux-dev` → source launcher')).toEqual([]);
    expect(rules("mkdtempSync(join(tmpdir(), 'stitchmux-dev-'))")).toEqual([]);
  });

  test('deleting private text is allowed; added text is reported at its source line', () => {
    const patch = `--- a/doc.md\n+++ b/doc.md\n@@ -8,1 +8,1 @@\n-${machineLabel}\n+host-A\n`;
    expect(scanPublicationPatch(patch)).toEqual([]);
    expect(scanPublicationPatch(`@@ -0,0 +14,1 @@\n+${machineLabel}\n`)).toEqual([
      { line: 14, rule: 'deployment-machine-label' },
    ]);
  });

  test('real staged gate reads reviewed bytes, does not mutate index, and does not echo protected text', () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-publication-'));
    const git = (args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };
    try {
      git(['init', '--quiet']);
      writeFileSync(join(root, 'doc.md'), `${machineLabel}\n${homePath}\n`);
      git(['add', 'doc.md']);
      const index = readFileSync(join(root, '.git', 'index'));
      writeFileSync(join(root, 'doc.md'), 'host-A\n/Users/user/work\n');
      // The way a hook runs it, with Git's own variables in the environment.
      const check = (env: Record<string, string> = {}) =>
        Bun.spawnSync(
          [
            process.execPath,
            '--no-env-file',
            resolve('scripts/check-publication.ts'),
            '--staged',
          ],
          { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } },
        );
      const result = check({ GIT_DIR: join(root, '.git'), GIT_INDEX_FILE: '.git/index' });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        'doc.md:2: publication privacy: owner-home-path',
      );
      expect(result.stderr.toString()).toContain('deployment-machine-label');
      expect(result.stderr.toString()).not.toContain(machineLabel);
      expect(result.stderr.toString()).not.toContain(homePath);
      expect(readFileSync(join(root, '.git', 'index')).equals(index)).toBe(true);
      git(['add', 'doc.md']);
      expect(check().exitCode).toBe(0);

      // English only, in source as in documents; an escape is how a test names another script.
      writeFileSync(join(root, 'sample.ts'), "export const word = '\\u0434\\u0430';\n");
      git(['add', 'sample.ts']);
      expect(check().exitCode).toBe(0);
      writeFileSync(
        join(root, 'sample.ts'),
        "// ok\nexport const word = '\u0434\u0430';\n",
      );
      git(['add', 'sample.ts']);
      const foreign = check();
      expect(foreign.exitCode).toBe(1);
      expect(foreign.stderr.toString()).toContain(
        'sample.ts:2: publication privacy: not-english',
      );
      git(['rm', '-q', '--cached', '-f', 'sample.ts']);
      rmSync(join(root, 'sample.ts'), { force: true });

      // A private dictionary outside the repository adds its words, and is never printed.
      const names = join(root, '.git', 'names.txt');
      writeFileSync(names, 'quokka\n');
      git(['config', 'stitchmux.privateNames', names]);
      expect(check().exitCode).toBe(0);
      writeFileSync(join(root, 'code.ts'), "export const host = 'quokka';\n");
      git(['add', 'code.ts']);
      const named = check();
      expect(named.exitCode).toBe(1);
      expect(named.stderr.toString()).toContain(
        'code.ts:1: publication privacy: private-name',
      );
      expect(named.stderr.toString()).not.toContain('quokka');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
