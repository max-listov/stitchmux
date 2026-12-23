import type { VendorMark } from '../inventory/vendor.ts';
import { clipWidth, dispWidth, sliceToWidth } from './format.ts';

/** A run of text with one look. Colours are Ink's: a name, a hex value or `ansi256(n)`. */
export interface Segment {
  readonly text: string;
  readonly color?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
}

/** One screen row before it is drawn: plain data, so a layout is testable without a terminal. */
export type Line = readonly Segment[];

/** The palette of stitchmux's screens, shared with the family's other terminal programs. */
export const TONE = {
  accent: 'cyan',
  bright: 'whiteBright',
  soft: 'ansi256(250)',
  muted: 'ansi256(244)',
  border: 'ansi256(240)',
  selected: 'ansi256(236)',
  good: 'green',
  warn: 'yellow',
  bad: 'red',
  asleep: 'blue',
} as const;

export const seg = (text: string, color?: string, bold = false): Segment => ({
  text,
  ...(color === undefined ? {} : { color }),
  ...(bold ? { bold: true } : {}),
});

/** A mark and the space after it. On a resting row it keeps its colour, only fainter. */
export const markSeg = ({ glyph, color }: VendorMark, resting = false): Segment => ({
  ...seg(`${glyph} `, color, !resting),
  ...(resting ? { dim: true } : {}),
});

export const lineText = (line: Line): string => line.map((part) => part.text).join('');

export const lineWidth = (line: Line): number =>
  line.reduce((sum, part) => sum + dispWidth(part.text), 0);

/** The line in at most `width` columns; what does not fit ends in an ellipsis. */
export function clipLine(line: Line, width: number): Line {
  if (lineWidth(line) <= width) return line;
  const out: Segment[] = [];
  let left = width;
  for (const part of line) {
    const size = dispWidth(part.text);
    // Exactly full is still too much here: something follows, and the ellipsis needs a column.
    if (size < left) {
      out.push(part);
      left -= size;
      continue;
    }
    out.push({ ...part, text: clipWidth(`${part.text}…`, Math.max(0, left)) });
    break;
  }
  return out;
}

/**
 * The line broken into rows of at most `width` columns, at spaces where it has them.
 *
 * A word is what stands between two spaces, whatever looks its letters have: breaking at a change
 * of colour would tear a bold name from the bracket or the comma that belongs to it.
 */
export function wrapLine(line: Line, width: number): Line[] {
  const room = Math.max(1, width);
  const rows: Line[] = [];
  let row: Segment[] = [];
  let used = 0;
  let word: Segment[] = [];
  let space: Segment | null = null;
  const put = (part: Segment): void => {
    const last = row.at(-1);
    if (last !== undefined && same({ ...last, text: '' }, { ...part, text: '' }))
      row[row.length - 1] = { ...last, text: last.text + part.text };
    else row.push(part);
    used += dispWidth(part.text);
  };
  const next = (): void => {
    rows.push(row);
    row = [];
    used = 0;
  };
  const endWord = (): void => {
    if (word.length === 0) return;
    const gap = space === null ? 0 : dispWidth(space.text);
    const size = lineWidth(word);
    if (used + gap + size <= room) {
      if (space !== null) put(space);
    } else if (used > 0) next();
    space = null;
    for (const part of word) {
      let { text } = part;
      while (used + dispWidth(text) > room) {
        const head = sliceToWidth(text, room - used);
        if (head === '' && used === 0) break; // one glyph wider than the row: it can only spill
        if (head !== '') put({ ...part, text: head });
        text = text.slice(head.length);
        next();
      }
      if (text !== '') put({ ...part, text });
    }
    word = [];
  };
  for (const part of line)
    for (const token of part.text.split(/(\s+)/)) {
      if (token === '') continue;
      if (/^\s/.test(token)) {
        endWord();
        space = { ...part, text: token };
      } else word.push({ ...part, text: token });
    }
  endWord();
  rows.push(row);
  return rows;
}

/** The line in EXACTLY `width` columns — a cell never moves the border that follows it. */
export function fitLine(
  line: Line,
  width: number,
  align: 'left' | 'right' = 'left',
): Line {
  const clipped = clipLine(line, width);
  const gap = width - lineWidth(clipped);
  if (gap <= 0) return clipped;
  const space = seg(' '.repeat(gap));
  return align === 'right' ? [space, ...clipped] : [...clipped, space];
}

/** Two ends of one row; the right one gives way when they do not both fit. */
export function spreadLine(left: Line, right: Line, width: number): Line {
  const gap = width - lineWidth(left) - lineWidth(right);
  return gap < 2 ? fitLine(left, width) : [...left, seg(' '.repeat(gap)), ...right];
}

const same = (a: Segment, b: Segment): boolean =>
  a.text === b.text &&
  a.color === b.color &&
  a.bold === b.bold &&
  a.dim === b.dim &&
  a.italic === b.italic;

export const sameLine = (a: Line, b: Line): boolean =>
  a === b ||
  (a.length === b.length &&
    a.every((part, index) => {
      const other = b[index];
      return other !== undefined && same(part, other);
    }));
