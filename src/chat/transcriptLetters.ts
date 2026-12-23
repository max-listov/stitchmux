import { rec, str } from '../agent/transcript/normalize.ts';
import type {
  ChatMessage,
  ChatTarget,
  MachineConfig,
  TranscriptMessage,
} from '../types.ts';
import { isOneOf } from '../util/oneOf.ts';
import { peerOfLabel } from './envelope.ts';
import { humanLabel, targetLabel } from './identity.ts';
import type { SentLetterState } from './sentLetterSchema.ts';
import { sentRecords } from './sentLetters.ts';
import type { TranscriptLetter } from './transcriptLetterSchema.ts';

/**
 * The letters a tool call sent. What was sent is read from this machine's record, not from the
 * command: a text may come from a file, a variable or a here-document, and only the record has it.
 * The command says which calls to ask about, and speaks for a letter that is not recorded yet.
 */

/** Options of `stitchmux msg` that take no value; every other one is followed by its value. */
export const MSG_SWITCHES = [
  'json',
  'interrupt',
  'despite-plan-limit',
  'schema',
] as const;
/** What `stitchmux msg` does instead of sending. */
const NOT_LETTERS = new Set(['cancel', 'pending', 'sent']);

interface Word {
  text: string;
  /** The shell replaces a part of it, so what it says is not known from here. */
  computed: boolean;
}

/** The words of one shell command, up to where it ends. */
function wordsOf(command: string): Word[] {
  const words: Word[] = [];
  let word: Word | null = null;
  let quote = '';
  for (let at = 0; at < command.length; at++) {
    const char = command.charAt(at);
    if (quote === "'") {
      if (char === "'") quote = '';
      else if (word) word.text += char;
      continue;
    }
    if (char === '\\') {
      at++;
      const next = command[at] ?? '';
      if (next === '\n') continue;
      word ??= { text: '', computed: false };
      word.text += quote === '"' && !'"\\$`'.includes(next) ? `\\${next}` : next;
      continue;
    }
    if (quote === '' && /[\s;&|<>()]/.test(char)) {
      if (word) words.push(word);
      word = null;
      if (char !== ' ' && char !== '\t') break;
      continue;
    }
    word ??= { text: '', computed: false };
    if (char === quote) quote = '';
    else if (quote === '' && (char === '"' || char === "'")) quote = char;
    else {
      if (char === '$' || char === '`') word.computed = true;
      word.text += char;
    }
  }
  if (word) words.push(word);
  return words;
}

interface Asked {
  to: Word;
  task: Word | null;
  text: Word | null;
}

