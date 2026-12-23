import { afterEach, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { messageParts } from '../src/agent/transcript/messageParts.ts';
import { messageEntries, storedEntries } from '../src/conversation/entries.ts';
import { type History, joinParts } from '../src/conversation/history.ts';
import {
  ConversationReader,
  type ConversationSource,
  ConversationUnavailable,
  type HistoryWindow,
} from '../src/conversation/reader.ts';
import { ConversationPane } from '../src/tui/conversation/ConversationPane.tsx';
import { withMarks } from '../src/tui/conversation/marks.ts';
import { entryRows } from '../src/tui/conversation/rows.ts';
import {
  type ConversationView,
  useConversationView,
} from '../src/tui/conversation/useConversationView.ts';
import { lineText, lineWidth } from '../src/tui/segments.ts';
import type { TranscriptJson, TranscriptMessage } from '../src/types.ts';
import { makeTranscriptMsg } from './helpers/nativeClientStateFixture.ts';
import { instance, present, standIn } from './helpers/present.ts';

/**
 * One conversation, however it is read: in pages from the end, again whenever it grows, and always
 * without a line missing, a line twice, or the line being read moving under the reader.
 */

const at = (line: number): string =>
  new Date(Date.UTC(2026, 0, 1, 12) + line * 60_000).toISOString();

const said = (line: number, over: Partial<TranscriptMessage> = {}): TranscriptMessage =>
  makeTranscriptMsg({
    id: `m${line}`,
    seq: line,
    role: line % 2 === 1 ? 'user' : 'assistant',
    kind: 'message',
    text: `message ${line}`,
    createdAt: at(line),
    ...over,
  });

/** A stored conversation that answers windows the way the transcript contract does. */
class Stored implements ConversationSource {
  readonly pageLines = 10;
  readonly asked: HistoryWindow[] = [];
  failing: string | null = null;
  constructor(public lines: TranscriptMessage[]) {}

  async read(window: HistoryWindow): Promise<TranscriptJson> {
    this.asked.push(window);
    if (this.failing !== null) throw new Error(this.failing);
    const last = this.lines.length;
    // Older pages take longer than the end does, so an answer can come back out of date.
    await Bun.sleep('before' in window ? 3 : 1);
    const [from, to] =
      'tail' in window
        ? [Math.max(1, last - window.tail + 1), last]
        : 'cursor' in window
          ? [window.cursor + 1, last]
          : [Math.max(1, window.before - window.limit), window.before - 1];
    return standIn<TranscriptJson>({
      source: { available: true },
      window: {
        firstLine: from,
        lastLine: 'before' in window ? last : to,
        reachedStart: from === 1,
        earlierFiles: 0,
      },
      messages: this.lines.slice(from - 1, to).map((message) => ({ ...message })),
    });
  }
}

const numbered = (count: number): TranscriptMessage[] =>
  Array.from({ length: count }, (_, index) => said(index + 1));
const signal = new AbortController().signal;
const seqs = (history: History): number[] =>
  history.messages.map((message) => message.seq);
const upTo = (count: number, from = 1): number[] =>
  Array.from({ length: count - from + 1 }, (_, index) => index + from);

test('a conversation is read from its end up to its first line, and then nothing more is asked for', async () => {
  const stored = new Stored(numbered(137));
  const reader = new ConversationReader(stored);
  const end = await reader.refresh(signal);
  expect(seqs(end)).toEqual(upTo(137, 128));
  expect(end.reachedStart).toBe(false);
  let history = end;
  for (let step = 0; step < 20 && !history.reachedStart; step++)
    history = await reader.older(signal);
  expect(history.reachedStart).toBe(true);
  expect(seqs(history)).toEqual(upTo(137));
  const { length } = stored.asked;
  await reader.older(signal);
  expect(stored.asked).toHaveLength(length);
});

test('lines written while older ones are read are neither lost nor shown twice', async () => {
  const stored = new Stored(numbered(300));
  const reader = new ConversationReader(stored);
  await reader.refresh(signal);
  // Growth far past one page, which also moves settled lines out of the part that is read again.
  for (const size of [304, 331, 370, 371]) {
    const older = reader.older(signal);
    stored.lines = numbered(size);
    await Promise.all([older, reader.refresh(signal)]);
  }
  const history = await reader.older(signal, 5_000);
  expect(seqs(history)).toEqual(upTo(371));
  // The part read again on every change stays small, however long the conversation is.
  expect(history.lastLine - history.recentFrom).toBeLessThanOrEqual(3 * stored.pageLines);
});

test('what did not change is the same object after the next reading', async () => {
  const stored = new Stored(numbered(30));
  const reader = new ConversationReader(stored);
  const before = await reader.refresh(signal);
  stored.lines = [...numbered(29), said(30, { text: 'rewritten' }), said(31)];
  const after = await reader.refresh(signal);
  expect(after.messages[0]).toBe(present(before.messages[0], 'before.messages[0]'));
  expect(after.messages.at(-2)?.text).toBe('rewritten');
  expect(after.messages.at(-1)?.seq).toBe(31);
});

test('a shorter file in place of the old one is another conversation', async () => {
  const stored = new Stored(numbered(80));
  const reader = new ConversationReader(stored);
  await reader.older(signal, 5_000);
  stored.lines = numbered(4);
  const history = await reader.refresh(signal);
  expect(seqs(history)).toEqual([1, 2, 3, 4]);
  expect(history.reachedStart).toBe(true);
});

test('a storage with nothing to read says why', async () => {
  const reader = new ConversationReader({
    pageLines: 10,
    read: async () =>
      standIn<TranscriptJson>({
        source: { available: false, error: 'native history unavailable' },
      }),
  });
  const error = await reader.refresh(signal).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ConversationUnavailable);
  expect(instance(error, Error).message).toBe('native history unavailable');
});

