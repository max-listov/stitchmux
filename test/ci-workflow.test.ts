import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateTimingsFile } from '../scripts/ci-proof.ts';
import { parseTestTimingsMap } from '../scripts/testShares.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('test timings sanitization and validation', () => {
  test('parseTestTimingsMap keeps finite non-negative timings and validateTimingsFile guards empty/corrupt files', () => {
    expect(
      parseTestTimingsMap(
        JSON.stringify({
          'test/a.test.ts': 1250,
          'test/zero.test.ts': 0,
          'test/neg.test.ts': -5,
          'test/str.test.ts': '100',
          'test/null.test.ts': null,
        }),
      ),
    ).toEqual({
      'test/a.test.ts': 1250,
      'test/zero.test.ts': 0,
    });
    expect(parseTestTimingsMap('[]')).toBeNull();
    expect(parseTestTimingsMap('not-json')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-timings-test-'));
    tempDirs.push(dir);
    expect(validateTimingsFile(join(dir, 'missing.json'))).toEqual({ valid: false, entries: 0 });
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '{}');
    expect(validateTimingsFile(empty)).toEqual({ valid: false, entries: 0 });
    const ok = join(dir, 'ok.json');
    writeFileSync(ok, JSON.stringify({ 'test/a.test.ts': 42 }));
    expect(validateTimingsFile(ok)).toEqual({ valid: true, entries: 1 });
  });
});

describe('.github/workflows/ci.yml structure and trust boundaries', () => {
  test('enforces parallel smoke, exact-SHA reuse, timings caching, and cache-free privileged release jobs', () => {
    const workflowPath = join(import.meta.dir, '..', '.github', 'workflows', 'ci.yml');
    const parsed = Bun.YAML.parse(readFileSync(workflowPath, 'utf8')) as {
      jobs: Record<
        string,
        {
          needs?: string | string[];
          if?: string;
          environment?: string;
          permissions?: Record<string, string>;
          outputs?: Record<string, string>;
          steps?: Array<{
            uses?: string;
            run?: string;
            'continue-on-error'?: boolean;
            with?: Record<string, string | boolean | number>;
          }>;
        }
      >;
    };

    const { plan, ci, smoke, release } = parsed.jobs;
    const darwin = parsed.jobs['darwin-native'];
    const publishSdk = parsed.jobs['publish-sdk'];
    const activate = parsed.jobs.activate;
    expect(plan).toBeDefined();
    expect(ci).toBeDefined();
    expect(darwin).toBeDefined();
    expect(smoke).toBeDefined();
    expect(release).toBeDefined();
    expect(publishSdk).toBeDefined();
    expect(activate).toBeDefined();

    // `plan` inspects runs/jobs via actions:read and promotes candidate timings on main (non-fatal).
    expect(plan?.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(plan?.outputs?.run_checks).toContain('run_checks');
    expect(plan?.outputs?.reused_run_id).toContain('reused_run_id');
    const promoteTimings = plan?.steps?.find((s) => s.uses?.startsWith('actions/cache/save@'));
    expect(promoteTimings).toBeDefined();
    expect(promoteTimings?.['continue-on-error']).toBe(true);

    // `smoke` runs in parallel with `ci` and `darwin-native`, all gated on `plan`.
    expect(ci?.needs).toBe('plan');
    expect(darwin?.needs).toBe('plan');
    expect(smoke?.needs).toBe('plan');
    for (const job of [ci, darwin, smoke]) {
      expect(job?.if).toBe("needs.plan.outputs.run_checks == 'true'");
      expect(
        job?.steps?.some(
          (s) => s.uses?.startsWith('actions/cache@') && s.with?.path === '~/.bun/install/cache',
        ),
      ).toBe(true);
    }

    // `ci` caches `.cache/test-timings.json` with a per-run key + prefix restore-keys and uploads it
    // with `overwrite: true` and `continue-on-error: true` so full reruns never collide.
    const timingsCache = ci?.steps?.find(
      (s) => s.uses?.startsWith('actions/cache@') && s.with?.path === '.cache/test-timings.json',
    );
    expect(timingsCache?.with?.key).toContain('github.run_id');
    expect(String(timingsCache?.with?.['restore-keys'] ?? '')).toContain('test-timings-');
    const uploadTimings = ci?.steps?.find(
      (s) =>
        s.uses?.startsWith('actions/upload-artifact@') &&
        s.with?.path === '.cache/test-timings.json',
    );
    expect(uploadTimings?.with?.overwrite).toBe(true);
    expect(uploadTimings?.['continue-on-error']).toBe(true);

    // `release` uses `!cancelled()` so skipped verification jobs are allowed ONLY when `plan` proved exact SHA.
    expect(release?.needs).toEqual(['plan', 'ci', 'smoke', 'darwin-native']);
    expect(release?.if).toContain('!cancelled()');
    expect(release?.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(release?.if).toContain("needs.plan.result == 'success'");
    expect(release?.if).toContain("needs.plan.outputs.run_checks == 'false'");
    expect(release?.if).toContain("needs.plan.outputs.reused_run_id != ''");
    expect(release?.if).toContain("needs.ci.result == 'success'");
    expect(release?.if).toContain("needs.smoke.result == 'success'");
    expect(release?.if).toContain("needs.darwin-native.result == 'success'");

    // Downstream release jobs must also opt out of GitHub Actions' implicit transitive `success()`
    // skip propagation when `ci`/`smoke`/`darwin-native` are skipped via exact-SHA reuse.
    expect(publishSdk?.if).toContain('!cancelled()');
    expect(publishSdk?.if).toContain("needs.release.result == 'success'");
    expect(publishSdk?.if).toContain("needs.release.outputs.sdk-artifact != ''");
    expect(activate?.if).toContain('!cancelled()');
    expect(activate?.if).toContain("needs.release.result == 'success'");
    expect(activate?.if).toContain("needs.publish-sdk.result == 'success'");

    // Privileged signing / OIDC / activation jobs never restore mutable Actions caches.
    for (const privileged of [release, publishSdk, activate]) {
      expect(privileged?.steps?.some((s) => s.uses?.startsWith('actions/cache'))).toBe(false);
    }
    expect(publishSdk?.environment).toBe('npm-production');
    expect(publishSdk?.permissions?.['id-token']).toBe('write');
  });
});
