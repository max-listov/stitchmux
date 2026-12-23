/**
 * Claude's `/model` picker, read off the screen.
 *
 * `/model <name>` typed with a name also makes the choice the default of every new session of the
 * profile. Only the picker can change this one session (`s`), so that is what is driven here, and
 * the rows are found by the names it draws.
 */
export type ModelPicker = {
  /** The name under the cursor; `null` on the row that unfolds the older models. */
  name: string | null;
  /** The older models are folded away: Enter on that row shows them. */
  folded: boolean;
  /** The effort the row under the cursor would run with, as the picker names it. */
  effort: string | null;
};

const TITLE_RE = /^\s*Select model\s*$/;
const FOOTER_RE = /↑\/↓ to navigate\b.*\besc to cancel\s*$/;
const ROW_RE = /^\s*❯\s*\d+\.\s+(\S.*?)(?:\s+✔)?(?:\s{2,}.*)?$/;
const MORE_RE = /^\s*❯\s*([▸▾])\s+More models\s*$/;
const EFFORT_RE = /^\s*\S\s+(\w+) effort\b/;

/** The picker at the bottom of the screen, or null when something else is. */
export function modelPicker(screen: string): ModelPicker | null {
  const lines = screen.trimEnd().split('\n');
  if (!FOOTER_RE.test(lines.at(-1) ?? '')) return null;
  const start = lines.findLastIndex((line) => TITLE_RE.test(line));
  if (start < 0) return null;
  const frame = lines.slice(start);
  for (const line of frame) {
    const more = line.match(MORE_RE);
    if (more) return { name: null, folded: more[1] === '▸', effort: null };
    const row = line.match(ROW_RE);
    if (row?.[1])
      return {
        name: row[1],
        folded: false,
        effort: frame.map((text) => text.match(EFFORT_RE)?.[1]).find(Boolean) ?? null,
      };
  }
  return null;
}

const CONFIRM_RE = /^\s*Switch model\?\s*$/;
const YES_RE = /^\s*❯\s*1\.\s+Yes, switch to (\S.*?)\s*$/;

/** A conversation that is cached for another model asks once more; the model its Yes switches to. */
export function modelConfirmation(screen: string): string | null {
  const lines = screen.trimEnd().split('\n');
  const start = lines.findLastIndex((line) => CONFIRM_RE.test(line));
  if (start < 0 || !/esc to cancel\s*$/i.test(lines.at(-1) ?? '')) return null;
  for (const line of lines.slice(start)) {
    const yes = line.match(YES_RE)?.[1];
    if (yes) return yes;
  }
  return null;
}
