import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExecutorErrorKindSchema,
  ExecutorThreadDispositionSchema,
} from 'stitchkit/agent-executor';
import type { AcpPromptOutcomeOverride } from 'stitchkit/agent-executor/acp';
import { z } from 'zod';
import { AntigravityBackgroundTracker } from '../src/agent/antigravity/background.ts';
import {
  AntigravityInteractiveAuthError,
  antigravityStdoutLineFilter,
} from '../src/agent/antigravity/stdoutFilter.ts';
import {
  extractAntigravityExitCode,
  isAntigravityExecuteTool,
  resolveAntigravityToolOutcome,
} from '../src/agent/antigravity/toolExitCode.ts';
import {
  createAntigravityWatchPromptOutcome,
  hasAntigravityPlannerResponseDoneAfter,
  readAntigravityLastStepIndex,
} from '../src/agent/antigravity/turnOutcome.ts';
import {
  type AntigravityTurnOutcomeResult,
  inspectAntigravityTurnOutcome,
} from '../src/agent/antigravity/turnOutcomeParse.ts';
import { instance, present } from './helpers/present.ts';

// Exact mirror of StitchKit's strict runtime schema for AcpWatchPromptOutcome overrides.
const StrictAcpPromptOutcomeOverrideSchema = z.strictObject({
  outcome: z.literal('failed').optional(),
  errorKind: ExecutorErrorKindSchema,
  message: z.string().min(1),
  threadDisposition: ExecutorThreadDispositionSchema.optional(),
});

const USER_INPUT_STEP = 1;
const PLANNER_RESPONSE_STEP = 15;
const ERROR_MESSAGE_STEP = 17;
const STEP_STATUS_RUNNING = 2;
const STEP_STATUS_DONE = 3;

const FIXED_NOW_MS = Date.parse('2026-12-10T10:00:00.000Z');
const VERIFICATION_URL =
  'https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn';
const CLASSIC_VERIFICATION_URL =
  'https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn';

interface StepRowInput {
  readonly idx: number;
  readonly stepType: number;
  readonly status?: number | null;
  readonly payload?: string | Uint8Array | null;
}

function withTempProfile(
  fn: (dataDir: string) => void | Promise<void>,
): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-agy-outcome-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      return result.finally(cleanup);
    }
    cleanup();
  } catch (error) {
    cleanup();
    throw error;
  }
}

