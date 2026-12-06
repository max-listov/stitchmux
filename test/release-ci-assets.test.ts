import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCiAssets } from '../scripts/release.ts';
import { settleNamedTasks } from '../scripts/settle-tasks.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('settleNamedTasks', () => {
  test('returns typed values in declaration order and aggregates every rejection after siblings settle', async () => {
    const values = await settleNamedTasks('ok', [
      ['first', Promise.resolve(42)],
      ['second', Promise.resolve('done')],
    ] as const);
    expect(values).toEqual([42, 'done']);

    let slowFinished = false;
    const cause = new Error('boom-a');
    let caught: unknown;
    try {
      await settleNamedTasks('batch failed', [
        ['fast-fail', Promise.reject(cause)],
        [
          'slow-ok',
          (async () => {
            await Bun.sleep(25);
            slowFinished = true;
          })(),
        ],
        ['second-fail', Promise.reject(new Error('boom-b'))],
      ] as const);
    } catch (error) {
      caught = error;
    }
    expect(slowFinished).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('batch failed (fast-fail: boom-a; second-fail: boom-b)');
    expect((caught as Error).cause).toBe(cause);
  });
});

describe('parallel CI asset build (buildCiAssets)', () => {
  test('executes independent builders concurrently, orders bundle->manifest with explicit paths, and settles siblings on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-ci-assets-'));
    tempDirs.push(dir);
    let inFlight = 0;
    let peakConcurrent = 0;
    const order: string[] = [];
    let manifestPaths: { readonly bundlePath?: string; readonly manifestPath?: string } | undefined;

    const track = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      inFlight += 1;
      peakConcurrent = Math.max(peakConcurrent, inFlight);
      order.push(`start:${label}`);
      await Bun.sleep(20);
      try {
        return await fn();
      } finally {
        inFlight -= 1;
        order.push(`end:${label}`);
      }
    };

    const bundlePath = join(dir, 'stitchmux.js');
    const digest = await buildCiAssets({
      url: 'https://example.test/releases/download/v1.0.0/stitchmux.js',
      version: '1.0.0',
      summary: 'Test summary.',
      signingKey: 'test-key',
      outputDirectory: dir,
      bundlePath,
      deps: {
        buildBundle: () => track('bundle', async () => true),
        writeManifest: async (_url, _summary, _key, paths) => {
          expect(order).toContain('end:bundle');
          manifestPaths = paths;
          order.push('manifest');
          return 'c'.repeat(64);
        },
        buildMonitoringReader: () => track('monitoring', async () => {}),
        buildCodexRuntimeReader: () => track('codex', async () => {}),
        packageClient: () => track('client', async () => ({})),
        packageSource: () => track('source', async () => join(dir, 'stitchmux-1.0.0.tgz')),
      },
    });

    expect(digest).toBe('c'.repeat(64));
    expect(peakConcurrent).toBe(5);
    expect(manifestPaths).toEqual({
      bundlePath,
      manifestPath: join(dir, 'release.json'),
    });

    // Fail-fast input checks never invoke any builder.
    let called = false;
    await expect(
      buildCiAssets({
        url: 'http://insecure.example/stitchmux.js',
        version: '1.0.0',
        summary: 'Test',
        signingKey: 'k',
        outputDirectory: dir,
        bundlePath,
        deps: {
          buildBundle: async () => {
            called = true;
            return true;
          },
        },
      }),
    ).rejects.toThrow(/https/);
    await expect(
      buildCiAssets({
        url: 'https://example.test/stitchmux.js',
        version: '1.0.0',
        summary: 'Test',
        signingKey: '',
        outputDirectory: dir,
        bundlePath,
        deps: {
          buildBundle: async () => {
            called = true;
            return true;
          },
        },
      }),
    ).rejects.toThrow(/STITCHMUX_RELEASE_SIGNING_KEY/);
    expect(called).toBe(false);

    // Negative control: when one task fails quickly, sibling tasks still settle before rejection.
    let slowSiblingFinished = false;
    await expect(
      buildCiAssets({
        url: 'https://example.test/stitchmux.js',
        version: '1.0.0',
        summary: 'Test',
        signingKey: 'k',
        outputDirectory: dir,
        bundlePath,
        deps: {
          buildBundle: async () => true,
          writeManifest: async () => 'd'.repeat(64),
          buildMonitoringReader: async () => {
            throw new Error('monitoring failed');
          },
          buildCodexRuntimeReader: async () => {
            await Bun.sleep(40);
            slowSiblingFinished = true;
          },
          packageClient: async () => ({}),
          packageSource: async () => join(dir, 'stitchmux-1.0.0.tgz'),
        },
      }),
    ).rejects.toThrow(/monitoring-reader: monitoring failed/);
    expect(slowSiblingFinished).toBe(true);
  });
});
