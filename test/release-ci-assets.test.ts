import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCiAssets } from '../scripts/release.ts';
import { settleNamedTasks } from '../scripts/settle-tasks.ts';
import { instance } from './helpers/present.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('settleNamedTasks', () => {
  test('aggregates every rejection after siblings settle', async () => {
    await settleNamedTasks('ok', [
      ['first', Promise.resolve(42)],
      ['second', Promise.resolve('done')],
    ]);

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
      ]);
    } catch (error) {
      caught = error;
    }
    expect(slowFinished).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect(instance(caught, Error).message).toBe(
      'batch failed (fast-fail: boom-a; second-fail: boom-b)',
    );
    expect(instance(caught, Error).cause).toBe(cause);
  });
});

describe('parallel CI asset build (buildCiAssets)', () => {
  test('executes independent builders concurrently, seals them once all are built, and settles siblings on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-ci-assets-'));
    tempDirs.push(dir);
    let inFlight = 0;
    let peakConcurrent = 0;
    const order: string[] = [];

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

    const set = join(dir, 'set');
    mkdirSync(set);
    writeFileSync(join(set, 'left-by-an-earlier-build.tgz'), '');
    await buildCiAssets({
      version: '1.0.0',
      signingKey: 'test-key',
      outputDirectory: dir,
      deps: {
        buildBundle: () => track('bundle', async () => true),
        publishedVersion: async () => '0.9.9',
        buildInstaller: () => track('installer', async () => {}),
        sealReleaseSet: async ({ folder }) => {
          expect(folder).toBe(set);
          expect(readdirSync(folder)).toEqual([]);
          expect(order.filter((step) => step.startsWith('end:'))).toHaveLength(6);
          order.push('seal');
        },
        buildMonitoringReader: () => track('monitoring', async () => {}),
        buildCodexRuntimeReader: () => track('codex', async () => {}),
        packageClient: () => track('client', async () => ({})),
        packageSource: () =>
          track('source', async () => join(dir, 'stitchmux-1.0.0.tgz')),
      },
    });

    expect(peakConcurrent).toBe(6);
    expect(order.at(-1)).toBe('seal');

    // Fail-fast input checks never invoke any builder.
    let called = false;
    await expect(
      buildCiAssets({
        version: '1.0.0',
        signingKey: 'k',
        outputDirectory: dir,
        deps: {
          publishedVersion: async () => '1.0.0',
          buildBundle: async () => {
            called = true;
            return true;
          },
        },
      }),
    ).rejects.toThrow(/v1\.0\.0 is already published/);
    await expect(
      buildCiAssets({
        version: '1.0.0',
        signingKey: '',
        outputDirectory: dir,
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
        version: '1.0.0',
        signingKey: 'k',
        outputDirectory: dir,
        deps: {
          buildBundle: async () => true,
          buildInstaller: async () => {},
          publishedVersion: async () => null,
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