test('a result read on the page after its call completes that call', () => {
  const call = said(1, {
    role: 'assistant',
    kind: 'tool_call',
    toolCallId: 'call-1',
    toolName: 'Bash',
    done: false,
    text: 'ls',
  });
  const result = said(2, {
    role: 'tool',
    kind: 'tool_result',
    toolCallId: 'call-1',
    text: 'a\nb\nc',
  });
  const stray = said(3, {
    kind: 'tool_result',
    toolCallId: 'call-0',
    text: 'older still',
  });
  const joined = joinParts([call], [result, stray]);
  expect(joined.map((message) => message.id)).toEqual(['m1', 'm3']);
  expect(joined[0]).toMatchObject({
    done: true,
    resultText: 'a\nb\nc',
    result: '3 lines',
  });
  // Joined again it is the same object, so its rows are not laid out again.
  expect(joinParts([call], [result, stray])[0]).toBe(present(joined[0], 'joined[0]'));
});

test('no row is wider than the pane, whatever is in the conversation', () => {
  const messages = [
    said(1, {
      text: `${'漢字 '.repeat(40)}\n\`\`\`ts\nconst a = '${'x'.repeat(200)}';\n\`\`\``,
    }),
    said(2, { text: `# Head\n- **bold ${'long '.repeat(30)}** end 🟢🟢🟢` }),
    said(3, { role: 'system', text: `note ${'y'.repeat(300)}` }),
    said(4, {
      role: 'assistant',
      kind: 'tool_call',
      toolName: 'Bash',
      text: `echo ${'z '.repeat(120)}`,
      input: '{"command":"echo"}',
      resultText: 'out\n'.repeat(40),
      result: '40 lines',
      done: true,
    }),
  ];
  const { entries } = storedEntries(messages);
  expect(entries).toHaveLength(4);
  for (const width of [12, 37, 80])
    for (const detail of ['compact', 'verbose'] as const)
      for (const entry of entries)
        for (const row of entryRows(entry, width, detail))
          expect(lineWidth(row.line)).toBeLessThanOrEqual(width);
});

test('the beginning is called one only when the first line has been read, and days are told apart', () => {
  const entries = storedEntries([
    said(1),
    said(2, { createdAt: '2026-01-03T12:00:00.000Z' }),
  ]).entries;
  const marks = (over: Partial<Parameters<typeof withMarks>[1]>): string[] =>
    withMarks(entries, {
      reachedStart: true,
      earlierFiles: 0,
      progress: 0.42,
      failure: null,
      ...over,
    }).flatMap((entry) => (entry.kind === 'mark' ? [entry.text] : []));
  expect(marks({})).toEqual([
    'beginning of the conversation · Thu, 1 Jan 2026',
    'Sat, 3 Jan 2026',
  ]);
  expect(marks({ reachedStart: false })[0]).toBe('reading earlier messages… 42%');
  expect(marks({ earlierFiles: 2 })[0]).toBe(
    'this file begins here · 2 earlier files of it not shown',
  );
  expect(marks({ reachedStart: false, failure: 'host away' })[0]).toContain('host away');
});

test('a harness record is one quiet line, and one that says nothing is not shown', () => {
  const shown = (text: string): string | null => {
    const [entry] = messageEntries(
      said(1, { id: text, text, parts: messageParts(text) }),
    ).entries;
    return entry === undefined
      ? null
      : lineText(entryRows(entry, 60, 'compact')[0]?.line ?? []);
  };
  expect(
    shown('<command-name>/clear</command-name>\n<command-args></command-args>'),
  ).toBe('· /clear');
  expect(
    shown('<task-notification>\n<task-id>b1</task-id>\n<summary>Tests passed</summary>'),
  ).toBe('· Tests passed');
  expect(shown('<local-command-caveat>Caveat: ignore</local-command-caveat>')).toBeNull();
});

// ── On screen ───────────────────────────────────────────────────────────────

