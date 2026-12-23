import type { ChangedFile } from '../agent/transcript/changedFiles.ts';
import type { StepKind } from '../agent/transcript/step.ts';
import type { TranscriptLetter } from '../chat/transcriptLetterSchema.ts';
import { keysOf } from '../util/keysOf.ts';
import type { ConversationEntry, Picture, ToolEntry } from './entries.ts';

/*
 * The long view of a conversation: what was said, with the work between two sayings folded into one
 * line and the files of a finished turn at its end. Pure and browser-safe.
 *
 * `summaryOf` and `wordsOf` say a line in English; a reader in another language makes its own from
 * the same `steps`, `changes` and `activity`.
 */

/** How much of an agent's work is shown: steps folded, every step, or only what was said. */
export type StepDetail = 'grouped' | 'every' | 'none';

/** What the turn is at now. */
export interface Activity {
  readonly doing: StepKind | 'working' | 'writing' | 'thinking';
  /** The step that runs. */
  readonly step: ToolEntry | null;
  /** When the turn began. */
  readonly since: string | null;
}

export type ConversationRow =
  | {
      readonly kind: 'entry';
      readonly id: string;
      readonly entry: ConversationEntry;
      /** It stands under the line of the steps it belongs to. */
      readonly nested: boolean;
    }
  | {
      readonly kind: 'steps';
      readonly id: string;
      readonly steps: readonly ConversationEntry[];
      readonly changes: readonly ChangedFile[];
      readonly open: boolean;
      /** Set while the turn is still at these steps. */
      readonly activity: Activity | null;
    }
  /** What the agent is doing now, when no line of steps says it. */
  | { readonly kind: 'activity'; readonly id: 'activity'; readonly activity: Activity }
  /** The files a finished turn changed. */
  | {
      readonly kind: 'changes';
      readonly id: string;
      readonly changes: readonly ChangedFile[];
      readonly open: boolean;
    };

const sum = (a: number | null, b: number | null): number | null =>
  a === null ? b : a + (b ?? 0);

/** The files of several steps, each once: one changed twice has the lines of both. */
export function changedBy(steps: readonly ConversationEntry[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const step of steps) {
    if (step.kind !== 'tool') continue;
    for (const file of step.changes) {
      const known = files.get(file.path);
      files.set(
        file.path,
        known === undefined
          ? file
          : {
              path: file.path,
              change:
                known.change === 'created' && file.change === 'edited'
                  ? 'created'
                  : file.change,
              added: sum(known.added, file.added),
              removed: sum(known.removed, file.removed),
            },
      );
    }
  }
  return [...files.values()];
}

export const picturesOf = (steps: readonly ConversationEntry[]): Picture[] =>
  steps
    .flatMap((step) =>
      step.kind === 'tool'
        ? step.pictures
        : step.kind === 'picture'
          ? [step.picture]
          : [],
    )
    .filter(({ unavailable }) => unavailable === undefined);

const isStep = (entry: ConversationEntry): boolean =>
  entry.kind === 'tool' ||
  entry.kind === 'reasoning' ||
  (entry.kind === 'notice' && entry.level === 'info') ||
  (entry.kind === 'picture' && !entry.mine);
/** A note of a runtime stands among the work and is not work itself. */
const isWork = (entry: ConversationEntry): boolean =>
  isStep(entry) && entry.kind !== 'notice';

/** What the turn is at, looked for in what came after the last message. */
function activityOf(
  entries: readonly ConversationEntry[],
  since: string | null,
): Activity {
  const at = (doing: Activity['doing'], step: ToolEntry | null = null) => ({
    doing,
    step,
    since,
  });
  for (const entry of entries.toReversed()) {
    if (entry.kind === 'tool' && entry.state === 'running')
      return at(entry.step.kind, entry);
    if (entry.kind === 'user') return at('working');
    if (entry.kind === 'assistant') return at(entry.streaming ? 'writing' : 'working');
    if (entry.kind === 'reasoning' && entry.streaming) return at('thinking');
  }
  return at('working');
}

