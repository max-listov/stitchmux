#!/usr/bin/env bun
/**
 * The complete local gate: lint, the publication check, types, the test suite, the packed client.
 *
 * Two things make it the length of its slowest part rather than the sum of them. The steps do not
 * depend on each other, so they run at once; the tests run in several processes
 * (`test-shards.ts`). And a tree that has passed is not asked again: a green run on a clean
 * checkout leaves a receipt under the repository's git directory, named by the tree it checked, and
 * `--if-needed` — what the pre-push hook runs — passes at once for a tree that has one. A release
 * pushes its commit and then its tag: the same tree, gated once.
 *
 * The receipt is of a TREE, not of a commit or a branch, and is written only when the checkout was
 * clean when the run began and is the same tree when it ends — a change made while the gate ran was
 * not checked by it. It is local and untracked: CI runs the gate itself.
 *
 * Every stage runs through `stitchkit/process` in its own process group with `ownerLoss:
 * 'terminate'` and `descendants: 'terminate-after-leader'`, so stopping the gate by signal or
 * killing it abruptly stops every stage and its descendants within seconds.
 *
 *   bun scripts/gate.ts                 run everything; leave a receipt when the tree is clean
 *   bun scripts/gate.ts --if-needed [SHA…]   pass when every named commit's tree (HEAD's when none
 *                                       is named) has a receipt and the checkout is clean; else run
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import { NativeCommandError, runNativeCommand } from 'stitchkit/process';
import { bootstrapPackageProcess } from 'stitchkit/process/bootstrap';
import { enterCheckRunner } from './checkRunner.ts';

const ROOT = resolve(import.meta.dir, '..');
const MAX_STEP_OUTPUT_BYTES = 32 * 1024 * 1024;
const STEP_STOP_GRACE_MS = 2_000;
const STEP_CLEANUP_TIMEOUT_MS = 5_000;
const PARENT_POLL_MS = 250;

export type GateStep = readonly [name: string, argv: readonly [string, ...string[]]];

export interface RunGateOptions {
  steps?: readonly GateStep[];
  cwd?: string;
  writeReceipt?: boolean;
}

const DEFAULT_GATE_STEPS: readonly GateStep[] = [
  ['lint', ['bunx', 'biome', 'check', '--error-on-warnings', '.']],
  ['publication', [process.execPath, 'scripts/check-publication.ts']],
  ['types', ['bunx', 'tsc', '--noEmit']],
  ['tests', [process.execPath, 'scripts/test-shards.ts']],
  ['packed client', [process.execPath, 'scripts/verify-client.ts']],
];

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

interface GateLifecycle {
  readonly signal: AbortSignal;
  readonly killSignal: AbortSignal;
  stopExitCode(): number | null;
  dispose(): void;
}

function installGateLifecycle(): GateLifecycle {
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
    const onSignal = () => stop(`gate stopped by ${name}`, signalExitCode(name));
    listeners.set(name, onSignal);
    process.on(name, onSignal);
  }

  parentWatcher =
    initialPpid > 1
      ? setInterval(() => {
          if (process.ppid !== initialPpid) {
            stop('gate parent exited', signalExitCode('SIGTERM'));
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

const git = (...args: string[]): string | null => {
  const run = Bun.spawnSync(['git', '-C', ROOT, ...args], { stdout: 'pipe', stderr: 'ignore' });
  return run.exitCode === 0 ? run.stdout.toString().trim() : null;
};
const receiptDir = (): string | null => {
  const dir = git('rev-parse', '--absolute-git-dir');
  return dir === null ? null : join(dir, 'stitchmux-gate');
};
/** The tree of a commit, and only when the checkout holds nothing else: what a run would check. */
const cleanTree = (commit = 'HEAD'): string | null =>
  git('status', '--porcelain') === '' ? git('rev-parse', `${commit}^{tree}`) : null;

interface StepOutcome {
  name: string;
  code: number;
  output: string;
  seconds: number;
}

