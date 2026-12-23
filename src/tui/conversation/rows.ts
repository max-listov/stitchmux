import { toolLabel, toolMeta } from '../../agent/transcript/toolMeta.ts';
import type { ToolEntry, ToolState } from '../../conversation/entries.ts';
import type { MessageBadge } from '../../conversation/sender.ts';
import { letterWords } from '../../conversation/steps.ts';
import type { MachineConfig } from '../../types.ts';
import { sanitize } from '../format.ts';
import { clipLine, type Line, seg, TONE, wrapLine } from '../segments.ts';
import { markdownLines } from './markdown.ts';
import type { ShownEntry } from './marks.ts';

/** How a conversation looks: the only place that decides it, for every screen that shows one. */

export type Detail = MachineConfig['terminalClient']['detail'];

export interface ConversationRow {
  readonly key: string;
  readonly line: Line;
  /** The part of the line that turns while the entry is not finished. */
  readonly spinAt?: number;
}

const BADGE_COLOR: Record<MessageBadge['kind'], string> = {
  you: TONE.good,
  human: TONE.accent,
  'session-letter': 'magenta',
  'routed-input': TONE.warn,
  harness: TONE.muted,
  keys: TONE.asleep,
  unverifiable: TONE.muted,
};

/** Drawn in place of the spinner while nothing turns it. */
const STILL = '⋯';

/** Rows of a tool's input and output shown when the reader asks for detail. */
const INPUT_ROWS = 6;
const OUTPUT_ROWS = 8;

