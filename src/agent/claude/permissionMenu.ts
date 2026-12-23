/**
 * Claude's permission dialog, read off the screen.
 *
 * It appears even with permissions bypassed — for a removal through a variable that may be empty —
 * and the transcript has nothing of it: the message that asks is written once it is answered. So the
 * screen is the only source, and it is exact about what it shows: the end of the command, the reason,
 * the question and the numbered answers. Lines scrolled out of the dialog are counted, not guessed.
 */
export type PermissionMenu = {
  question: string;
  options: { id: string; label: string }[];
  selected: number;
  /** What is asked about, as far as the screen shows it. */
  detail: string;
  /** Lines of the dialog above the visible ones. */
  hiddenLines: number;
  /** Claude refuses by itself after this long when nobody answers. */
  autoDenySeconds: number | null;
};

const OPTION_RE = /^\s*(❯\s*)?(\d{1,2})\.\s+(\S.*?)\s*$/;
const QUESTION_RE = /^Do you want to\b.*\?$/;
const RULE_RE = /^\s*[─╌━]{3,}/;
const FOOTER_RE = /esc to cancel/i;
const HIDDEN_RE = /^\s*↑\s*(\d+) more lines?\s*$/;
const COUNTDOWN_RE = /automatically\s+block\s+this\s+request\s+in\s+(\d+):(\d{2})/;
const COUNTDOWN_NOTICE_RE =
  /[ \t]*⚠?[ \t]*Claude Code will\s+automatically\s+block\s+this\s+request\s+in\s+\d+:\d{2}(?:,\s+to\s+avoid\s+holding\s+up\s+an\s+unattended\s+session)?[ \t]*/;

/**
 * The same text without what changes while the dialog stays the same: the seconds that tick, and the
 * key hints under the answers, which name other keys as the cursor moves.
 */
export function steadyText(text: string): string {
  return text
    .replace(COUNTDOWN_RE, 'automatically block this request')
    .replace(/^.*\besc to cancel\b.*$/gim, 'esc to cancel');
}

export function permissionMenu(frame: string): PermissionMenu | null {
  const lines = frame.trimEnd().split('\n');
  const cursor = lines.findLastIndex((line) => OPTION_RE.exec(line)?.[1] !== undefined);
  if (cursor < 0) return null;
  let first = cursor;
  while (first >= 0 && OPTION_RE.exec(lines[first] ?? '')?.[2] !== '1') first--;
  if (first < 0) return null;

  const options: PermissionMenu['options'] = [];
  let selected: number | null = null;
  let end = first;
  for (; end < lines.length; end++) {
    const line = lines[end] ?? '';
    const option = OPTION_RE.exec(line);
    if (option) {
      // A number out of turn is not the next answer, and half a menu is not one to answer.
      if (Number(option[2]) !== options.length + 1) return null;
      if (option[1] !== undefined) {
        if (selected !== null) return null;
        selected = options.length;
      }
      options.push({ id: String(option[2]), label: option[3] ?? '' });
      continue;
    }
    const last = options.at(-1);
    // A long answer goes on under its own text.
    if (last && /^ {5,}\S/.test(line)) last.label += ` ${line.trim()}`;
    else break;
  }
  const below = lines.slice(end);
  if (
    selected === null ||
    options.length < 2 ||
    !below.some((line) => FOOTER_RE.test(line))
  )
    return null;
  // A composer under the answers: the dialog above it was drawn earlier.
  if (below.some((line) => line.trimStart().startsWith('❯'))) return null;

  let top = first;
  while (top > 0 && isText(lines[top - 1])) top--;
  let question = joined(lines.slice(top, first));
  // Whatever stands right above the question belongs to what is asked about.
  while (!QUESTION_RE.test(question) && top < first - 1) {
    top++;
    question = joined(lines.slice(top, first));
  }
  if (!QUESTION_RE.test(question)) return null;

  const above = lines.slice(0, top);
  const start = above.findLastIndex((line) => /^\s*─{3,}/.test(line));
  const text = above.slice(start + 1).join('\n');
  const left = COUNTDOWN_RE.exec(text);
  return {
    question,
    options,
    selected,
    detail: text
      .replace(COUNTDOWN_NOTICE_RE, '')
      .split('\n')
      .map((line) => (RULE_RE.test(line) ? '' : line.replace(/^\s*│ ?/, '').trimEnd()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+|\s+$/g, ''),
    hiddenLines: Number(
      below.map((line) => HIDDEN_RE.exec(line)?.[1]).find(Boolean) ?? 0,
    ),
    autoDenySeconds: left ? Number(left[1]) * 60 + Number(left[2]) : null,
  };
}

function isText(line: string | undefined): boolean {
  return line !== undefined && line.trim() !== '' && !RULE_RE.test(line);
}
function joined(lines: string[]): string {
  return lines.map((line) => line.trim()).join(' ');
}
