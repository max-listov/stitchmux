import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CiProofQuery,
  decideCiProof,
  parseWorkflowJobs,
  parseWorkflowRuns,
  runProvesExactSha,
  type WorkflowJobRecord,
  type WorkflowRunRecord,
} from '../scripts/ci-proof.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REPO = 'example/stitchmux';
const WORKFLOW = 'ci.yml';
const CI_PROOF_SCRIPT = join(import.meta.dir, '..', 'scripts', 'ci-proof.ts');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fullGreenJobs(overrides?: {
  ci?: Partial<WorkflowJobRecord> | null;
  darwin?: Partial<WorkflowJobRecord> | null;
  oldest?: Partial<WorkflowJobRecord> | null;
  smoke?: Partial<WorkflowJobRecord> | null;
}): WorkflowJobRecord[] {
  const jobs: WorkflowJobRecord[] = [];
  if (overrides?.ci !== null) {
    jobs.push({
      name: 'ci',
      status: 'completed',
      conclusion: 'success',
      labels: ['ubuntu-latest'],
      ...overrides?.ci,
    });
  }
  if (overrides?.darwin !== null) {
    jobs.push({
      name: 'darwin-native',
      status: 'completed',
      conclusion: 'success',
      labels: ['macos-latest'],
      ...overrides?.darwin,
    });
  }
  if (overrides?.oldest !== null) {
    jobs.push({
      name: 'darwin-oldest',
      status: 'completed',
      conclusion: 'success',
      labels: ['macos-15'],
      ...overrides?.oldest,
    });
  }
  if (overrides?.smoke !== null) {
    jobs.push({
      name: 'smoke',
      status: 'completed',
      conclusion: 'success',
      labels: ['ubuntu-latest'],
      ...overrides?.smoke,
    });
  }
  return jobs;
}

function makeQuery(
  runs: readonly WorkflowRunRecord[],
  jobsByRun: Record<number, readonly WorkflowJobRecord[]>,
) {
  const calls: { listRuns: number; listJobs: number[] } = { listRuns: 0, listJobs: [] };
  return {
    calls,
    query: {
      async listRuns() {
        calls.listRuns += 1;
        return runs;
      },
      async listJobs({ runId }) {
        calls.listJobs.push(runId);
        return jobsByRun[runId] ?? [];
      },
    } satisfies CiProofQuery,
  };
}

