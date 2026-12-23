import { type StepKind, stepKind, writesWhole } from './step.ts';

// How a step is shown in the terminal: its glyph, color and verbs. What a tool IS comes from
// `step.ts`, which every reader of a conversation shares.

export interface ToolMeta {
  kind: StepKind;
  icon: string; // single display-width glyph
  color: string; // ink color for the chip when active/pending
  doing: string; // present-tense label while the call is in flight ("Editing")
  done: string; // past-tense label once a result arrived ("Edited")
}

const TABLE: Record<StepKind, Omit<ToolMeta, 'kind'>> = {
  read: { icon: '◉', color: 'blue', doing: 'Reading', done: 'Read' },
  edit: { icon: '✎', color: 'yellow', doing: 'Editing', done: 'Edited' },
  command: { icon: '▸', color: 'cyan', doing: 'Running', done: 'Ran' },
  search: { icon: '⌕', color: 'blue', doing: 'Searching', done: 'Searched' },
  web: { icon: '⌕', color: 'blue', doing: 'Searching', done: 'Searched' },
  agent: { icon: '◆', color: 'magenta', doing: 'Running', done: 'Ran' },
  plan: { icon: '☰', color: 'cyan', doing: 'Planning', done: 'Planned' },
  question: { icon: '?', color: 'green', doing: 'Asking', done: 'Asked' },
  server: { icon: '⚙', color: 'cyan', doing: 'Calling', done: 'Called' },
  other: { icon: '✱', color: 'cyan', doing: 'Running', done: 'Ran' },
};
const WHOLE = { icon: '✚', color: 'yellow', doing: 'Writing', done: 'Wrote' } as const;

export function toolMeta(name: string): ToolMeta {
  const kind = stepKind(name);
  return { kind, ...(kind === 'edit' && writesWhole(name) ? WHOLE : TABLE[kind]) };
}

/** Human label for a tool name: strip the `mcp__server__` prefix, tidy a couple of known
 *  verbose names. Used wherever the actual tool identity (not its category) should show. */
export function toolDisplayName(name: string): string {
  if (name === 'AskUserQuestion') return 'Ask';
  if (name.startsWith('mcp__')) {
    const parts = name.split('__').filter(Boolean);
    return parts[parts.length - 1] ?? name;
  }
  return name;
}

// Steps whose action reads better as a tense-inflected verb ("Reading"/"Read") than as the raw tool
// name. The rest (agents, servers and what is none of these) keep their identity name.
const VERBS = new Set<StepKind>(['read', 'edit', 'command', 'search', 'web']);

/** The label shown on a tool card's top line, given its live state. */
export function toolLabel(name: string, pending: boolean): string {
  const meta = toolMeta(name);
  if (VERBS.has(meta.kind)) return pending ? meta.doing : meta.done;
  return toolDisplayName(name);
}
