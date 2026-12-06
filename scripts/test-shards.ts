#!/usr/bin/env bun
/**
 * The test suite, dealt out to several `bun test` processes at once.
 *
 * One process runs the files one after another, and these tests mostly WAIT — on child processes,
 * sockets, tmux, timers. Measured on the whole suite: 333 s of wall clock for 148 s of CPU, under
 * half of one core on a machine with eighteen. Each test process already has a private stitchmux home
 * (`test/preload.ts`), so files in different processes share nothing; run side by side the suite
 * takes about as long as its slowest share.
 *
 * Files are dealt by how long each took the last time (`.cache/test-timings.json`, written by every
 * run and not tracked), heaviest first onto the lightest share; a file never seen counts as average.
 * A share that fails prints its whole output; one that passes prints only its counts. The exit code
 * is non-zero when any share fails — and when the shares together ran fewer files than were dealt,
 * because a suite that silently ran less is the failure a green run would hide.
 *
 * A few files measure what several processes do to each other on one machine — two writers on one
 * database, a deadline of their own — and are themselves disturbed by seven other shares doing the
 * same next to them. They run after the shares, alone, in one process.
 *
 * Every shard runs through `stitchkit/process` in its own process group with `ownerLoss:
 * 'terminate'` and `descendants: 'terminate-after-leader'`, so stopping the runner by signal or
 * losing its owner terminates every `bun test` process and its descendants within seconds.
 *
 *   bun scripts/test-shards.ts [--shares N] [bun test flags…] [files…]
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, constants as osConstants, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';
import { enterCheckRunner } from './checkRunner.ts';
import { parseTestTimingsMap, sharesFor } from './testShares.ts';

const ROOT = resolve(import.meta.dir, '..');
const MAX_SHARD_OUTPUT_BYTES = 32 * 1024 * 1024;
const SHARD_STOP_GRACE_MS = 500;
const SHARD_CLEANUP_TIMEOUT_MS = 5_000;
const PARENT_POLL_MS = 250;

/**
 * Run alone, after everything else: each fails under the load of the other shares, not on its own.
 * `monitoring-freshness-under-load` times 35 heavy transcript reads against a wall-clock budget; beside
 * the other shares it took 2.2–5.2 s against its 2 s in three full gates, alone it passes.
 * `usage-window` writes and reads a 200 MiB transcript: 3.5 s alone, past 20 s in three gates
 * while the other shares used the same disk.
 */
const ALONE = new Set([
  'test/usage-bounds.test.ts',
  'test/context-controls.test.ts',
  'test/monitoring-freshness-under-load.test.ts',
  'test/usage-window.test.ts',
]);
const TIMINGS = join(ROOT, '.cache', 'test-timings.json');
/** What a file costs beyond its tests: loading the modules it imports, in a fresh registry. */
const PER_FILE_MS = 400;

