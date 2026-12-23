import type { HarnessNote, MessagePart } from './messagePartsSchema.ts';

/**
 * Reads a message of the user's side into what the user said and what a runtime wrote there.
 *
 * One message may hold both, in any order, so the answer is a sequence. A tag counts only where a
 * runtime puts one, at the beginning of a line or right after another: a tag quoted inside a
 * sentence stays the sentence's.
 * Pure and browser-safe.
 */

const TAGS = [
  'command-name',
  'command-message',
  'command-args',
  'local-command-caveat',
  'local-command-stdout',
  'local-command-stderr',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'task-notification',
  'system-reminder',
  'user-prompt-submit-hook',
  'environment_context',
  'user_instructions',
  'INSTRUCTIONS',
  'codex_delegation',
  'turn_aborted',
  'external_codex_apps_[a-z_]*',
  'pasted_content',
].join('|');
/** The end of a tag may repeat what its beginning says about it: a paste is closed by its own id. */
const TAGGED = new RegExp(
  `(?<=^|\\n|</(?:${TAGS})(?: [^>\\n]*)?>)[ \\t]*<(${TAGS})( [^>\\n]*)?>([\\s\\S]*?)</\\1(?:\\2)?>[ \\t]*`,
  'g',
);
/** The beginning of a tag whose end was cut off with the rest of the text. */
const OPENED = new RegExp(`^\\s*<(${TAGS})(?: [^>\\n]*)?>`);