const timeOf = (at: string | null): string | null => {
  const date = at === null ? null : new Date(at);
  if (date === null || Number.isNaN(date.getTime())) return null;
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

const flat = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();

const body = (text: string, width: number): Line[] =>
  markdownLines(sanitize(text.trim())).flatMap((line) => wrapLine(line, width));

const plain = (
  text: string,
  width: number,
  look: { dim?: boolean; italic?: boolean },
): Line[] =>
  sanitize(text.trim())
    .split('\n')
    .flatMap((line) => wrapLine([{ text: line, ...look }], width));

/** "+12 −3" the way git colours it; any other outcome as it is. */
function outcomeLine(outcome: string, state: ToolState): Line {
  const diff = /^(\+\d+) (−\d+)$/.exec(outcome);
  if (diff !== null)
    return [seg(diff[1] ?? '', TONE.good), seg(' '), seg(diff[2] ?? '', TONE.bad)];
  return [seg(flat(outcome), state === 'failed' ? TONE.bad : TONE.muted)];
}

const TOOL_LOOK: Record<
  Exclude<ToolState, 'running'>,
  { mark: string | null; color: string }
> = {
  ok: { mark: null, color: TONE.good },
  failed: { mark: '✗', color: TONE.bad },
  interrupted: { mark: '!', color: TONE.warn },
  unknown: { mark: null, color: TONE.muted },
};

const TOOL_WORDS: Record<ToolState, string> = {
  running: 'running…',
  ok: 'done',
  failed: 'failed',
  interrupted: 'interrupted',
  unknown: 'over',
};

function toolRows(
  entry: ToolEntry,
  width: number,
  detail: Detail,
): Omit<ConversationRow, 'key'>[] {
  const meta = toolMeta(entry.name);
  const running = entry.state === 'running';
  const look =
    entry.state === 'running'
      ? { mark: STILL, color: meta.color }
      : TOOL_LOOK[entry.state];
  // A command that wrote to another agent is a letter to whoever reads: whom, what, what became of it.
  const letter = entry.letters.length === 0 ? null : letterWords(entry.letters);
  const label =
    letter === null ? toolLabel(entry.name, running) : `Letter to ${letter.to}`;
  const request = flat(entry.letters[0]?.text ?? entry.request ?? '');
  const outcome = running
    ? 'running…'
    : (letter?.state ?? entry.outcome ?? TOOL_WORDS[entry.state]);
  const exit =
    entry.exitCode === null || entry.exitCode === 0 ? '' : ` · exit ${entry.exitCode}`;
  const rows: Omit<ConversationRow, 'key'>[] = [
    {
      line: clipLine(
        [
          seg(look.mark ?? meta.icon, look.color, true),
          seg(` ${label}`, look.color, true),
          ...(request === '' ? [] : [seg(`  ${request}`, TONE.soft)]),
        ],
        width,
      ),
      ...(running ? { spinAt: 0 } : {}),
    },
    {
      line: clipLine(
        [
          seg('  ↳ ', TONE.border),
          ...outcomeLine(outcome, entry.state),
          ...(exit === '' ? [] : [seg(exit, TONE.bad)]),
        ],
        width,
      ),
    },
  ];
  if (detail === 'compact') return rows;
  const more = (label: string, text: string | null, limit: number): void => {
    if (text === null || text.trim() === '') return;
    const lines = plain(text, Math.max(8, width - 8), {});
    const put = (line: Line): void => void rows.push({ line: clipLine(line, width) });
    for (const [index, line] of lines.slice(0, limit).entries())
      put([
        seg(index === 0 ? `    ${label.padEnd(4)}` : '        ', TONE.border),
        ...line.map((part) => ({ ...part, color: TONE.muted })),
      ]);
    if (lines.length > limit)
      put([seg(`        … ${lines.length - limit} more lines`, TONE.border)]);
  };
  if (entry.locations.length > 0) more('at', entry.locations.join('\n'), INPUT_ROWS);
  more('in', entry.input, INPUT_ROWS);
  more('out', entry.output, OUTPUT_ROWS);
  return rows;
}

/** A block of text beside a bar, after a blank row: what somebody said. */
const said = (
  lines: readonly Line[],
  bar: string,
  color: string,
): Omit<ConversationRow, 'key'>[] =>
  lines.map((line) => ({ line: [seg(`${bar} `, color), ...line] }));

function lay(
  entry: ShownEntry,
  width: number,
  detail: Detail,
): Omit<ConversationRow, 'key'>[] {
  const room = Math.max(4, width - 2);
  const blank = { line: [] };
  switch (entry.kind) {
    case 'user': {
      const { badge } = entry;
      const color = BADGE_COLOR[badge.kind];
      const about = [
        badge.detail,
        badge.task === undefined ? undefined : `task ${badge.task}`,
        timeOf(entry.at),
      ].filter((part) => part !== undefined && part !== null && part !== '');
      const head: Line = [
        seg(`▸ ${sanitize(badge.label)}`, color, true),
        ...(about.length === 0
          ? []
          : [seg(`  ${sanitize(about.join(' · '))}`, TONE.muted)]),
      ];
      return [
        blank,
        { line: clipLine(head, width) },
        ...said(body(entry.text, room), '│', color),
      ];
    }
    case 'picture':
      return [{ line: clipLine([seg('· [picture]', TONE.muted)], width) }];
    case 'assistant': {
      const lines = said(
        body(entry.text, room - (entry.streaming ? 2 : 0)),
        '▌',
        TONE.accent,
      );
      const last = lines.at(-1);
      if (entry.streaming && last !== undefined)
        lines[lines.length - 1] = {
          line: [...last.line, seg(' '), seg(STILL, TONE.warn)],
          spinAt: last.line.length + 1,
        };
      const cut = entry.truncatedPrefix
        ? [
            {
              line: clipLine(
                [seg('… the beginning of this answer is not here yet', TONE.muted)],
                width,
              ),
            },
          ]
        : [];
      return [blank, ...cut, ...lines];
    }
    case 'reasoning': {
      const head = {
        line: [
          seg(entry.streaming ? STILL : '·', TONE.muted),
          { ...seg(' thinking', TONE.muted), italic: true },
        ],
        ...(entry.streaming ? { spinAt: 0 } : {}),
      };
      if (entry.text.trim() === '') return [head];
      const thought = plain(entry.text, room, { italic: true }).map((line) =>
        line.map((part) => ({ ...part, color: TONE.muted })),
      );
      return [head, ...said(thought, ' ', TONE.border)];
    }
    case 'tool':
      return toolRows(entry, width, detail);
    case 'notice': {
      const color = { info: TONE.muted, warn: TONE.warn, error: TONE.bad }[entry.level];
      const text = [seg(flat(entry.text), color)];
      // A note is one line, unless it is about something that went wrong.
      const lines =
        entry.level === 'info' && detail === 'compact'
          ? [clipLine(text, room)]
          : wrapLine(text, room);
      return lines.map((line, index) => ({
        line: [seg(index === 0 ? '· ' : '  ', color), ...line],
      }));
    }
    case 'mark': {
      const spin = entry.busy ? [seg(STILL, TONE.accent)] : [];
      const text: Line = [
        seg('── ', TONE.border),
        ...spin,
        seg(entry.busy ? ' ' : ''),
        seg(entry.text, TONE.muted),
        seg(' ──', TONE.border),
      ];
      return [
        ...(entry.id === 'top' ? [] : [blank]),
        { line: clipLine(text, width), ...(entry.busy ? { spinAt: 1 } : {}) },
      ];
    }
  }
}

const cache = new WeakMap<ShownEntry, Map<string, readonly ConversationRow[]>>();

/** The rows an entry takes. Laid out once for a width: an entry never changes, a new one replaces it. */
export function entryRows(
  entry: ShownEntry,
  width: number,
  detail: Detail,
): readonly ConversationRow[] {
  const safe = Math.max(12, width);
  const look = `${safe}:${detail}`;
  const known = cache.get(entry);
  const hit = known?.get(look);
  if (hit !== undefined) return hit;
  const rows = lay(entry, safe, detail).map((row, index) => ({
    ...row,
    key: `${entry.id}:${index}`,
  }));
  // One width at a time: a dragged divider passes through dozens, and none of them comes back.
  cache.set(entry, new Map([[look, rows]]));
  return rows;
}

/** The row with the spinner where it is. */
export const spun = ({ line, spinAt }: ConversationRow, spin: string): Line =>
  spinAt === undefined
    ? line
    : line.map((part, index) => (index === spinAt ? { ...part, text: spin } : part));
