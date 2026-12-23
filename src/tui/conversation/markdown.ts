import { type Line, type Segment, seg, TONE } from '../segments.ts';

/** `**bold**`, `` `code` ``, `*italic*` and `_italic_`; markup without its other half is text. */
const TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|(?<![\w/])_[^_\s][^_]*_(?![\w/]))/g;

/** One line of prose as styled runs. */
function inlineMarkdown(input: string): Line {
  const line: Segment[] = [];
  let last = 0;
  for (const match of input.matchAll(TOKEN)) {
    const [token] = match;
    if (match.index > last) line.push(seg(input.slice(last, match.index)));
    if (token.startsWith('**')) line.push({ text: token.slice(2, -2), bold: true });
    else if (token.startsWith('`')) line.push(seg(token.slice(1, -1), TONE.warn));
    else line.push({ text: token.slice(1, -1), italic: true });
    last = match.index + token.length;
  }
  if (last < input.length) line.push(seg(input.slice(last)));
  return line;
}

const FENCE = /^\s*(?:```|~~~)/;
const HEADING = /^#{1,6}\s+(.+)$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;

/** Text of a message as styled lines, not wrapped yet. Code inside a fence is left as it is. */
export function markdownLines(text: string): Line[] {
  let fenced = false;
  return text.split('\n').map((raw) => {
    if (FENCE.test(raw)) {
      fenced = !fenced;
      return [seg(raw, TONE.border)];
    }
    if (fenced) return [seg(raw, TONE.soft)];
    const heading = HEADING.exec(raw)?.[1];
    if (heading !== undefined)
      return inlineMarkdown(heading).map((part) => ({ ...part, bold: true }));
    const bullet = BULLET.exec(raw);
    if (bullet !== null)
      return [
        seg(`${bullet[1] ?? ''}• `, TONE.muted),
        ...inlineMarkdown(bullet[2] ?? ''),
      ];
    return inlineMarkdown(raw);
  });
}