export interface ArrangeOptions {
  readonly detail: StepDetail;
  /** The agent is in the middle of a turn. */
  readonly working: boolean;
  readonly since?: string | null;
  /** The lines the reader opened, by their ids. */
  readonly open?: ReadonlySet<string>;
}

/**
 * Turns the entries of a conversation into rows. One object per open conversation: a run of steps
 * grows at both ends while its line keeps the id it was first given, so what is open stays open.
 */
export class Arrangement {
  private owners = new Map<string, string>();

  /** The line a step is folded in; null when it stands alone. */
  ownerOf(step: string): string | null {
    return this.owners.get(step) ?? null;
  }

  rows(
    entries: readonly ConversationEntry[],
    { detail, working, since = null, open = new Set() }: ArrangeOptions,
  ): ConversationRow[] {
    const now = working ? activityOf(entries, since) : null;
    const rows: ConversationRow[] = [];
    const plain = (entry: ConversationEntry, nested = false) =>
      rows.push({ kind: 'entry', id: entry.id, entry, nested });
    const says = (activity: Activity) =>
      rows.push({ kind: 'activity', id: 'activity', activity });
    if (detail === 'every') {
      for (const entry of entries) plain(entry);
      if (now !== null) says(now);
      return rows;
    }

    const owners = new Map<string, string>();
    const taken = new Set<string>();
    let run: ConversationEntry[] = [];
    let turn: ConversationEntry[] = [];

    const endTurn = () => {
      const changes = changedBy(turn);
      const first = turn.find((step) => step.kind === 'tool' && step.changes.length > 0);
      if (changes.length > 1 && first !== undefined) {
        const id = `changes:${first.id}`;
        rows.push({ kind: 'changes', id, changes, open: open.has(id) });
      }
      turn = [];
    };
    /** True when the line of these steps also says what the turn is at. */
    const endRun = (last = false): boolean => {
      const steps = run;
      run = [];
      const [first] = steps;
      if (first === undefined) return false;
      turn.push(...steps);
      if (detail === 'none') return false;
      if (!steps.some(isWork)) {
        for (const step of steps) plain(step);
        return false;
      }
      const known = steps
        .map((step) => this.owners.get(step.id))
        .find((owner) => owner !== undefined && !taken.has(owner));
      const id = known ?? `steps:${first.id}`;
      taken.add(id);
      for (const step of steps) owners.set(step.id, id);
      const isOpen = open.has(id);
      const activity = last && !isOpen ? now : null;
      rows.push({
        kind: 'steps',
        id,
        steps,
        changes: changedBy(steps),
        open: isOpen,
        activity,
      });
      if (isOpen) for (const step of steps) plain(step, true);
      return activity !== null;
    };

    for (const entry of entries) {
      if (isStep(entry)) {
        run.push(entry);
        continue;
      }
      // Something said to an agent in the middle of its work does not end the turn.
      const isBetween = !run.some(isWork);
      endRun();
      if (entry.kind === 'user' && isBetween) endTurn();
      plain(entry);
    }
    const isSaid = endRun(true);
    if (now === null) endTurn();
    else if (!isSaid) says(now);
    this.owners = owners;
    return rows;
  }
}

// ── In words ────────────────────────────────────────────────────────────────

const fileName = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;
const firstLine = (text: string | null): string | null =>
  text
    ?.split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? null;
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const times = (n: number, said: string): string =>
  n === 1 ? said : `${said} ${n} times`;

/** Whom a letter is for, as a reader knows them. */
const readerOf = ({ peer, to }: TranscriptLetter): string => peer?.address ?? to;

/** The letters of one step: whom they are for, and what became of the first. */
export function letterWords(letters: readonly TranscriptLetter[]): {
  to: string;
  state: string;
} {
  const [first] = letters;
  if (first === undefined) return { to: '', state: '' };
  const more = letters.length - 1;
  const state = first.state === 'failed' ? 'not sent' : first.state.replaceAll('-', ' ');
  return { to: `${readerOf(first)}${more === 0 ? '' : ` and ${more} more`}`, state };
}