function askedBy(command: string): Asked[] {
  return [...command.matchAll(/(?:^|[\s;&|(/])stitchmux\s+msg\s+/g)].flatMap((found) => {
    const words = wordsOf(command.slice(found.index + found[0].length));
    const plain: Word[] = [];
    let task: Word | null = null;
    for (let at = 0; at < words.length; at++) {
      const word = words[at];
      if (word === undefined) break;
      if (!word.text.startsWith('--')) {
        plain.push(word);
        continue;
      }
      const [name = '', value] = word.text.slice(2).split(/=(.*)/s);
      if (isOneOf(MSG_SWITCHES, name)) continue;
      const given =
        value === undefined ? words[++at] : { text: value, computed: word.computed };
      if (name === 'task') task = given ?? null;
    }
    const [to, ...said] = plain;
    if (to === undefined || said.length === 0 || NOT_LETTERS.has(to.text)) return [];
    const text = {
      text: said.map((word) => word.text).join(' '),
      computed: said.some((word) => word.computed),
    };
    return [{ to, task, text }];
  });
}

/** A tool call as far as its letters go, stored or still running. */
export interface LetterCall {
  readonly input: string | null;
  readonly text: string | null;
  /** When it began; null when only its end is known. */
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly done: boolean;
  readonly failed: boolean;
  readonly output: string | null;
}

export const storedCall = (message: TranscriptMessage): LetterCall => ({
  input: message.input,
  text: message.text,
  startedAt: message.createdAt,
  endedAt: message.doneAt,
  done: message.done,
  failed: message.status === 'error',
  output: message.resultText,
});

/** The command line of a call, from its input as it is stored. */
function commandOf(call: LetterCall): string {
  try {
    const input = rec(JSON.parse(call.input ?? ''));
    const value = input?.command ?? input?.cmd ?? input?.CommandLine;
    if (Array.isArray(value))
      return value.filter((part) => typeof part === 'string').join(' ');
    if (typeof value === 'string') return value;
  } catch {
    // Cut to the display limit: the quotes and line ends of JSON are still escaped in it.
    const cut = (call.input ?? '').replace(/\\(["\\/nt])/g, (_, char: string) =>
      char === 'n' ? '\n' : char === 't' ? '\t' : char,
    );
    if (cut !== '') return cut;
  }
  return str(call.text) ?? '';
}

/** `host-a:agent-a`, `owner`, `owner/<name>`: what a person would write to reach it. */
const address = (to: ChatTarget): string =>
  to.kind === 'owner' || to.kind === 'external' ? targetLabel(to) : humanLabel(to);

const shown = (word: Word): string => (word.computed ? '…' : word.text);

export type LetterReader = (call: LetterCall) => TranscriptLetter[];

/** The moment before a call its letter may already carry, and after it: two clocks of one machine. */
const SLACK_MS = 2_000;
/** How far before its end a call is looked for that does not say when it began. */
const LONGEST_MS = 60_000;

/** Reads the letters of one session's calls. The record is read on the first call that sent one. */
export function letterReader(m: MachineConfig, session: string): LetterReader {
  let records: Array<{ message: ChatMessage; state: SentLetterState }> | null = null;
  const sentIn = (call: LetterCall) => {
    records ??= sentRecords(m)
      .filter(
        ({ message: { from } }) => from.kind === 'managed' && from.session === session,
      )
      .sort((left, right) => left.message.ts.localeCompare(right.message.ts));
    const to = call.endedAt === null ? Date.now() : Date.parse(call.endedAt);
    const from =
      call.startedAt === null ? to - LONGEST_MS : Date.parse(call.startedAt) - SLACK_MS;
    return records.filter(({ message: { ts } }) => {
      const at = Date.parse(ts);
      return at >= from && at <= to + SLACK_MS;
    });
  };
  return (call) => {
    if (!/stitchmux\s+msg\s/.test(call.input ?? '')) return [];
    const asked = askedBy(commandOf(call));
    if (asked.length === 0) return [];
    const near = sentIn(call);
    const output = call.output ?? '';
    const named = near.filter(({ message: { id } }) => output.includes(id));
    // Its output may be cut or thrown away. Then the letter is the one that went where it was sent.
    const recorded =
      named.length > 0
        ? named
        : near
            .filter(({ message: { to } }) =>
              asked.some(
                (one) => one.to.computed || `:${address(to)}`.endsWith(`:${one.to.text}`),
              ),
            )
            // Without a beginning the ones before it are near as well: its own are the last.
            .slice(call.startedAt === null ? -asked.length : 0);
    if (recorded.length > 0)
      return recorded.map(({ message: letter, state }) => ({
        state,
        id: letter.id,
        to: address(letter.to),
        peer: peerOfLabel(targetLabel(letter.to)),
        task: letter.task,
        text: letter.body,
      }));
    // Ended well and recorded nothing: it printed help, or belongs to another machine's record.
    if (call.done && !call.failed) return [];
    return asked.map(({ to, task, text }) => ({
      state: call.done ? 'failed' : 'sending',
      id: null,
      to: shown(to),
      peer: to.computed ? null : peerOfLabel(to.text),
      task: task === null || task.computed ? null : task.text,
      text: text === null || text.computed ? null : text.text,
    }));
  };
}