describe('ci-proof exact-SHA planner', () => {
  test('workflow_dispatch and pull_request always run full verification without reusing prior runs', async () => {
    const { query, calls } = makeQuery(
      [
        {
          id: 100,
          head_sha: SHA_A,
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
        },
      ],
      { 100: fullGreenJobs() },
    );

    for (const event of ['workflow_dispatch', 'pull_request']) {
      const decision = await decideCiProof(
        { event, sha: SHA_A, currentRunId: 200, repository: REPO, workflow: WORKFLOW },
        query,
      );
      expect(decision.runChecks).toBe(true);
      expect(decision.reusedRunId).toBeNull();
    }
    expect(calls.listRuns).toBe(0);
    expect(calls.listJobs).toEqual([]);
  });

  test('push reuses a verified candidate workflow_dispatch run and skips newer short-circuited runs', async () => {
    const { query, calls } = makeQuery(
      [
        {
          id: 101,
          head_sha: SHA_A,
          event: 'workflow_dispatch',
          status: 'completed',
          conclusion: 'success',
        },
        // Newer short-circuited main push where verification jobs were skipped must NEVER satisfy proof.
        {
          id: 102,
          head_sha: SHA_A,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
        },
      ],
      {
        102: fullGreenJobs({
          ci: { conclusion: 'skipped' },
          darwin: { conclusion: 'skipped' },
          smoke: { conclusion: 'skipped' },
        }),
        101: fullGreenJobs(),
      },
    );

    const decision = await decideCiProof(
      {
        event: 'push',
        sha: SHA_A,
        currentRunId: 103,
        repository: REPO,
        workflow: WORKFLOW,
      },
      query,
      () => {},
    );
    expect(decision.runChecks).toBe(false);
    expect(decision.reusedRunId).toBe(101);
    expect(calls.listJobs).toEqual([102, 101]);
  });

  test('rejects PR runs, self runs, wrong SHA, incomplete runs, skipped jobs, and wrong runner OS', async () => {
    const cases: {
      name: string;
      runs: WorkflowRunRecord[];
      jobsByRun: Record<number, WorkflowJobRecord[]>;
    }[] = [
      {
        name: 'pull_request run',
        runs: [
          {
            id: 10,
            head_sha: SHA_A,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 10: fullGreenJobs() },
      },
      {
        name: 'current run id (self)',
        runs: [
          {
            id: 500,
            head_sha: SHA_A,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 500: fullGreenJobs() },
      },
      {
        name: 'different commit SHA',
        runs: [
          {
            id: 11,
            head_sha: SHA_B,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 11: fullGreenJobs() },
      },
      {
        name: 'in-progress run',
        runs: [
          {
            id: 12,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'in_progress',
            conclusion: null,
          },
        ],
        jobsByRun: { 12: fullGreenJobs() },
      },
      {
        name: 'completed failed run',
        runs: [
          {
            id: 17,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'failure',
          },
        ],
        jobsByRun: { 17: fullGreenJobs() },
      },
      {
        name: 'completed cancelled run',
        runs: [
          {
            id: 18,
            head_sha: SHA_A,
            event: 'push',
            status: 'completed',
            conclusion: 'cancelled',
          },
        ],
        jobsByRun: { 18: fullGreenJobs() },
      },
      {
        name: 'macOS-only manual recovery ci job (no Linux sandbox proof)',
        runs: [
          {
            id: 13,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 13: fullGreenJobs({ ci: { labels: ['macos-latest'] } }) },
      },
      {
        name: 'darwin-native on non-macOS runner',
        runs: [
          {
            id: 14,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 14: fullGreenJobs({ darwin: { labels: ['ubuntu-latest'] } }) },
      },
      {
        name: 'darwin-oldest on non-macOS runner',
        runs: [
          {
            id: 19,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 19: fullGreenJobs({ oldest: { labels: ['ubuntu-latest'] } }) },
      },
      {
        name: 'missing darwin-oldest job',
        runs: [
          {
            id: 20,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 20: fullGreenJobs({ oldest: null }) },
      },
      {
        name: 'missing smoke job',
        runs: [
          {
            id: 15,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 15: fullGreenJobs({ smoke: null }) },
      },
      {
        name: 'skipped ci job',
        runs: [
          {
            id: 16,
            head_sha: SHA_A,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        jobsByRun: { 16: fullGreenJobs({ ci: { conclusion: 'skipped' } }) },
      },
    ];

    for (const item of cases) {
      const { query } = makeQuery(item.runs, item.jobsByRun);
      const decision = await decideCiProof(
        {
          event: 'push',
          sha: SHA_A,
          currentRunId: 500,
          repository: REPO,
          workflow: WORKFLOW,
        },
        query,
        () => {},
      );
      expect(decision.runChecks, item.name).toBe(true);
      expect(decision.reusedRunId, item.name).toBeNull();
    }
  });

  test('falls back fail-safe to running checks on API errors and refuses malformed inputs fail-closed', async () => {
    const failingQuery: CiProofQuery = {
      async listRuns() {
        throw new Error('HTTP 503');
      },
      async listJobs() {
        throw new Error('unreachable');
      },
    };
    const decision = await decideCiProof(
      {
        event: 'push',
        sha: SHA_A,
        currentRunId: 500,
        repository: REPO,
        workflow: WORKFLOW,
      },
      failingQuery,
      () => {},
    );
    expect(decision.runChecks).toBe(true);
    expect(decision.reusedRunId).toBeNull();

    const { query } = makeQuery([], {});
    await expect(
      decideCiProof(
        {
          event: 'push',
          sha: 'not-a-sha',
          currentRunId: 1,
          repository: REPO,
          workflow: WORKFLOW,
        },
        query,
      ),
    ).rejects.toThrow(/invalid commit SHA/);
    await expect(
      decideCiProof(
        {
          event: 'push',
          sha: SHA_A,
          currentRunId: 0,
          repository: REPO,
          workflow: WORKFLOW,
        },
        query,
      ),
    ).rejects.toThrow(/invalid current run id/);
    await expect(
      decideCiProof(
        {
          event: 'push',
          sha: SHA_A,
          currentRunId: 1,
          repository: 'bad',
          workflow: WORKFLOW,
        },
        query,
      ),
    ).rejects.toThrow(/invalid repository/);

    expect(() => parseWorkflowRuns({ workflow_runs: [{ id: 'bad' }] })).toThrow();
    expect(() =>
      parseWorkflowJobs({ jobs: [{ name: 'ci', status: 'completed' }] }),
    ).toThrow();
    expect(runProvesExactSha(fullGreenJobs()).ok).toBe(true);
  });

  test('skips a candidate whose listJobs fails and continues to an older qualifying run', async () => {
    const inspected: number[] = [];
    const fallthroughQuery: CiProofQuery = {
      async listRuns() {
        return [
          {
            id: 202,
            head_sha: SHA_A,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
          },
          {
            id: 201,
            head_sha: SHA_A,
            event: 'workflow_dispatch',
            status: 'completed',
            conclusion: 'success',
          },
        ];
      },
      async listJobs({ runId }) {
        inspected.push(runId);
        if (runId === 202) throw new Error('HTTP 502');
        return fullGreenJobs();
      },
    };
    const decision = await decideCiProof(
      {
        event: 'push',
        sha: SHA_A,
        currentRunId: 300,
        repository: REPO,
        workflow: WORKFLOW,
      },
      fallthroughQuery,
      () => {},
    );
    expect(inspected).toEqual([202, 201]);
    expect(decision.runChecks).toBe(false);
    expect(decision.reusedRunId).toBe(201);
  });

  test('CLI entrypoint writes GITHUB_OUTPUT for decision and --validate-timings and fails closed on invalid input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-ci-proof-cli-'));
    tempDirs.push(dir);
    const runCli = (args: string[], env: Record<string, string>) =>
      Bun.spawnSync([process.execPath, CI_PROOF_SCRIPT, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '', ...env },
      });

    const outDispatch = join(dir, 'dispatch.out');
    const dispatch = runCli([], {
      GITHUB_OUTPUT: outDispatch,
      CI_EVENT: 'workflow_dispatch',
      CI_HEAD_SHA: SHA_A,
      CI_RUN_ID: '42',
      CI_REPOSITORY: REPO,
    });
    expect(dispatch.exitCode).toBe(0);
    expect(readFileSync(outDispatch, 'utf8')).toBe('run_checks=true\nreused_run_id=\n');
    expect(JSON.parse(dispatch.stdout.toString())).toMatchObject({
      runChecks: true,
      reusedRunId: null,
    });

    const badSha = runCli([], {
      CI_EVENT: 'push',
      CI_HEAD_SHA: 'bad',
      CI_RUN_ID: '42',
      CI_REPOSITORY: REPO,
    });
    expect(badSha.exitCode).not.toBe(0);

    const validTimings = join(dir, 'valid.json');
    writeFileSync(validTimings, JSON.stringify({ 'test/a.test.ts': 100 }));
    const outValid = join(dir, 'valid.out');
    const checkValid = runCli(['--validate-timings', validTimings], {
      GITHUB_OUTPUT: outValid,
    });
    expect(checkValid.exitCode).toBe(0);
    expect(readFileSync(outValid, 'utf8')).toBe('present=true\n');

    const emptyTimings = join(dir, 'empty.json');
    writeFileSync(emptyTimings, '{}');
    const outEmpty = join(dir, 'empty.out');
    const checkEmpty = runCli(['--validate-timings', emptyTimings], {
      GITHUB_OUTPUT: outEmpty,
    });
    expect(checkEmpty.exitCode).toBe(0);
    expect(readFileSync(outEmpty, 'utf8')).toBe('present=false\n');

    const outMissing = join(dir, 'missing.out');
    const checkMissing = runCli(['--validate-timings', join(dir, 'nope.json')], {
      GITHUB_OUTPUT: outMissing,
    });
    expect(checkMissing.exitCode).toBe(0);
    expect(readFileSync(outMissing, 'utf8')).toBe('present=false\n');

    expect(runCli(['--validate-timings'], {}).exitCode).toBe(2);
  });
});
