/**
 * Which turn a stored message belongs to, by the id the runtime's live feed calls it by.
 *
 * A transcript says it once, where the turn begins, and a window of it usually begins later. So the
 * lines above the window are asked, from the nearest up, and the answer is kept: they do not change.
 */
import { isRecord } from '../../util/record.ts';

export interface Turn {
  readonly turnId: string | null;
  readonly model: string | null;
}
export const NO_TURN: Turn = { turnId: null, model: null };

/** The turn of an operation that joined a running one, by the id of the operation. */
export type Steers = ReadonlyMap<string, string>;

export interface TurnRule {
  /** Whether a line may name a turn, told from its text: most lines are not worth parsing. */
  mayTell(line: string): boolean;
  /** What a record says of the turn it is in; null when it says nothing. */
  told(
    entry: Record<string, unknown>,
    line: number,
    steers: Steers,
  ): Partial<Turn> | null;
  /** The model is said with the turn and not with each answer, so it is looked for as well. */
  readonly tellsModel: boolean;
}

/** Where the lines come from, for what the lines themselves do not say. */
export interface ParseSource {
  readonly path?: string;
  /** The turn the first of the lines is in. */
  readonly turn?: Turn;
  readonly steers?: Steers;
}

const CHUNK_LINES = 512;
/** A turn longer than this above a window is not looked for: its id is unknown, not wrong. */
const FARTHEST_LINES = 40 * CHUNK_LINES;
const KEPT_FILES = 64;
const KEPT_STRETCHES = 8;

/** Lines from any of which the way up leads to the same answer. */
interface Stretch {
  readonly from: number;
  readonly to: number;
  readonly turn: Turn;
}
const files = new Map<string, { identity: string; stretches: readonly Stretch[] }>();

export function turnAbove(
  file: {
    readonly path: string;
    /** Another file in its place has another one. */
    readonly identity: string;
    read(from: number, to: number): string[];
  },
  line: number,
  rule: TurnRule,
  steers: Steers,
): Turn {
  const last = line - 1;
  if (last < 1) return NO_TURN;
  const identity = `${file.identity}:${steers.size}`;
  const kept = files.get(file.path);
  const stretches = kept?.identity === identity ? kept.stretches : [];
  const found = lookUp(file.read, last, rule, steers, stretches);
  files.delete(file.path);
  files.set(file.path, {
    identity,
    stretches: [found, ...stretches.filter(({ from }) => from !== found.from)].slice(
      0,
      KEPT_STRETCHES,
    ),
  });
  for (const path of files.keys()) {
    if (files.size <= KEPT_FILES) break;
    files.delete(path);
  }
  return found.turn;
}

/** The same over lines that are all at hand; `lines[0]` is line 1. */
export const turnAboveIn = (
  lines: readonly string[],
  line: number,
  rule: TurnRule,
  steers: Steers,
): Turn =>
  line <= 1
    ? NO_TURN
    : lookUp((from, to) => lines.slice(from - 1, to), line - 1, rule, steers, []).turn;

function lookUp(
  read: (from: number, to: number) => string[],
  last: number,
  rule: TurnRule,
  steers: Steers,
  stretches: readonly Stretch[],
): Stretch {
  let turn = NO_TURN;
  /** The nearest line that said anything: the answer is the same from there on. */
  let from: number | null = null;
  const floor = Math.max(1, last - FARTHEST_LINES + 1);
  for (let to = last; to >= floor; to -= CHUNK_LINES) {
    const first = Math.max(floor, to - CHUNK_LINES + 1);
    let lines: string[] | null = null;
    for (let at = to; at >= first; at--) {
      const known = stretches.find((stretch) => at >= stretch.from && at <= stretch.to);
      if (known !== undefined)
        return {
          from: from ?? known.from,
          to: last,
          turn: {
            turnId: turn.turnId ?? known.turn.turnId,
            model: turn.model ?? known.turn.model,
          },
        };
      lines ??= read(first, to);
      const told = tell(lines[at - first], at, rule, steers);
      if (told === null) continue;
      from ??= at;
      turn = {
        turnId: turn.turnId ?? told.turnId ?? null,
        model: turn.model ?? told.model ?? null,
      };
      if (turn.turnId !== null && (turn.model !== null || !rule.tellsModel))
        return { from, to: last, turn };
    }
  }
  return { from: from ?? floor, to: last, turn };
}

function tell(
  line: string | undefined,
  at: number,
  rule: TurnRule,
  steers: Steers,
): Partial<Turn> | null {
  if (line === undefined || !rule.mayTell(line)) return null;
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) ? rule.told(entry, at, steers) : null;
  } catch {
    return null; // still being written
  }
}