export async function runGate(options: RunGateOptions = {}): Promise<number> {
  const cwd = options.cwd ?? ROOT;
  const steps = options.steps ?? DEFAULT_GATE_STEPS;
  const writeReceipt = options.writeReceipt ?? options.steps === undefined;
  const before = writeReceipt ? cleanTree() : null;
  const started = performance.now();
  const lifecycle = installGateLifecycle();

  try {
    const settled = await Promise.allSettled(
      steps.map(async ([name, [executable, ...stepArgs]]): Promise<StepOutcome> => {
        const began = performance.now();
        if (lifecycle.signal.aborted) {
          return { name, code: lifecycle.stopExitCode() ?? 143, output: '', seconds: 0 };
        }
        try {
          const result = await runNativeCommand({
            executable,
            args: stepArgs,
            cwd,
            envPolicy: 'ambient',
            signal: lifecycle.signal,
            group: 'own',
            stop: {
              target: 'group',
              signal: 'SIGTERM',
              graceMs: STEP_STOP_GRACE_MS,
              killOn: lifecycle.killSignal,
            },
            descendants: 'terminate-after-leader',
            ownerLoss: 'terminate',
            capture: true,
            maxOutputBytes: MAX_STEP_OUTPUT_BYTES,
            cleanupTimeoutMs: STEP_CLEANUP_TIMEOUT_MS,
          });
          const decoder = new TextDecoder();
          const rawOutput = `${decoder.decode(result.stdout)}${decoder.decode(result.stderr)}`;
          const code = exitCodeOf(result.exitCode, result.signal);
          const output =
            result.exitCode === null && result.signal !== null
              ? `${rawOutput}${rawOutput.endsWith('\n') || rawOutput === '' ? '' : '\n'}(terminated by ${result.signal})\n`
              : rawOutput;
          return {
            name,
            code,
            output,
            seconds: (performance.now() - began) / 1000,
          };
        } catch (error) {
          if (lifecycle.signal.aborted) {
            if (error instanceof NativeCommandError && error.code === 'COMMAND_CLEANUP') {
              console.error(`gate: cleanup failed for ${name}: ${error.message}`);
            }
            return {
              name,
              code: lifecycle.stopExitCode() ?? 143,
              output: '',
              seconds: (performance.now() - began) / 1000,
            };
          }
          const detail = error instanceof Error ? error.message : String(error);
          const cause =
            error instanceof Error && error.cause !== undefined
              ? ` (${error.cause instanceof Error ? error.cause.message : String(error.cause)})`
              : '';
          return {
            name,
            code: 1,
            output: `${detail}${cause}\n`,
            seconds: (performance.now() - began) / 1000,
          };
        }
      }),
    );

    const stopCode = lifecycle.stopExitCode();
    if (stopCode !== null) return stopCode;

    const results = settled.map((item, index): StepOutcome => {
      if (item.status === 'fulfilled') return item.value;
      const step = steps[index];
      return {
        name: step?.[0] ?? `step-${index + 1}`,
        code: 1,
        output: `${item.reason instanceof Error ? item.reason.message : String(item.reason)}\n`,
        seconds: 0,
      };
    });

    for (const step of results) {
      console.log(
        `\n== ${step.name}: ${step.code === 0 ? 'ok' : 'FAILED'} in ${step.seconds.toFixed(1)}s`,
      );
      // A passing step is its last lines; a failing one is everything it said.
      console.log(
        step.code === 0 ? step.output.trimEnd().split('\n').slice(-6).join('\n') : step.output,
      );
    }
    const failed = results.filter((step) => step.code !== 0);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    if (failed.length > 0) {
      console.error(
        `\ngate: FAILED in ${seconds}s — ${failed.map((step) => step.name).join(', ')}`,
      );
      return 1;
    }
    if (writeReceipt) {
      const dir = receiptDir();
      const after = cleanTree();
      if (dir !== null && before !== null && before === after) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, before), `${new Date().toISOString()} in ${seconds}s\n`);
        console.log(`\ngate: ok in ${seconds}s — receipt for tree ${before.slice(0, 12)}`);
      } else {
        console.log(`\ngate: ok in ${seconds}s — no receipt: the checkout is not a clean tree`);
      }
    } else {
      console.log(`\ngate: ok in ${seconds}s`);
    }
    return 0;
  } finally {
    lifecycle.dispose();
  }
}

async function main(args: string[]): Promise<number> {
  if (args[0] === '--if-needed') {
    const dir = receiptDir();
    const head = git('rev-parse', 'HEAD^{tree}');
    const trees = (args.length > 1 ? args.slice(1) : ['HEAD']).map((commit) =>
      git('rev-parse', `${commit}^{tree}`),
    );
    // Only what is checked out can be run, so only that can be vouched for: a pushed commit that is
    // not the checkout's tree is gated by running the gate on what is here, as before.
    const vouched =
      dir !== null &&
      head !== null &&
      cleanTree() !== null &&
      trees.every((tree) => tree !== null && tree === head && existsSync(join(dir, tree)));
    if (vouched) {
      console.log(
        `gate: tree ${head.slice(0, 12)} already passed (${readFileSync(join(dir, head), 'utf8').trim()})`,
      );
      return 0;
    }
  }

  enterCheckRunner(ROOT, 'stitchmux-gate', 'gate');
  return runGate();
}

if (import.meta.main && !bootstrapPackageProcess()) {
  process.exitCode = await main(process.argv.slice(2));
}