type StopSignalName = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
const STOP_SIGNALS: readonly StopSignalName[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function signalExitCode(signal: string | null): number {
  if (signal !== null) {
    const number = (osConstants.signals as Record<string, number | undefined>)[signal];
    if (typeof number === 'number' && number > 0) return 128 + number;
  }
  return 1;
}

function exitCodeOf(exitCode: number | null, signal: string | null): number {
  return exitCode !== null ? exitCode : signalExitCode(signal);
}

interface ShardLifecycle {
  readonly signal: AbortSignal;
  readonly killSignal: AbortSignal;
  stopExitCode(): number | null;
  dispose(): void;
}

function installShardLifecycle(): ShardLifecycle {
  const shutdown = new AbortController();
  const forceKill = new AbortController();
  let exitCode: number | null = null;
  const initialPpid = process.ppid;

  let parentWatcher: ReturnType<typeof setInterval> | undefined;

  const stop = (reason: string, code: number): void => {
    if (parentWatcher !== undefined) {
      clearInterval(parentWatcher);
      parentWatcher = undefined;
    }
    if (!shutdown.signal.aborted) {
      exitCode = code;
      shutdown.abort(new Error(reason));
      return;
    }
    if (!forceKill.signal.aborted) {
      forceKill.abort(new Error(`${reason} (forced)`));
    }
  };

  const listeners = new Map<StopSignalName, () => void>();
  for (const name of STOP_SIGNALS) {
    const onSignal = () => stop(`test-shards stopped by ${name}`, signalExitCode(name));
    listeners.set(name, onSignal);
    process.on(name, onSignal);
  }

  parentWatcher =
    initialPpid > 1
      ? setInterval(() => {
          if (process.ppid !== initialPpid) {
            stop('test-shards parent exited', signalExitCode('SIGTERM'));
          }
        }, PARENT_POLL_MS)
      : undefined;
  parentWatcher?.unref();

  return {
    signal: shutdown.signal,
    killSignal: forceKill.signal,
    stopExitCode: () => exitCode,
    dispose() {
      if (parentWatcher !== undefined) clearInterval(parentWatcher);
      for (const [name, listener] of listeners) process.off(name, listener);
      listeners.clear();
    },
  };
}

interface Share {
  files: string[];
  ms: number;
}

interface ShareResult {
  index: number;
  share: Share;
  code: number;
  output: string;
  junit: string;
  ms: number;
}

async function main(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs];
  const serial = args[0] === '--serial';
  enterCheckRunner(ROOT, serial ? 'stitchmux-tests-serial' : 'stitchmux-tests', 'test');

  const lifecycle = installShardLifecycle();
  try {
    if (serial) {
      try {
        const result = await runNativeCommand({
          executable: process.execPath,
          args: ['test', '--timeout', '20000', ...args.slice(1)],
          cwd: ROOT,
          envPolicy: 'ambient',
          stdio: 'inherit',
          signal: lifecycle.signal,
          group: 'own',
          stop: {
            target: 'group',
            signal: 'SIGTERM',
            graceMs: SHARD_STOP_GRACE_MS,
            killOn: lifecycle.killSignal,
          },
          descendants: 'terminate-after-leader',
          ownerLoss: 'terminate',
          cleanupTimeoutMs: SHARD_CLEANUP_TIMEOUT_MS,
        });
        return lifecycle.stopExitCode() ?? exitCodeOf(result.exitCode, result.signal);
      } catch (error) {
        const stopCode = lifecycle.stopExitCode();
        if (stopCode !== null) {
          if (error instanceof NativeCommandError && error.code === 'COMMAND_CLEANUP') {
            console.error(`test-shards: cleanup failed: ${error.message}`);
          }
          return stopCode;
        }
        throw error;
      }
    }

    const sharesAt = args.indexOf('--shares');
    const asked = sharesAt === -1 ? undefined : Number(args.splice(sharesAt, 2)[1]);
    const named = args.filter((arg) => !arg.startsWith('-'));
    const flags = args.filter((arg) => arg.startsWith('-'));

    const files =
      named.length > 0
        ? named
        : [...new Bun.Glob('test/**/*.test.{ts,tsx}').scanSync({ cwd: ROOT })].sort();
    if (files.length === 0) {
      console.error('test-shards: no test files');
      return 1;
    }

    let known: Record<string, number> = {};
    try {
      known = parseTestTimingsMap(readFileSync(TIMINGS, 'utf8')) ?? {};
    } catch {
      // First run, or a cache that was cleared: every file counts the same.
    }
    const seen = files
      .map((file) => known[file])
      .filter((ms): ms is number => typeof ms === 'number');
    const average = seen.length === 0 ? 1 : seen.reduce((sum, ms) => sum + ms, 0) / seen.length;
    const cost = (file: string): number => (known[file] ?? average) + PER_FILE_MS;

    const wanted = asked ?? sharesFor(availableParallelism(), loadavg()[0] ?? 0);
    const alone = files.filter((file) => ALONE.has(file));
    const together = files.filter((file) => !ALONE.has(file));
    const count = Math.max(1, Math.min(wanted, together.length));
    const shares = Array.from({ length: count }, (): Share => ({ files: [], ms: 0 }));
    for (const file of [...together].sort((a, b) => cost(b) - cost(a))) {
      const lightest = shares.reduce((least, share) => (share.ms < least.ms ? share : least));
      lightest.files.push(file);
      lightest.ms += cost(file);
    }

    const started = performance.now();
    const out = join(tmpdir(), `stitchmux-test-shards-${process.pid}`);
    mkdirSync(out, { recursive: true });

    try {
      const runShare = async (share: Share, index: number): Promise<ShareResult> => {
        const junit = join(out, `${index}.xml`);
        const began = performance.now();
        if (lifecycle.signal.aborted) {
          return {
            index,
            share,
            code: lifecycle.stopExitCode() ?? 143,
            output: '',
            junit,
            ms: 0,
          };
        }
        try {
          const result = await runNativeCommand({
            executable: process.execPath,
            args: [
              'test',
              '--timeout',
              '20000',
              ...flags,
              '--reporter=junit',
              `--reporter-outfile=${junit}`,
              ...share.files,
            ],
            cwd: ROOT,
            envPolicy: 'ambient',
            signal: lifecycle.signal,
            group: 'own',
            stop: {
              target: 'group',
              signal: 'SIGTERM',
              graceMs: SHARD_STOP_GRACE_MS,
              killOn: lifecycle.killSignal,
            },
            descendants: 'terminate-after-leader',
            ownerLoss: 'terminate',
            capture: true,
            maxOutputBytes: MAX_SHARD_OUTPUT_BYTES,
            cleanupTimeoutMs: SHARD_CLEANUP_TIMEOUT_MS,
          });
          const decoder = new TextDecoder();
          const rawOutput = `${decoder.decode(result.stdout)}${decoder.decode(result.stderr)}`;
          const code = exitCodeOf(result.exitCode, result.signal);
          const output =
            result.exitCode === null && result.signal !== null
              ? `${rawOutput}${rawOutput.endsWith('\n') || rawOutput === '' ? '' : '\n'}(terminated by ${result.signal})\n`
              : rawOutput;
          return {
            index,
            share,
            code,
            output,
            junit,
            ms: performance.now() - began,
          };
        } catch (error) {
          if (lifecycle.signal.aborted) {
            if (error instanceof NativeCommandError && error.code === 'COMMAND_CLEANUP') {
              console.error(`test-shards: cleanup failed for share ${index + 1}: ${error.message}`);
            }
            return {
              index,
              share,
              code: lifecycle.stopExitCode() ?? 143,
              output: '',
              junit,
              ms: performance.now() - began,
            };
          }
          const detail = error instanceof Error ? error.message : String(error);
          const cause =
            error instanceof Error && error.cause !== undefined
              ? ` (${error.cause instanceof Error ? error.cause.message : String(error.cause)})`
              : '';
          return {
            index,
            share,
            code: 1,
            output: `${detail}${cause}\n`,
            junit,
            ms: performance.now() - began,
          };
        }
      };

      const activeShares = shares.filter((share) => share.files.length > 0);
      const settled = await Promise.allSettled(
        activeShares.map((share, index) => runShare(share, index)),
      );
      const results: ShareResult[] = settled.map((item, index) => {
        if (item.status === 'fulfilled') return item.value;
        const share = activeShares[index] ?? { files: [], ms: 0 };
        return {
          index,
          share,
          code: 1,
          output: `${item.reason instanceof Error ? item.reason.message : String(item.reason)}\n`,
          junit: join(out, `${index}.xml`),
          ms: 0,
        };
      });
      if (alone.length > 0 && !lifecycle.signal.aborted) {
        results.push(await runShare({ files: alone, ms: 0 }, results.length));
      }

      const stopCode = lifecycle.stopExitCode();
      if (stopCode !== null) return stopCode;

      const totals = { pass: 0, fail: 0, skip: 0, files: 0 };
      const timings: Record<string, number> = { ...known };
      let updatedTimings = false;
      for (const result of results) {
        const number = (word: string): number =>
          Number(new RegExp(`^\\s*(\\d+) ${word}$`, 'm').exec(result.output)?.[1] ?? 0);
        totals.pass += number('pass');
        totals.fail += number('fail');
        totals.skip += number('skip');
        totals.files += Number(/across (\d+) files?/.exec(result.output)?.[1] ?? 0);
        try {
          const perFile = new Map<string, number>();
          for (const test of readFileSync(result.junit, 'utf8').matchAll(/<testcase\b[^>]*>/g)) {
            const file = /\bfile="([^"]+)"/.exec(test[0])?.[1];
            const seconds = Number(/\btime="([\d.]+)"/.exec(test[0])?.[1] ?? 0);
            if (file === undefined) continue;
            const key = relative(ROOT, resolve(ROOT, file));
            if (key.startsWith('..') || isAbsolute(key)) continue;
            perFile.set(key, (perFile.get(key) ?? 0) + seconds * 1000);
          }
          for (const [file, ms] of perFile) {
            timings[file] = Math.round(ms);
            updatedTimings = true;
          }
        } catch {
          // A share that died before writing its report has no timings to keep.
        }
        const head = `share ${result.index + 1}/${results.length}: ${result.share.files.length} files, ${(result.ms / 1000).toFixed(1)}s, exit ${result.code}`;
        if (result.code === 0) console.log(head);
        else {
          console.log(`${head} — FAILED, its output follows`);
          console.log(result.output);
        }
      }
      if (updatedTimings) {
        try {
          mkdirSync(dirname(TIMINGS), { recursive: true });
          writeFileSync(TIMINGS, `${JSON.stringify(timings)}\n`);
        } catch {
          // The timings only make the next deal more even.
        }
      }

      const failed = results.some((result) => result.code !== 0);
      const missing = totals.files !== files.length;
      console.log(`\n ${totals.pass} pass\n ${totals.skip} skip\n ${totals.fail} fail`);
      console.log(
        `Ran ${totals.pass + totals.fail + totals.skip} tests across ${totals.files} files in ${results.length} shares. [${((performance.now() - started) / 1000).toFixed(2)}s]`,
      );
      if (missing)
        console.error(
          `test-shards: ${files.length} files were dealt and ${totals.files} ran — a share ended before its files did`,
        );
      return failed || missing ? 1 : 0;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  } finally {
    lifecycle.dispose();
  }
}

if (import.meta.main && !bootstrapPackageProcess()) {
  process.exitCode = await main(process.argv.slice(2));
}
