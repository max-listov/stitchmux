#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { processEnv } from '../src/env.ts';
/**
 * Fail-closed exact-SHA CI proof planner for `.github/workflows/ci.yml`.
 *
 * Uses only Node/Bun built-ins so the `plan` job runs in seconds without `bun install`.
 *
 * - `workflow_dispatch` and `pull_request` ALWAYS run full verification (`runChecks: true`).
 * - `push` (to `main` or `refs/tags/v*`) reuses a prior completed `success` run of the same
 *   workflow for the exact 40-hex commit SHA ONLY when that run is a different run id, came from
 *   `workflow_dispatch` or `push` (never `pull_request`), and executed every required verification
 *   job (`ci` on `ubuntu-*`, `darwin-native` and `darwin-oldest` on a Mac, `smoke`) to
 *   `conclusion: "success"` (never `skipped`).
 * - Any GitHub API error on `push` falls back fail-safe to `runChecks: true`.
 */
import { isRecord } from '../src/util/record.ts';
import { parseTestTimingsMap } from './testShares.ts';

const REQUIRED_VERIFICATION_JOBS = [
  'ci',
  'darwin-native',
  'darwin-oldest',
  'smoke',
] as const;
const ALLOWED_PROOF_EVENTS = new Set(['workflow_dispatch', 'push']);
/** GitHub names its Mac images after macOS, and the one with the newest macOS after its Xcode. */
const MAC_LABEL = /^(macos|xcode)-/i;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_PATTERN = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const MAX_CANDIDATE_RUNS = 10;
const DEFAULT_API_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;

export interface WorkflowRunRecord {
  readonly id: number;
  readonly head_sha: string;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface WorkflowJobRecord {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly labels: readonly string[];
}

export interface CiProofInput {
  readonly event: string;
  readonly sha: string;
  readonly currentRunId: number;
  readonly repository: string;
  readonly workflow: string;
}

export interface CiProofDecision {
  readonly runChecks: boolean;
  readonly reusedRunId: number | null;
  readonly reason: string;
}

export interface CiProofQuery {
  listRuns(input: {
    readonly repository: string;
    readonly workflow: string;
    readonly sha: string;
  }): Promise<readonly WorkflowRunRecord[]>;
  listJobs(input: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly WorkflowJobRecord[]>;
}

export function parseWorkflowRuns(raw: unknown): WorkflowRunRecord[] {
  const list =
    isRecord(raw) && Array.isArray(raw.workflow_runs) ? raw.workflow_runs : raw;
  if (!Array.isArray(list)) {
    throw new Error('GitHub workflow runs response is not an array');
  }
  return list.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`workflow_runs[${index}] is not an object`);
    }
    const { id, head_sha, event, status, conclusion } = item;
    if (
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      typeof head_sha !== 'string' ||
      typeof event !== 'string' ||
      typeof status !== 'string' ||
      (conclusion !== null && typeof conclusion !== 'string')
    ) {
      throw new Error(`workflow_runs[${index}] has invalid field types`);
    }
    return { id, head_sha, event, status, conclusion };
  });
}

export function parseWorkflowJobs(raw: unknown): WorkflowJobRecord[] {
  const list = isRecord(raw) && Array.isArray(raw.jobs) ? raw.jobs : raw;
  if (!Array.isArray(list)) {
    throw new Error('GitHub workflow jobs response is not an array');
  }
  return list.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`jobs[${index}] is not an object`);
    }
    const { name, status, conclusion, labels } = item;
    if (
      typeof name !== 'string' ||
      typeof status !== 'string' ||
      (conclusion !== null && typeof conclusion !== 'string') ||
      !Array.isArray(labels) ||
      !labels.every((label): label is string => typeof label === 'string')
    ) {
      throw new Error(`jobs[${index}] has invalid field types`);
    }
    return { name, status, conclusion, labels };
  });
}

/**
 * Verify that a completed workflow run's jobs genuinely executed every required verification lane
 * (not skipped) on its expected platform class (`ci` on Ubuntu, `darwin-*` on macOS, `smoke`).
 */
export function runProvesExactSha(jobs: readonly WorkflowJobRecord[]): {
  readonly ok: boolean;
  readonly reason: string;
} {
  for (const required of REQUIRED_VERIFICATION_JOBS) {
    const matching = jobs.filter((job) => job.name === required);
    if (matching.length === 0) {
      return { ok: false, reason: `missing required job '${required}'` };
    }
    for (const job of matching) {
      if (job.status !== 'completed' || job.conclusion !== 'success') {
        return {
          ok: false,
          reason: `job '${required}' ended ${job.conclusion ?? job.status} (required completed/success)`,
        };
      }
      if (required === 'ci' && !job.labels.some((label) => /^ubuntu-/i.test(label))) {
        return {
          ok: false,
          reason: `job 'ci' ran on [${job.labels.join(', ')}] instead of an Ubuntu Linux runner`,
        };
      }
      if (
        required.startsWith('darwin-') &&
        !job.labels.some((label) => MAC_LABEL.test(label))
      ) {
        return {
          ok: false,
          reason: `job '${required}' ran on [${job.labels.join(', ')}] instead of a macOS runner`,
        };
      }
    }
  }
  return {
    ok: true,
    reason:
      'ci (ubuntu), darwin-native and darwin-oldest (macos), and smoke all succeeded',
  };
}