function writeConversationDb(
  dataDir: string,
  sessionId: string,
  rows: readonly StepRowInput[],
  options: { wal?: boolean; omitStatusColumn?: boolean; omitStepsTable?: boolean } = {},
): string {
  const convDir = join(dataDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${sessionId}.db`);
  const db = new Database(dbPath, { create: true });
  try {
    if (options.wal) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    if (!options.omitStepsTable) {
      if (options.omitStatusColumn) {
        db.exec(
          'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB)',
        );
      } else {
        db.exec(
          'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER, step_payload BLOB)',
        );
      }
      const stmt = options.omitStatusColumn
        ? db.prepare(
            'INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?1, ?2, ?3)',
          )
        : db.prepare(
            'INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?1, ?2, ?3, ?4)',
          );
      for (const row of rows) {
        const blob =
          row.payload === undefined || row.payload === null
            ? null
            : typeof row.payload === 'string'
              ? new TextEncoder().encode(row.payload)
              : row.payload;
        if (options.omitStatusColumn) {
          stmt.run(row.idx, row.stepType, blob);
        } else {
          stmt.run(row.idx, row.stepType, row.status ?? STEP_STATUS_DONE, blob);
        }
      }
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function buildVerificationPayload(
  validationUrl: string | undefined,
  compact: boolean,
): string {
  const body = {
    error: {
      code: 403,
      message: 'Verify your account to continue (nested braces {ignored} inside string).',
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: validationUrl === undefined ? {} : { validation_url: validationUrl },
        },
      ],
    },
  };
  const json = compact ? JSON.stringify(body) : JSON.stringify(body, null, 2);
  return `Error 403, Message: Verify your account, Status: PERMISSION_DENIED\n${json}\ngoroutine 1 [running]:\nstack...`;
}

function assertStrictOverride(
  override: AcpPromptOutcomeOverride | undefined,
): AcpPromptOutcomeOverride {
  expect(override).toBeDefined();
  const parsed = StrictAcpPromptOutcomeOverrideSchema.parse(override);
  const keys = Object.keys(present(override, 'an override'));
  for (const forbidden of [
    'resetsAt',
    'validationUrl',
    'transientResume',
    'retryable',
    'code',
  ]) {
    expect(keys).not.toContain(forbidden);
  }
  return parsed;
}

describe('turnOutcome: SQLite trajectory inspection and strict AcpPromptOutcomeOverride', () => {
  test('classifies all 6 error classes with exact resetsAt, threadDisposition, validationUrl, transientResume, and strict overrides', async () => {
    await withTempProfile(async (dataDir) => {
      const sessionId = 'session-all-errors';
      const observed: AntigravityTurnOutcomeResult[] = [];
      const watch = createAntigravityWatchPromptOutcome({
        dataDir,
        now: () => FIXED_NOW_MS,
        onOutcome: (meta) => observed.push(meta),
      });

      // 1a. QUOTA_EXHAUSTED with ISO quotaResetTimeStamp.
      writeConversationDb(dataDir, sessionId, [
        { idx: 0, stepType: USER_INPUT_STEP, payload: 'hi' },
      ]);
      let check = await watch({ sessionId, turnId: 't-quota-iso', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        { idx: 1, stepType: USER_INPUT_STEP, payload: 'next' },
        {
          idx: 2,
          stepType: ERROR_MESSAGE_STEP,
          payload:
            'Error 429, Message: Quota exhausted, Status: RESOURCE_EXHAUSTED, details:[reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-12-10T14:30:00Z]',
        },
      ]);
      const quotaIsoOverride = assertStrictOverride(
        await check({ stopReason: 'end_turn' }),
      );
      expect(quotaIsoOverride.errorKind).toBe('rateLimited');
      expect(quotaIsoOverride.threadDisposition).toBe('reusable');
      expect(observed.at(-1)).toMatchObject({
        code: 'quota-exhausted',
        resetsAt: '2026-12-10T14:30:00Z',
        retryable: true,
      });

      // 1b. QUOTA_EXHAUSTED with Go duration quotaResetDelay.
      check = await watch({ sessionId, turnId: 't-quota-delay', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 3,
          stepType: ERROR_MESSAGE_STEP,
          payload:
            '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED","metadata":{"quotaResetDelay":"1h30m15s"}}]}}',
        },
      ]);
      assertStrictOverride(await check({ stopReason: 'end_turn' }));
      expect(observed.at(-1)).toMatchObject({
        code: 'quota-exhausted',
        resetsAt: '2026-12-10T11:30:15.000Z',
        retryable: true,
      });

      // 1c. stopReason: "refusal" with "Resets in 4m42s." in text.
      check = await watch({ sessionId, turnId: 't-refusal', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 4,
          stepType: ERROR_MESSAGE_STEP,
          payload: 'RESOURCE_EXHAUSTED (code 429): Quota reached. Resets in 4m42s.',
        },
      ]);
      assertStrictOverride(await check({ stopReason: 'refusal' }));
      expect(observed.at(-1)).toMatchObject({
        code: 'quota-exhausted',
        resetsAt: '2026-12-10T10:04:42.000Z',
        retryable: true,
      });

      // 2. INVALID_THINKING_SIGNATURE -> threadDisposition: 'broken'.
      for (const [idx, payload] of [
        [
          5,
          'Error 400, Message: messages.2.content.0.thinking.signature: Field required, Status: INVALID_ARGUMENT',
        ],
        [
          6,
          'Error 400, Message: messages.4.content.1: Invalid `signature` in `thinking` block, Status: INVALID_ARGUMENT',
        ],
      ] as const) {
        check = await watch({ sessionId, turnId: `t-sig-${idx}`, generation: 1 });
        writeConversationDb(dataDir, sessionId, [
          { idx, stepType: ERROR_MESSAGE_STEP, payload },
        ]);
        const sigOverride = assertStrictOverride(await check({ stopReason: 'end_turn' }));
        expect(sigOverride.errorKind).toBe('restartRecommended');
        expect(sigOverride.threadDisposition).toBe('broken');
        expect(observed.at(-1)).toMatchObject({
          code: 'invalid-thinking-signature',
          retryable: true,
        });
      }

      // 3. 403 PERMISSION_DENIED + VALIDATION_REQUIRED (pretty, compact, and untrusted URL rejections).
      const urlCases = [
        [7, VERIFICATION_URL, false, VERIFICATION_URL],
        [8, CLASSIC_VERIFICATION_URL, true, CLASSIC_VERIFICATION_URL],
        [
          9,
          'http://accounts.google.com/v3/signin/continue?plt=insecure',
          false,
          undefined,
        ],
        [
          10,
          'https://accounts.google.com.example.invalid/v3/signin/continue?plt=spoof',
          false,
          undefined,
        ],
        [
          11,
          'https://accounts.google.com/v3/signin/continue?plt=ctrl\u0007',
          false,
          undefined,
        ],
      ] as const;
      for (const [idx, url, compact, expectedUrl] of urlCases) {
        check = await watch({ sessionId, turnId: `t-verify-${idx}`, generation: 1 });
        writeConversationDb(dataDir, sessionId, [
          {
            idx,
            stepType: ERROR_MESSAGE_STEP,
            payload: buildVerificationPayload(url, compact),
          },
        ]);
        const verifyOverride = assertStrictOverride(
          await check({ stopReason: 'end_turn' }),
        );
        expect(verifyOverride.errorKind).toBe('authRequired');
        expect(verifyOverride.threadDisposition).toBe('reusable');
        expect(observed.at(-1)?.code).toBe('validation-required');
        expect(observed.at(-1)?.retryable).toBe(false);
        expect(observed.at(-1)?.validationUrl).toBe(expectedUrl);
      }

      // 4. Rate limit (429 / RESOURCE_EXHAUSTED) with retryDelay Go duration.
      check = await watch({ sessionId, turnId: 't-rate-limit', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 12,
          stepType: ERROR_MESSAGE_STEP,
          payload:
            'Error 429, Message: Too many requests, Status: RESOURCE_EXHAUSTED, details:[retryDelay:12.5s]',
        },
      ]);
      const rlOverride = assertStrictOverride(await check({ stopReason: 'end_turn' }));
      expect(rlOverride.errorKind).toBe('rateLimited');
      expect(observed.at(-1)).toMatchObject({
        code: 'rate-limit',
        resetsAt: '2026-12-10T10:00:12.500Z',
        retryable: true,
      });

      // 5a. 404 AFTER PLANNER_RESPONSE in the same turn -> transient-404 with transientResume: true.
      check = await watch({ sessionId, turnId: 't-404-after', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        { idx: 13, stepType: PLANNER_RESPONSE_STEP, payload: 'partial answer' },
        {
          idx: 14,
          stepType: ERROR_MESSAGE_STEP,
          payload:
            'Error 404, Message: Requested entity was not found., Status: NOT_FOUND',
        },
      ]);
      const transientOverride = assertStrictOverride(
        await check({ stopReason: 'end_turn' }),
      );
      expect(transientOverride.errorKind).toBe('restartRecommended');
      expect(observed.at(-1)).toMatchObject({
        code: 'transient-404',
        transientResume: true,
        retryable: true,
      });

      // 5b. 404 BEFORE PLANNER_RESPONSE -> api-error, NOT transientResume, NOT retryable.
      check = await watch({ sessionId, turnId: 't-404-before', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        { idx: 15, stepType: USER_INPUT_STEP, payload: 'new turn' },
        {
          idx: 16,
          stepType: ERROR_MESSAGE_STEP,
          payload: 'Error 404, Message: Unknown model., Status: NOT_FOUND',
        },
      ]);
      const hard404Override = assertStrictOverride(
        await check({ stopReason: 'end_turn' }),
      );
      expect(hard404Override.errorKind).toBe('unhandled');
      expect(observed.at(-1)?.code).toBe('api-error');
      expect(observed.at(-1)?.transientResume).toBeUndefined();
      expect(observed.at(-1)?.retryable).toBe(false);

      // 6. Upstream 5xx -> upstream-5xx, retryable: true.
      check = await watch({ sessionId, turnId: 't-502', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 17,
          stepType: ERROR_MESSAGE_STEP,
          payload: 'Error 502, Message: Bad Gateway, Status: 502 Bad Gateway',
        },
      ]);
      const fiveXxOverride = assertStrictOverride(
        await check({ stopReason: 'end_turn' }),
      );
      expect(fiveXxOverride.errorKind).toBe('restartRecommended');
      expect(observed.at(-1)).toMatchObject({
        code: 'upstream-5xx',
        retryable: true,
      });

      // 7. Normal PLANNER_RESPONSE DONE -> fail-open (undefined).
      check = await watch({ sessionId, turnId: 't-ok', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 18,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'all good',
        },
      ]);
      expect(await check({ stopReason: 'end_turn' })).toBeUndefined();
    });
  });

  test('tracks turn baselines across steered generations and rejects replaced DB identity', async () => {
    await withTempProfile(async (dataDir) => {
      const sessionId = 'session-steered';
      const observed: AntigravityTurnOutcomeResult[] = [];
      const watch = createAntigravityWatchPromptOutcome({
        dataDir,
        now: () => FIXED_NOW_MS,
        onOutcome: (meta) => observed.push(meta),
      });

      // Generation 1 produces PLANNER_RESPONSE, then steered generation 2 hits 404 -> transient-404.
      writeConversationDb(dataDir, sessionId, [
        { idx: 0, stepType: USER_INPUT_STEP, payload: 'hi' },
      ]);
      const gen1Check = await watch({ sessionId, turnId: 'turn-steer', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 1,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'working...',
        },
      ]);
      const gen2Check = await watch({ sessionId, turnId: 'turn-steer', generation: 2 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 2,
          stepType: ERROR_MESSAGE_STEP,
          payload: 'Error 404, Message: Edge hiccup., Status: NOT_FOUND',
        },
      ]);
      expect(await gen1Check({ stopReason: 'end_turn' })).toBeDefined();
      assertStrictOverride(await gen2Check({ stopReason: 'end_turn' }));
      expect(observed.at(-1)).toMatchObject({
        code: 'transient-404',
        transientResume: true,
        retryable: true,
      });

      // Earlier error in gen 1 is NOT re-reported by steered gen 2 when gen 2 adds no error.
      const gen1Err = await watch({ sessionId, turnId: 'turn-recover', generation: 1 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 3,
          stepType: ERROR_MESSAGE_STEP,
          payload: 'Error 503, Message: Unavailable, Status: UNAVAILABLE',
        },
      ]);
      const gen2Ok = await watch({ sessionId, turnId: 'turn-recover', generation: 2 });
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 4,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'recovered',
        },
      ]);
      expect(await gen1Err({ stopReason: 'end_turn' })).toBeUndefined();
      expect(await gen2Ok({ stopReason: 'end_turn' })).toBeUndefined();

      // Replaced DB inode between watch and check -> fail-open (undefined).
      const beforeReplaceCheck = await watch({
        sessionId,
        turnId: 'turn-inode',
        generation: 1,
      });
      const dbPath = join(dataDir, 'conversations', `${sessionId}.db`);
      const tempSwap = join(dataDir, 'conversations', `${sessionId}.swap.db`);
      const swapDb = new Database(tempSwap, { create: true });
      swapDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER, step_payload BLOB)',
      );
      swapDb
        .prepare('INSERT INTO steps VALUES (10, 17, 3, ?)')
        .run(new TextEncoder().encode('Error 500, Message: Foreign, Status: INTERNAL'));
      swapDb.close();
      unlinkSync(dbPath);
      renameSync(tempSwap, dbPath);
      expect(await beforeReplaceCheck({ stopReason: 'end_turn' })).toBeUndefined();
    });
  });

  test('stays fail-open on missing DB, missing steps table, invalid sessionId, symlinks, and works with WAL DBs', async () => {
    await withTempProfile(async (dataDir) => {
      const watch = createAntigravityWatchPromptOutcome({
        dataDir,
        now: () => FIXED_NOW_MS,
      });

      // Missing DB: end_turn -> undefined, refusal -> quota-exhausted.
      const missingCheck = await watch({
        sessionId: 'no-such-session',
        turnId: 't1',
        generation: 1,
      });
      expect(await missingCheck({ stopReason: 'end_turn' })).toBeUndefined();
      const refusalOverride = assertStrictOverride(
        await missingCheck({ stopReason: 'refusal' }),
      );
      expect(refusalOverride.errorKind).toBe('rateLimited');

      // Invalid session ID (path traversal) -> fail-open.
      const traversalCheck = await watch({
        sessionId: '../escape',
        turnId: 't2',
        generation: 1,
      });
      expect(await traversalCheck({ stopReason: 'end_turn' })).toBeUndefined();

      // DB without `steps` table -> fail-open.
      writeConversationDb(dataDir, 'no-steps-table', [], { omitStepsTable: true });
      const noTableCheck = await watch({
        sessionId: 'no-steps-table',
        turnId: 't3',
        generation: 1,
      });
      expect(await noTableCheck({ stopReason: 'end_turn' })).toBeUndefined();

      // Symlinked conversation DB -> refused (must NOT read target DB error).
      const outsideDir = mkdtempSync(join(tmpdir(), 'stitchmux-agy-outside-'));
      try {
        const outsideDb = writeConversationDb(outsideDir, 'target', [
          {
            idx: 1,
            stepType: ERROR_MESSAGE_STEP,
            payload: 'Error 500, Message: Outside secret error, Status: INTERNAL',
          },
        ]);
        const convDir = join(dataDir, 'conversations');
        mkdirSync(convDir, { recursive: true });
        symlinkSync(outsideDb, join(convDir, 'symlink-session.db'));
        const symlinkCheck = await watch({
          sessionId: 'symlink-session',
          turnId: 't4',
          generation: 1,
        });
        expect(await symlinkCheck({ stopReason: 'end_turn' })).toBeUndefined();
        expect(
          hasAntigravityPlannerResponseDoneAfter(dataDir, 'symlink-session', -1),
        ).toBe(false);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }

      // WAL mode DB created after watch() (first turn of a fresh session).
      const walSession = 'wal-session';
      const walCheck = await watch({
        sessionId: walSession,
        turnId: 't5',
        generation: 1,
      });
      writeConversationDb(
        dataDir,
        walSession,
        [
          {
            idx: 0,
            stepType: ERROR_MESSAGE_STEP,
            payload: 'Error 503, Message: Upstream busy, Status: UNAVAILABLE',
          },
        ],
        { wal: true },
      );
      const walOverride = assertStrictOverride(
        await walCheck({ stopReason: 'end_turn' }),
      );
      expect(walOverride.errorKind).toBe('restartRecommended');
    });
  });

  test('hasAntigravityPlannerResponseDoneAfter and readAntigravityLastStepIndex enforce DONE status and trailing-step check', async () => {
    await withTempProfile((dataDir) => {
      const sessionId = 'watchdog-session';
      expect(readAntigravityLastStepIndex(dataDir, sessionId)).toBeNull();
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, -1)).toBe(false);

      // PLANNER_RESPONSE DONE at idx 2 -> true after idx 1, false after idx 2.
      writeConversationDb(dataDir, sessionId, [
        { idx: 1, stepType: USER_INPUT_STEP, status: STEP_STATUS_DONE, payload: 'hi' },
        {
          idx: 2,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'done',
        },
      ]);
      expect(readAntigravityLastStepIndex(dataDir, sessionId)).toBe(2);
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, 1)).toBe(true);
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, 2)).toBe(false);

      // PLANNER_RESPONSE RUNNING -> false.
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 3,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_RUNNING,
          payload: 'partial',
        },
      ]);
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, 2)).toBe(false);

      // Trailing ERROR_MESSAGE after PLANNER_RESPONSE DONE -> false.
      writeConversationDb(dataDir, sessionId, [
        {
          idx: 4,
          stepType: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'reply',
        },
        {
          idx: 5,
          stepType: ERROR_MESSAGE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'Error 500',
        },
      ]);
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, sessionId, 3)).toBe(false);

      // Missing `status` column -> fail-closed false.
      writeConversationDb(
        dataDir,
        'no-status-col',
        [{ idx: 1, stepType: PLANNER_RESPONSE_STEP, payload: 'done' }],
        { omitStatusColumn: true },
      );
      expect(hasAntigravityPlannerResponseDoneAfter(dataDir, 'no-status-col', 0)).toBe(
        false,
      );
    });
  });

  test('pure inspectAntigravityTurnOutcome handles unrecognized ERROR_MESSAGE and normal non-error steps', () => {
    expect(
      inspectAntigravityTurnOutcome({
        stopReason: 'end_turn',
        step: {
          type: PLANNER_RESPONSE_STEP,
          status: STEP_STATUS_DONE,
          payload: 'ok',
          reachedModel: true,
        },
      }),
    ).toBeNull();

    const generic = inspectAntigravityTurnOutcome({
      stopReason: 'end_turn',
      step: {
        type: ERROR_MESSAGE_STEP,
        status: STEP_STATUS_DONE,
        payload: 'opaque failure',
        reachedModel: false,
      },
    });
    expect(generic?.code).toBe('api-error');
    expect(generic?.retryable).toBe(false);
    assertStrictOverride(generic?.override);
  });
});

describe('toolExitCode: structured fields, anchored header parsing, and negative controls', () => {
  test('extracts structured exitCode / exit_code and anchored Command exited with code headers', () => {
    expect(
      extractAntigravityExitCode({ exitCode: 0, stdout: 'Command exited with code 1.' }),
    ).toBe(0);
    expect(extractAntigravityExitCode({ exitCode: 2 })).toBe(2);
    expect(extractAntigravityExitCode({ exit_code: 127 })).toBe(127);
    expect(extractAntigravityExitCode({ exit_code: '42' })).toBe(42);
    expect(
      extractAntigravityExitCode({ output: 'Command exited with code 1.\nfailed' }),
    ).toBe(1);
    expect(extractAntigravityExitCode('Command exited with code 1.')).toBe(1);
    expect(extractAntigravityExitCode('Command exited with code -1')).toBe(-1);
    expect(
      extractAntigravityExitCode(
        'Created At: 2026-12-10T10:00:00+04:00\nCompleted At: 2026-12-10T10:00:01+04:00\nCommand exited with code 1.\nboom',
      ),
    ).toBe(1);
  });

  test('negative controls: arbitrary stdout never spoofs a non-zero exit code', () => {
    // Command succeeded (0) while stdout printed "Exit code: 1".
    const echoedExit = 'Command exited with code 0.\nExit code: 1';
    expect(extractAntigravityExitCode(echoedExit)).toBe(0);
    expect(resolveAntigravityToolOutcome('run_command', echoedExit, 'succeeded')).toEqual(
      {
        outcome: 'succeeded',
        exitCode: 0,
      },
    );

    // Command succeeded (0) while stdout echoed another "Command exited with code 1." line.
    const echoedHeader = 'Command exited with code 0.\nCommand exited with code 1.';
    expect(extractAntigravityExitCode(echoedHeader)).toBe(0);
    expect(resolveAntigravityToolOutcome('Bash', echoedHeader, 'succeeded')).toEqual({
      outcome: 'succeeded',
      exitCode: 0,
    });

    // Unanchored "Command exited with code 1." on a later stdout line is ignored.
    expect(
      extractAntigravityExitCode('hello world\nCommand exited with code 1.'),
    ).toBeNull();
    expect(extractAntigravityExitCode('Exit code: 1')).toBeNull();
    expect(
      extractAntigravityExitCode('Command exited with code 1 extra text'),
    ).toBeNull();
  });

  test('resolveAntigravityToolOutcome promotes non-zero execute tools to failed and leaves non-execute tools untouched', () => {
    for (const tool of ['run_command', 'Bash', 'exec_command', 'shell', 'local_shell']) {
      expect(isAntigravityExecuteTool(tool)).toBe(true);
      expect(
        resolveAntigravityToolOutcome(
          tool,
          'Command exited with code 1.\nerror',
          'succeeded',
        ),
      ).toEqual({
        outcome: 'failed',
        exitCode: 1,
      });
      expect(resolveAntigravityToolOutcome(tool, { exit_code: 0 }, 'succeeded')).toEqual({
        outcome: 'succeeded',
        exitCode: 0,
      });
    }

    // Non-execute tools ignore exit code text even when it starts with the header.
    expect(isAntigravityExecuteTool('read_file')).toBe(false);
    expect(
      resolveAntigravityToolOutcome(
        'read_file',
        'Command exited with code 1.',
        'succeeded',
      ),
    ).toEqual({
      outcome: 'succeeded',
      exitCode: null,
    });
  });

  test('AntigravityBackgroundTracker reuses extractAntigravityExitCode for header-only command outputs', () => {
    const tracker = new AntigravityBackgroundTracker();
    tracker.recordToolCall(
      'call-bg-1',
      'run_command',
      { CommandLine: 'sh -c "exit 17"', IsDaemon: true },
      '/tmp',
      '2026-12-10T10:00:00.000Z',
    );
    tracker.recordToolResult(
      'call-bg-1',
      'run_command',
      'Created At: 2026-12-10T10:00:00Z\nCompleted At: 2026-12-10T10:00:01Z\nCommand exited with code 17.\nboom',
      'failed',
      '2026-12-10T10:00:01.000Z',
      [],
    );
    expect(tracker.backgroundTasks[0]?.exitCode).toBe(17);
  });
});

describe('stdoutFilter: JSON-RPC passthrough, banner filtering, and fail-fast OAuth detection', () => {
  test('passes JSON-RPC frames through untouched, including frames whose text mentions OAuth URLs', () => {
    expect(antigravityStdoutLineFilter('{"jsonrpc":"2.0","id":1,"result":{}}')).toBe(
      true,
    );
    expect(
      antigravityStdoutLineFilter('   {"jsonrpc":"2.0","method":"session/update"}'),
    ).toBe(true);
    expect(antigravityStdoutLineFilter('\uFEFF{"jsonrpc":"2.0","id":2}')).toBe(true);
    // Negative control: JSON-RPC frame discussing OAuth URL must NOT throw.
    expect(
      antigravityStdoutLineFilter(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            text: 'Open the following link to authenticate: https://accounts.google.com/o/oauth2/auth?client_id=abc',
          },
        }),
      ),
    ).toBe(true);
  });

  test('drops empty lines and known safe diagnostic banners', () => {
    expect(antigravityStdoutLineFilter('')).toBe(false);
    expect(antigravityStdoutLineFilter('   \t\r')).toBe(false);
    expect(antigravityStdoutLineFilter('\u001b[0m   \u001b[0m')).toBe(false);
    expect(
      antigravityStdoutLineFilter('I1210 10:00:00.123456 12345 server.go:42] starting'),
    ).toBe(false);
    expect(antigravityStdoutLineFilter('[agy] Starting ACP server')).toBe(false);
    expect(antigravityStdoutLineFilter('[antigravity] profile ready')).toBe(false);
    expect(antigravityStdoutLineFilter('Warning: experimental flag enabled')).toBe(false);
    expect(antigravityStdoutLineFilter('(node:12345) ExperimentalWarning: SQLite')).toBe(
      false,
    );
  });

  test('throws actionable AntigravityInteractiveAuthError on OAuth prompts without leaking query params', () => {
    const prompts = [
      'Open the following link to authenticate:',
      'Open this link in a browser to log in:',
      'https://accounts.google.com/o/oauth2/auth?client_id=secret-id&state=secret-state',
      '\u001b[36mhttps://accounts.google.com/o/oauth2/auth?code_challenge=xyz\u001b[0m',
    ];
    for (const line of prompts) {
      let caught: unknown;
      try {
        antigravityStdoutLineFilter(line);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AntigravityInteractiveAuthError);
      expect(caught).toBeInstanceOf(Error);
      const message = instance(caught, Error).message;
      expect(message).toContain('OAuth');
      expect(message).not.toContain('secret-id');
      expect(message).not.toContain('secret-state');
      expect(message).not.toContain('code_challenge');
    }
  });

  test('passes unknown non-JSON lines through so the JSON-RPC parser fails closed', () => {
    expect(antigravityStdoutLineFilter('fatal error: unexpected runtime panic')).toBe(
      true,
    );
  });
});
