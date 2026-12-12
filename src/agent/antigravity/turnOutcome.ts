import type { Database } from 'bun:sqlite';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AcpPromptOutcomeOverride,
  AcpPromptResult,
  AcpWatchPromptOutcome,
} from 'stitchkit/agent-executor/acp';
import { errnoCode, withReadOnlySqlite } from '../../util/sqliteReadOnly.ts';
import { antigravityManagedPath, canonicalAntigravityRoot } from './managedPath.ts';
import {
  type AntigravityLastStep,
  type AntigravityTurnOutcomeResult,
  inspectAntigravityTurnOutcome,
} from './turnOutcomeParse.ts';

export {
  type AntigravityLastStep,
  type AntigravityTurnOutcomeCode,
  type AntigravityTurnOutcomeResult,
  type InspectAntigravityTurnOutcomeInput,
  inspectAntigravityTurnOutcome,
} from './turnOutcomeParse.ts';

const PLANNER_RESPONSE_STEP_TYPE = 15; // CORTEX_STEP_TYPE_PLANNER_RESPONSE
const DONE_STEP_STATUS = 3; // CORTEX_STEP_STATUS_DONE
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const MAX_TRACKED_TURN_BASELINES = 32;

const NATIVE_SESSION_ID_RE = /^[\w-]+$/;

export interface AntigravityWatchPromptOutcomeContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly generation: number;
}

export interface AntigravityWatchPromptOutcomeOptions {
  readonly dataDir: string;
  readonly onOutcome?: (
    meta: AntigravityTurnOutcomeResult,
    ctx: AntigravityWatchPromptOutcomeContext,
  ) => void;
  readonly now?: () => number;
}

interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

interface TurnBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: FileIdentity | undefined;
  readonly startIndex: number;
}

type StepsReadResult<T> =
  | { readonly ok: true; readonly hasSteps: true; readonly value: T }
  | { readonly ok: true; readonly hasSteps: false }
  | { readonly ok: false };

function readConversationSteps<T>(dbPath: string, read: (db: Database) => T): StepsReadResult<T> {
  try {
    return withReadOnlySqlite(
      dbPath,
      (db): StepsReadResult<T> => {
        const hasSteps =
          db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !==
          null;
        return hasSteps
          ? { ok: true, hasSteps: true, value: read(db) }
          : { ok: true, hasSteps: false };
      },
      { busyTimeoutMs: 100 },
    );
  } catch {
    return { ok: false };
  }
}

function queryLastStepIndex(db: Database): number {
  const row = db.query<{ idx: number | null }, []>('SELECT max(idx) AS idx FROM steps').get();
  return typeof row?.idx === 'number' ? row.idx : -1;
}