const WORDS: Record<
  Exclude<StepKind, 'edit'>,
  (tools: readonly ToolEntry[]) => string
> = {
  command: ({ length }) => (length === 1 ? 'ran a command' : `ran ${length} commands`),
  read: (tools) => {
    const paths = new Set(
      tools.flatMap(({ step, request }) => step.subject ?? firstLine(request) ?? []),
    );
    const [one] = paths;
    if (paths.size > 1) return `read ${paths.size} files`;
    return one !== undefined && (one.startsWith('/') || !one.includes(' '))
      ? `read ${fileName(one)}`
      : 'read a file';
  },
  search: ({ length }) => times(length, 'searched the files'),
  web: ({ length }) => times(length, 'looked on the web'),
  agent: ({ length }) => (length === 1 ? 'ran an agent' : `ran ${length} agents`),
  plan: () => 'updated the plan',
  question: ({ length }) =>
    length === 1 ? 'asked a question' : `asked ${length} questions`,
  server: (tools) => {
    const servers = new Set(tools.map(({ step, name }) => step.subject ?? name));
    return `used ${servers.size === 1 ? [...servers][0] : count(servers.size, 'server')}`;
  },
  other: (tools) => {
    const names = new Set(tools.map(({ name }) => name));
    if (names.size === 1 && names.has('Skill'))
      return times(tools.length, 'took a skill');
    return names.size === 1 ? `used ${[...names][0]}` : `used ${names.size} tools`;
  },
};
const KINDS = keysOf(WORDS);

/** "Created 4 files, edited a.ts, ran 3 commands". */
export function summaryOf(steps: readonly ConversationEntry[]): string {
  const files = changedBy(steps);
  const parts: string[] = [];
  for (const change of ['created', 'edited', 'deleted'] as const) {
    const those = files.filter((file) => file.change === change);
    if (those[0] !== undefined)
      parts.push(
        `${change} ${those.length === 1 ? fileName(those[0].path) : count(those.length, 'file')}`,
      );
  }
  const tools = steps.filter((step) => step.kind === 'tool');
  const readers = new Set(tools.flatMap(({ letters }) => letters.map(readerOf)));
  if (readers.size > 0)
    parts.push(
      `wrote to ${readers.size === 1 ? [...readers][0] : count(readers.size, 'agent')}`,
    );
  for (const kind of KINDS) {
    const those = tools.filter(
      ({ step, letters }) => step.kind === kind && letters.length === 0,
    );
    if (those.length > 0) parts.push(WORDS[kind](those));
  }
  // An edit without a file changed nothing that is known: it failed, or it is not over.
  const edits = tools.filter(
    ({ step, changes }) => step.kind === 'edit' && changes.length === 0,
  );
  if (edits.some(({ state }) => state === 'running')) parts.push('editing a file');
  else if (edits.some(({ state }) => state === 'ok')) parts.push('edited a file');
  else if (edits.length > 0) parts.push(times(edits.length, 'tried to edit a file'));
  if (parts.length === 0) {
    const pictures = picturesOf(steps).length;
    parts.push(pictures === 0 ? 'thought' : count(pictures, 'picture'));
  }
  const line = parts.join(', ');
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
}

/** "Editing a.ts", "Running a command". */
export function wordsOf({ doing, step }: Activity): string {
  switch (doing) {
    case 'edit':
      return `Editing ${step?.step.subject == null ? 'a file' : fileName(step.step.subject)}`;
    case 'command':
      return 'Running a command';
    case 'read':
      return 'Reading a file';
    case 'search':
      return 'Searching the files';
    case 'web':
      return 'Looking on the web';
    case 'agent':
      return 'Running an agent';
    case 'plan':
      return 'Updating the plan';
    case 'question':
      return 'Asking a question';
    case 'server':
    case 'other':
      return `Using ${step?.step.subject ?? step?.name ?? 'a tool'}`;
    case 'writing':
      return 'Writing';
    case 'thinking':
      return 'Thinking';
    case 'working':
      return 'Working';
  }
}