/** The summary a compacted conversation goes on from. It quotes that conversation, tags and all. */
const COMPACTION =
  /^(?:This session is being continued from a previous conversation|# Resuming from a compaction)/;

/** Records without tags, known by how they begin. */
const UNTAGGED: ReadonlyArray<readonly [RegExp, (text: string) => HarnessNote]> = [
  [COMPACTION, (text) => ({ kind: 'compaction', text })],
  [
    /^(?:\[Request interrupted by user|Your response above was stopped by)/,
    (text) => ({ kind: 'interrupted', text }),
  ],
  [/^\[Image: (?:original \d|source: )/, (text) => ({ kind: 'picture', text })],
  [/^<\/?image[ >]/, (text) => ({ kind: 'picture', text })],
  [/^# AGENTS\.md instructions/, (text) => ({ kind: 'instructions', text })],
  [/^Caveat: The messages below/, (text) => ({ kind: 'caveat', text })],
  // Around a letter it is the way the letter came, not a record.
  [
    /^Stop hook feedback:(?!\s*\[(?:chat from|input via|application input via) )/,
    (text) => ({ kind: 'hook', text: afterColon(text) }),
  ],
  [
    /^Base directory for this skill: /,
    (text) => {
      const [first = '', ...rest] = text.split('\n');
      return { kind: 'skill', folder: afterColon(first), text: rest.join('\n').trim() };
    },
  ],
];

const afterColon = (text: string): string => text.slice(text.indexOf(':') + 1).trim();

/** A command as it was typed, before the runtime wrote it down again in tags: one word, and at most
 *  one more. `/compact now, and then look at …` is a sentence. */
const TYPED = /^(\/[a-z][a-z0-9:-]{0,60})(?:[ \t]+(\S{1,60}))?$/;

// The escape is named by its code: a control character in a literal is almost always a slip.
const COLORS = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[\\x20-\\x2F]*[\\x40-\\x7E]`,
  'g',
);

const inside = (text: string, tag: string): string | null =>
  new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1]?.trim() ?? null;
const allInside = (text: string, tag: string): string[] =>
  [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(([, body]) =>
    (body ?? '').trim(),
  );

const STATUSES = ['completed', 'failed', 'killed', 'stopped', 'running'] as const;
const TASK_FIELDS = new Set([
  'task-id',
  'tool-use-id',
  'output-file',
  'status',
  'summary',
  'task-type',
]);

function taskNote(body: string, truncated: boolean): HarnessNote {
  const details = [...body.matchAll(/<([a-z_-]+)>([\s\S]*?)<\/\1>/g)].flatMap(
    ([, name = '', value = '']) =>
      TASK_FIELDS.has(name) || value.trim() === '' ? [] : [{ name, text: value.trim() }],
  );
  const [, name, value] =
    (truncated ? /<([a-z_-]+)>(?![\s\S]*<\/\1>)([\s\S]*)$/.exec(body) : null) ?? [];
  if (
    name !== undefined &&
    value !== undefined &&
    !TASK_FIELDS.has(name) &&
    value.trim() !== ''
  )
    details.push({ name, text: value.trim() });
  const status = inside(body, 'status');
  return {
    kind: 'task',
    taskIds: allInside(body, 'task-id'),
    status: STATUSES.find((known) => known === status) ?? 'unknown',
    summary: inside(body, 'summary'),
    outputFile: inside(body, 'output-file'),
    toolCallId: inside(body, 'tool-use-id'),
    details,
    truncated,
  };
}

function tagged(tag: string, body: string, truncated: boolean): HarnessNote {
  const text = body.replace(COLORS, '').trim();
  switch (tag) {
    case 'local-command-caveat':
      return { kind: 'caveat', text };
    case 'local-command-stdout':
    case 'bash-stdout':
      return { kind: 'output', stream: 'out', text };
    case 'local-command-stderr':
    case 'bash-stderr':
      return { kind: 'output', stream: 'err', text };
    case 'bash-input':
      return { kind: 'shell', text };
    case 'task-notification':
      return taskNote(body, truncated);
    case 'system-reminder':
      return { kind: 'reminder', text };
    case 'user-prompt-submit-hook':
      return { kind: 'hook', text };
    case 'environment_context': {
      const facts = [...body.matchAll(/<([a-z_]+)>([^<]*)<\/\1>/g)].map(
        ([, name = '', value = '']) => ({ name, value: value.trim() }),
      );
      return { kind: 'environment', facts };
    }
    case 'user_instructions':
    case 'INSTRUCTIONS':
      return { kind: 'instructions', text };
    case 'codex_delegation':
      return {
        kind: 'delegation',
        threadId: inside(body, 'source_thread_id'),
        text: inside(body, 'input') ?? text,
      };
    case 'turn_aborted':
      return { kind: 'interrupted', text };
    default:
      return { kind: 'other', tag, text };
  }
}

/** The first line that says something, without tags. */
export const firstWords = (text: string): string | null =>
  text
    .replace(/<[^>\n]*>/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '') ?? null;

function lineOf(note: HarnessNote): string | null {
  switch (note.kind) {
    case 'command':
      return note.args === null ? note.name : `${note.name} ${note.args}`;
    case 'task':
      return (
        firstWords(note.summary ?? note.details[0]?.text ?? '') ?? `task ${note.status}`
      );
    case 'environment':
      return note.facts.find(({ name }) => name === 'cwd')?.value ?? null;
    // It begins with words to the agent, and those are the same every time.
    case 'compaction':
      return 'Summary of the earlier conversation';
    // The step that looked at the picture or took the skill says so itself.
    case 'picture':
    case 'skill':
    case 'caveat':
      return null;
    default:
      return firstWords(note.text);
  }
}

export const notePart = (note: HarnessNote): MessagePart => ({
  type: 'note',
  note,
  line: lineOf(note),
});

export function messageParts(text: string): MessagePart[] {
  const parts: MessagePart[] = [];
  // The name, the message and the arguments of a command are three tags about one command.
  let command: { name: string | null; args: string | null } | null = null;
  const endCommand = () => {
    if (command !== null)
      parts.push(
        notePart({ kind: 'command', name: command.name ?? '', args: command.args }),
      );
    command = null;
  };
  const plain = (raw: string) => {
    const said = raw.trim();
    if (said === '') return;
    endCommand();
    const note = UNTAGGED.find(([begins]) => begins.test(said))?.[1](said);
    parts.push(note === undefined ? { type: 'text', text: said } : notePart(note));
  };
  const typed = TYPED.exec(text.trim());
  if (typed !== null)
    return [notePart({ kind: 'command', name: typed[1] ?? '', args: typed[2] ?? null })];

  const take = (tag: string, body: string, truncated: boolean) => {
    if (tag.startsWith('command-')) {
      command ??= { name: null, args: null };
      const value = body.trim();
      if (tag === 'command-name') command.name = value;
      else if (tag === 'command-message') command.name ??= value;
      else if (value !== '') command.args = value;
      return;
    }
    endCommand();
    if (tag === 'pasted_content') {
      if (body.trim() !== '')
        parts.push({ type: 'pasted', text: body.replace(/^\n|\n$/g, '') });
    } else parts.push(notePart(tagged(tag, body, truncated)));
  };

  let at = 0;
  for (const match of text.matchAll(TAGGED)) {
    const [whole, tag = '', , body = ''] = match;
    // From where such a summary begins there is nothing else: what looks like a tag is a quotation.
    if (
      parts.every(({ type }) => type === 'note') &&
      COMPACTION.test(text.slice(at).trimStart())
    )
      break;
    plain(text.slice(at, match.index));
    at = match.index + whole.length;
    take(tag, body, false);
  }
  const rest = text.slice(at);
  // Only what a runtime wrote begins with such a tag, and only a cut text leaves it open.
  const opened = OPENED.exec(rest);
  if (opened === null) plain(rest);
  else take(opened[1] ?? '', rest.slice(opened[0].length), true);
  endCommand();
  return parts;
}

const PASTED =
  /(?:^|\n)<pasted_content( [^>\n]*)?>\n?([\s\S]*?)(?:\n?<\/pasted_content(?:\1)?>|$)/g;

/** Only what was pasted, set apart: for a text that is known to be somebody's words. */
export function pastedParts(text: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let at = 0;
  const plain = (said: string) => {
    if (said.trim() !== '') parts.push({ type: 'text', text: said.trim() });
  };
  for (const match of text.matchAll(PASTED)) {
    plain(text.slice(at, match.index));
    at = match.index + match[0].length;
    if (match[2]?.trim()) parts.push({ type: 'pasted', text: match[2] });
  }
  plain(text.slice(at));
  return parts;
}

/**
 * Whether a message of the user's side is the runtime speaking. Counted as the user, such records
 * bury the few lines a person wrote. A command is the exception that is not one: typed, it is the
 * user's; written down in tags, it is a record.
 */
export function isHarnessText(text: string | null): boolean {
  const said = text?.trimStart() ?? '';
  const tag = OPENED.exec(said)?.[1];
  if (tag !== undefined) return tag !== 'pasted_content';
  return UNTAGGED.some(([begins]) => begins.test(said));
}