function queryLastStepAfter(
  db: Database,
  afterIdx: number,
  turnStartIdx: number,
): AntigravityLastStep | undefined {
  const hasStatus =
    db.query("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !== null;
  const row = db
    .query<
      { type: number | null; status: number | null; payload: Uint8Array | string | null },
      [number, number]
    >(
      `SELECT step_type AS type, ${hasStatus ? 'status' : 'NULL'} AS status,
         substr(step_payload, 1, ?1) AS payload
       FROM steps WHERE idx > ?2 ORDER BY idx DESC LIMIT 1`,
    )
    .get(MAX_ERROR_PAYLOAD_BYTES, afterIdx);
  if (row === null || typeof row.type !== 'number') return undefined;
  const reachedModel =
    db
      .query<unknown, [number, number]>(
        'SELECT 1 FROM steps WHERE idx > ?1 AND step_type = ?2 LIMIT 1',
      )
      .get(turnStartIdx, PLANNER_RESPONSE_STEP_TYPE) !== null;
  return {
    type: row.type,
    status: typeof row.status === 'number' ? row.status : null,
    payload:
      row.payload instanceof Uint8Array || typeof row.payload === 'string' ? row.payload : null,
    reachedModel,
  };
}

function conversationDbSegments(sessionId: string): readonly [string, string] {
  return ['conversations', `${sessionId}.db`];
}

function statFileIdentity(path: string): FileIdentity | null {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile() ? { dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

function entryExistsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = errnoCode(error);
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

function sameIdentity(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function probeBeforePrompt(
  root: string,
  sessionId: string,
): { readonly identity: FileIdentity | undefined; readonly startIndex: number } | null {
  const conversationsDir = antigravityManagedPath(root, ['conversations'], 'directory');
  if (conversationsDir === null) {
    return entryExistsNoFollow(join(root, 'conversations'))
      ? null
      : { identity: undefined, startIndex: -1 };
  }
  const dbPath = antigravityManagedPath(root, conversationDbSegments(sessionId), 'file');
  if (dbPath === null) {
    return entryExistsNoFollow(join(conversationsDir, `${sessionId}.db`))
      ? null
      : { identity: undefined, startIndex: -1 };
  }
  const identity = statFileIdentity(dbPath);
  if (identity === null) return null;
  const read = readConversationSteps(dbPath, queryLastStepIndex);
  if (!read.ok) return null;
  return { identity, startIndex: read.hasSteps ? read.value : -1 };
}

/**
 * Read the highest `idx` in `<dataDir>/conversations/<sessionId>.db` strictly read-only.
 * Returns `null` when the session ID is invalid, the file is missing/symlinked, or unreadable.
 */
export function readAntigravityLastStepIndex(dataDir: string, sessionId: string): number | null {
  if (!NATIVE_SESSION_ID_RE.test(sessionId)) return null;
  const dbPath = antigravityManagedPath(dataDir, conversationDbSegments(sessionId), 'file');
  if (dbPath === null) return null;
  const read = readConversationSteps(dbPath, queryLastStepIndex);
  return read.ok && read.hasSteps ? read.value : null;
}

/**
 * Return `true` only when the latest recorded step strictly after `afterIdx` in
 * `<dataDir>/conversations/<sessionId>.db` is `PLANNER_RESPONSE` (`15`) with status `DONE` (`3`).
 * Fail-closed (`false`) on missing/symlinked DB, missing `steps`/`status`, or trailing error step.
 */
export function hasAntigravityPlannerResponseDoneAfter(
  dataDir: string,
  sessionId: string,
  afterIdx: number,
): boolean {
  if (!NATIVE_SESSION_ID_RE.test(sessionId) || !Number.isFinite(afterIdx)) return false;
  const dbPath = antigravityManagedPath(dataDir, conversationDbSegments(sessionId), 'file');
  if (dbPath === null) return false;
  const read = readConversationSteps(dbPath, (db) => {
    const hasStatus =
      db.query("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !== null;
    if (!hasStatus) return false;
    const row = db
      .query<{ type: number | null; status: number | null }, [number]>(
        'SELECT step_type AS type, status FROM steps WHERE idx > ?1 ORDER BY idx DESC LIMIT 1',
      )
      .get(afterIdx);
    return (
      row !== null && row.type === PLANNER_RESPONSE_STEP_TYPE && row.status === DONE_STEP_STATUS
    );
  });
  return read.ok && read.hasSteps && read.value;
}

/**
 * Create a StitchKit `AcpWatchPromptOutcome` hook backed by Antigravity's native SQLite trajectory
 * (`<dataDir>/conversations/<sessionId>.db`).
 *
 * Tracks per-turn baselines (including `(dev, ino)` file identity) across steered generations
 * (`generation >= 2`), stays fail-open (`undefined`) on absent/unreadable DBs or normal turns, and
 * strictly returns only `AcpPromptOutcomeOverride` fields to StitchKit while reporting full
 * diagnostics through `opts.onOutcome`.
 */
export function createAntigravityWatchPromptOutcome(
  opts: AntigravityWatchPromptOutcomeOptions,
): AcpWatchPromptOutcome {
  const { dataDir, onOutcome } = opts;
  const clock = opts.now ?? Date.now;
  const turnBaselines = new Map<string, TurnBaseline>();

  const recordBaseline = (turnId: string, baseline: TurnBaseline): void => {
    turnBaselines.set(turnId, baseline);
    while (turnBaselines.size > MAX_TRACKED_TURN_BASELINES) {
      const oldest = turnBaselines.keys().next().value;
      if (oldest === undefined) break;
      turnBaselines.delete(oldest);
    }
  };

  return (ctx) => {
    const { sessionId, turnId, generation } = ctx;
    const finish = (
      result: AcpPromptResult,
      step?: AntigravityLastStep,
    ): AcpPromptOutcomeOverride | undefined => {
      const outcome = inspectAntigravityTurnOutcome({
        stopReason: result.stopReason,
        step,
        nowMs: clock(),
      });
      if (outcome === null) return undefined;
      onOutcome?.(outcome, { sessionId, turnId, generation });
      return outcome.override;
    };

    if (!NATIVE_SESSION_ID_RE.test(sessionId)) return (result) => finish(result);
    const root = canonicalAntigravityRoot(dataDir);
    if (root === null) return (result) => finish(result);

    const before = probeBeforePrompt(root, sessionId);
    if (before === null) return (result) => finish(result);

    const previous = generation >= 2 ? turnBaselines.get(turnId) : undefined;
    const matchesPrevious =
      previous !== undefined &&
      previous.root === root &&
      previous.sessionId === sessionId &&
      previous.startIndex <= before.startIndex &&
      (previous.identity === undefined || sameIdentity(previous.identity, before.identity));

    const turnStartIndex = matchesPrevious ? previous.startIndex : before.startIndex;
    if (!matchesPrevious || (previous.identity === undefined && before.identity !== undefined)) {
      recordBaseline(turnId, {
        root,
        sessionId,
        identity: before.identity,
        startIndex: turnStartIndex,
      });
    }

    const segments = conversationDbSegments(sessionId);
    return (result: AcpPromptResult): AcpPromptOutcomeOverride | undefined => {
      const afterPath = antigravityManagedPath(root, segments, 'file');
      let step: AntigravityLastStep | undefined;
      if (afterPath !== null) {
        const afterIdentity = statFileIdentity(afterPath);
        const isSameFile =
          afterIdentity !== null &&
          (before.identity === undefined || sameIdentity(before.identity, afterIdentity));
        if (isSameFile) {
          const read = readConversationSteps(afterPath, (db) =>
            queryLastStepAfter(db, before.startIndex, turnStartIndex),
          );
          if (read.ok && read.hasSteps) step = read.value;
        }
      }
      return finish(result, step);
    };
  };
}