export async function decideCiProof(
  input: CiProofInput,
  query: CiProofQuery,
  log: (line: string) => void = (line) => console.error(line),
): Promise<CiProofDecision> {
  if (input.event.trim().length === 0) {
    throw new Error('ci-proof: event must be non-empty');
  }
  if (!SHA_PATTERN.test(input.sha)) {
    throw new Error(`ci-proof: invalid commit SHA '${input.sha}'`);
  }
  if (!Number.isSafeInteger(input.currentRunId) || input.currentRunId <= 0) {
    throw new Error(`ci-proof: invalid current run id '${String(input.currentRunId)}'`);
  }
  if (!REPO_PATTERN.test(input.repository)) {
    throw new Error(`ci-proof: invalid repository slug '${input.repository}'`);
  }
  if (!WORKFLOW_PATTERN.test(input.workflow)) {
    throw new Error(`ci-proof: invalid workflow file '${input.workflow}'`);
  }

  if (input.event !== 'push') {
    return {
      runChecks: true,
      reusedRunId: null,
      reason: `event '${input.event}' always runs full verification`,
    };
  }

  let runs: readonly WorkflowRunRecord[];
  try {
    runs = await query.listRuns({
      repository: input.repository,
      workflow: input.workflow,
      sha: input.sha,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(
      `ci-proof: failed to list workflow runs; falling back to full verification (${detail})`,
    );
    return {
      runChecks: true,
      reusedRunId: null,
      reason: `fallback to full verification after run query error: ${detail}`,
    };
  }

  const candidates = runs
    .filter(
      (run) =>
        run.id !== input.currentRunId &&
        run.head_sha === input.sha &&
        run.status === 'completed' &&
        run.conclusion === 'success' &&
        ALLOWED_PROOF_EVENTS.has(run.event),
    )
    .sort((left, right) => right.id - left.id)
    .slice(0, MAX_CANDIDATE_RUNS);

  for (const run of candidates) {
    let jobs: readonly WorkflowJobRecord[];
    try {
      jobs = await query.listJobs({ repository: input.repository, runId: run.id });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log(
        `ci-proof: failed to inspect jobs of run ${run.id}; skipping candidate (${detail})`,
      );
      continue;
    }
    const verdict = runProvesExactSha(jobs);
    if (verdict.ok) {
      return {
        runChecks: false,
        reusedRunId: run.id,
        reason: `reusing verified ${input.workflow} run ${run.id} (${run.event}) for ${input.sha.slice(0, 12)}: ${verdict.reason}`,
      };
    }
    log(`ci-proof: run ${run.id} (${run.event}) did not qualify: ${verdict.reason}`);
  }

  return {
    runChecks: true,
    reusedRunId: null,
    reason: `no prior completed ${input.workflow} run proves ${input.sha.slice(0, 12)}`,
  };
}

async function runGhApiJson(endpoint: string, timeoutMs: number): Promise<unknown> {
  const proc = Bun.spawn(['gh', 'api', endpoint], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill('SIGTERM');
    } catch {
      // Child already exited.
    }
    killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Child already exited.
      }
    }, KILL_GRACE_MS);
    killTimer.unref();
  }, timeoutMs);
  timer.unref();
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`gh api ${endpoint} timed out after ${timeoutMs} ms`);
    }
    if (exitCode !== 0) {
      throw new Error(`gh api ${endpoint} exited ${exitCode}: ${stderr.trim()}`);
    }
    return JSON.parse(stdout);
  } finally {
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
}

function createGhApiQuery(timeoutMs = DEFAULT_API_TIMEOUT_MS): CiProofQuery {
  return {
    async listRuns({ repository, workflow, sha }) {
      const raw = await runGhApiJson(
        `repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${sha}&status=completed&per_page=100`,
        timeoutMs,
      );
      return parseWorkflowRuns(raw);
    },
    async listJobs({ repository, runId }) {
      const raw = await runGhApiJson(
        `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
        timeoutMs,
      );
      return parseWorkflowJobs(raw);
    },
  };
}

export function validateTimingsFile(filePath: string): {
  readonly valid: boolean;
  readonly entries: number;
} {
  if (!existsSync(filePath)) return { valid: false, entries: 0 };
  const map = parseTestTimingsMap(readFileSync(filePath, 'utf8'));
  if (map === null) return { valid: false, entries: 0 };
  const entries = Object.keys(map).length;
  return { valid: entries > 0, entries };
}

function writeGithubOutput(outputPath: string, entries: Record<string, string>): void {
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}\n`);
  appendFileSync(outputPath, lines.join(''));
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args[0] === '--validate-timings') {
    const filePath = args[1];
    if (!filePath) {
      console.error('usage: ci-proof.ts --validate-timings <path>');
      process.exit(2);
    }
    const result = validateTimingsFile(filePath);
    if (processEnv.GITHUB_OUTPUT) {
      writeGithubOutput(processEnv.GITHUB_OUTPUT, {
        present: result.valid ? 'true' : 'false',
      });
    }
    console.log(JSON.stringify(result));
    process.exit(0);
  }

  const event = processEnv.CI_EVENT ?? processEnv.GITHUB_EVENT_NAME ?? '';
  const sha = (processEnv.CI_HEAD_SHA ?? processEnv.GITHUB_SHA ?? '').trim();
  const currentRunId = Number(processEnv.CI_RUN_ID ?? processEnv.GITHUB_RUN_ID ?? '0');
  const repository = (
    processEnv.CI_REPOSITORY ??
    processEnv.GITHUB_REPOSITORY ??
    ''
  ).trim();
  const workflow = (processEnv.CI_WORKFLOW_FILE ?? 'ci.yml').trim();

  const decision = await decideCiProof(
    { event, sha, currentRunId, repository, workflow },
    createGhApiQuery(),
  );
  if (processEnv.GITHUB_OUTPUT) {
    writeGithubOutput(processEnv.GITHUB_OUTPUT, {
      run_checks: decision.runChecks ? 'true' : 'false',
      reused_run_id: decision.reusedRunId === null ? '' : String(decision.reusedRunId),
    });
  }
  console.log(JSON.stringify(decision));
}