const WIDTH = 60;
const HEIGHT = 12;
const open: { unmount(): void }[] = [];
afterEach(() => {
  for (const screen of open.splice(0)) screen.unmount();
});

interface ScreenProps {
  now: History;
  older: (budgetMs: number, signal: AbortSignal) => Promise<void>;
  show: (view: ConversationView) => void;
}

function Screen({ now, older, show }: ScreenProps) {
  const view = useConversationView({
    conversation: 'c',
    entries: storedEntries(now.messages).entries,
    history: now,
    older,
    width: WIDTH,
    height: HEIGHT,
    detail: 'compact',
  });
  show(view);
  return (
    <ConversationPane view={view} width={WIDTH} spin='⠋' color='cyan' empty='nothing' />
  );
}

async function shown(stored: Stored) {
  const reader = new ConversationReader(stored);
  let history = await reader.refresh(signal);
  let view: ConversationView | null = null;
  const element = () => (
    <Screen
      now={history}
      show={(next) => {
        view = next;
      }}
      older={async (budget, abort) => {
        history = await reader.older(abort, budget);
        screen.rerender(element());
      }}
    />
  );
  const screen = render(element());
  open.push(screen);
  const lines = (): string[] => (screen.lastFrame() ?? '').split('\n');
  const until = async (met: () => boolean): Promise<void> => {
    const limit = Date.now() + 10_000;
    while (!met()) {
      if (Date.now() > limit) throw new Error(`never shown:\n${lines().join('\n')}`);
      await Bun.sleep(5);
    }
  };
  return {
    lines,
    until,
    view: () => present(view, 'a view'),
    grow: async (count: number): Promise<void> => {
      stored.lines = numbered(count);
      history = await reader.refresh(signal);
      screen.rerender(element());
      await Bun.sleep(20);
    },
  };
}

const text = (lines: string[]): string =>
  lines.map((line) => line.replace(/[│┃]\s*$/, '')).join('\n');

test('scrolling up goes on through every message to the beginning, which is named only there', async () => {
  const stored = new Stored(numbered(120));
  const screen = await shown(stored);
  await screen.until(() => text(screen.lines()).includes('message 120'));
  const seen = new Set<string>();
  const look = (): void => {
    const lines = screen.lines();
    expect(lines.length).toBeLessThanOrEqual(HEIGHT);
    for (const [found] of text(lines).matchAll(/message \d+/g)) seen.add(found);
    if (!seen.has('message 1'))
      expect(text(lines)).not.toContain('beginning of the conversation');
  };
  for (
    let step = 0;
    step < 400 && !text(screen.lines()).includes('beginning of the');
    step++
  ) {
    look();
    screen.view().scrollBy(-4);
    await Bun.sleep(8);
  }
  look();
  expect(text(screen.lines())).toContain(
    'beginning of the conversation · Thu, 1 Jan 2026',
  );
  expect(seen.size).toBe(120);
});

test('one key goes to the very beginning however much there is to read, and one goes back', async () => {
  const screen = await shown(new Stored(numbered(400)));
  screen.view().toStart();
  await screen.until(() =>
    text(screen.lines()).includes('beginning of the conversation'),
  );
  expect(text(screen.lines())).toMatch(/message 1\s*\n/);
  screen.view().toEnd();
  await screen.until(() => text(screen.lines()).includes('message 400'));
});

test('new messages below and older ones above leave the line being read where it is', async () => {
  const screen = await shown(new Stored(numbered(200)));
  screen.view().scrollBy(-9);
  await Bun.sleep(60);
  const reading = text(screen.lines());
  const top = screen.view().bar.top;
  await screen.grow(203);
  await screen.grow(230);
  expect(text(screen.lines())).toBe(reading);
  expect(screen.view().below).toBeGreaterThan(9);
  expect(top).toBeGreaterThan(0);
  // At the end the view follows instead.
  screen.view().toEnd();
  await screen.until(() => text(screen.lines()).includes('message 230'));
  await screen.grow(231);
  expect(text(screen.lines())).toContain('message 231');
});

test('a page that cannot be read is said in its place and asked for again only by the reader', async () => {
  const stored = new Stored(numbered(100));
  const screen = await shown(stored);
  await Bun.sleep(60);
  stored.failing = 'host away';
  screen.view().toStart();
  await screen.until(() => text(screen.lines()).includes('host away'));
  const { length } = stored.asked;
  await Bun.sleep(80);
  expect(stored.asked).toHaveLength(length);
  stored.failing = null;
  screen.view().toStart();
  await screen.until(() =>
    text(screen.lines()).includes('beginning of the conversation'),
  );
});

test('a short conversation starts at the top of the pane', async () => {
  const screen = await shown(new Stored(numbered(2)));
  expect(screen.lines()[0]).toContain('beginning of the conversation');
  expect(text(screen.lines())).toContain('message 2');
});
