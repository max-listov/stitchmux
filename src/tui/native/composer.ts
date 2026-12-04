import type { Key } from 'ink';
import { sanitize, wrapText } from '../format.ts';

const MAX_HISTORY = 100;

export interface ComposerState {
  readonly text: string;
  readonly cursor: number;
  readonly history: readonly string[];
  readonly historyIndex: number;
  readonly savedDraft: string;
}

export function normalizeComposerNewlines(raw: string): string {
  return raw.replace(/\r\n|\r/g, '\n');
}

export function createComposerState(history: readonly string[] = []): ComposerState {
  return {
    text: '',
    cursor: 0,
    history,
    historyIndex: -1,
    savedDraft: '',
  };
}

export function insertComposerText(state: ComposerState, raw: string): ComposerState {
  const normalized = normalizeComposerNewlines(raw);
  if (normalized.length === 0) return state;
  const before = state.text.slice(0, state.cursor);
  const after = state.text.slice(state.cursor);
  return {
    ...state,
    text: before + normalized + after,
    cursor: state.cursor + normalized.length,
    historyIndex: -1,
  };
}

export function backspaceComposer(state: ComposerState): ComposerState {
  if (state.cursor <= 0) return state;
  const before = state.text.slice(0, state.cursor);
  const chars = [...before];
  const removed = chars.pop();
  const nextBefore = chars.join('');
  const step = removed?.length ?? 1;
  return {
    ...state,
    text: nextBefore + state.text.slice(state.cursor),
    cursor: state.cursor - step,
    historyIndex: -1,
  };
}

export function deleteComposerForward(state: ComposerState): ComposerState {
  if (state.cursor >= state.text.length) return state;
  const after = state.text.slice(state.cursor);
  const first = [...after][0];
  const step = first?.length ?? 1;
  return {
    ...state,
    text: state.text.slice(0, state.cursor) + state.text.slice(state.cursor + step),
    historyIndex: -1,
  };
}

export function moveComposerLeft(state: ComposerState): ComposerState {
  if (state.cursor <= 0) return state;
  const before = state.text.slice(0, state.cursor);
  const chars = [...before];
  const last = chars.pop();
  return { ...state, cursor: state.cursor - (last?.length ?? 1) };
}

export function moveComposerRight(state: ComposerState): ComposerState {
  if (state.cursor >= state.text.length) return state;
  const after = state.text.slice(state.cursor);
  const first = [...after][0];
  return { ...state, cursor: state.cursor + (first?.length ?? 1) };
}

export function moveComposerLineStart(state: ComposerState): ComposerState {
  const prevNl = state.text.lastIndexOf('\n', Math.max(0, state.cursor - 1));
  return { ...state, cursor: prevNl === -1 ? 0 : prevNl + 1 };
}

export function moveComposerLineEnd(state: ComposerState): ComposerState {
  const nextNl = state.text.indexOf('\n', state.cursor);
  return { ...state, cursor: nextNl === -1 ? state.text.length : nextNl };
}

export function moveComposerUp(state: ComposerState): ComposerState {
  const prevNl = state.text.lastIndexOf('\n', Math.max(0, state.cursor - 1));
  if (prevNl === -1) return historyPrev(state);
  const col = state.cursor - (prevNl + 1);
  const prevPrevNl = prevNl > 0 ? state.text.lastIndexOf('\n', prevNl - 1) : -1;
  const lineStart = prevPrevNl === -1 ? 0 : prevPrevNl + 1;
  const lineLen = prevNl - lineStart;
  return { ...state, cursor: lineStart + Math.min(col, lineLen) };
}

export function moveComposerDown(state: ComposerState): ComposerState {
  const nextNl = state.text.indexOf('\n', state.cursor);
  if (nextNl === -1) return historyNext(state);
  const prevNl = state.text.lastIndexOf('\n', Math.max(0, state.cursor - 1));
  const col = state.cursor - (prevNl === -1 ? 0 : prevNl + 1);
  const nextStart = nextNl + 1;
  const nextEnd = state.text.indexOf('\n', nextStart);
  const lineLen = (nextEnd === -1 ? state.text.length : nextEnd) - nextStart;
  return { ...state, cursor: nextStart + Math.min(col, lineLen) };
}

export function historyPrev(state: ComposerState): ComposerState {
  if (state.history.length === 0) return state;
  const nextIdx =
    state.historyIndex === -1 ? state.history.length - 1 : Math.max(0, state.historyIndex - 1);
  const entry = state.history[nextIdx];
  if (entry === undefined) return state;
  return {
    ...state,
    text: entry,
    cursor: entry.length,
    historyIndex: nextIdx,
    savedDraft: state.historyIndex === -1 ? state.text : state.savedDraft,
  };
}

export function historyNext(state: ComposerState): ComposerState {
  if (state.historyIndex === -1) return state;
  const nextIdx = state.historyIndex + 1;
  if (nextIdx >= state.history.length) {
    return {
      ...state,
      text: state.savedDraft,
      cursor: state.savedDraft.length,
      historyIndex: -1,
    };
  }
  const entry = state.history[nextIdx];
  if (entry === undefined) return state;
  return {
    ...state,
    text: entry,
    cursor: entry.length,
    historyIndex: nextIdx,
  };
}

export function clearComposerDraft(state: ComposerState): ComposerState {
  return { ...state, text: '', cursor: 0, historyIndex: -1, savedDraft: '' };
}

export function submitComposerDraft(state: ComposerState): {
  readonly submitted: string | null;
  readonly next: ComposerState;
} {
  const trimmed = state.text.trim();
  if (trimmed.length === 0) {
    return { submitted: null, next: clearComposerDraft(state) };
  }
  const last = state.history[state.history.length - 1];
  const nextHistory =
    last === trimmed ? state.history : [...state.history, trimmed].slice(-MAX_HISTORY);
  return {
    submitted: trimmed,
    next: {
      text: '',
      cursor: 0,
      history: nextHistory,
      historyIndex: -1,
      savedDraft: '',
    },
  };
}

/**
 * Detect newline insertion keys across terminals (Kitty keyboard protocol + legacy VT):
 * `Shift+Enter`, `Alt/Meta+Enter`, raw LF `\n`, and `Ctrl+J`.
 */
export function isComposerNewlineKey(input: string, key: Key): boolean {
  if (key.return && (key.shift || key.meta)) return true;
  if (input === '\n') return true;
  if (key.ctrl && input.toLowerCase() === 'j') return true;
  return false;
}

/** Plain Enter submits; modified Enter and Ctrl+J insert a newline instead. */
export function isComposerSubmitKey(input: string, key: Key): boolean {
  if (isComposerNewlineKey(input, key)) return false;
  return key.return && !key.shift && !key.meta && !key.ctrl;
}

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: string;
}

/** Parse a slash command only when the draft begins directly with `/name`. */
export function parseSlashInput(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  if (trimmed.includes('\n')) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (match?.[1] === undefined) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

export interface ComposerKeyOutcome {
  readonly next: ComposerState;
  readonly submitted: string | null;
  readonly handled: boolean;
}

/** Apply one `useInput` event to `ComposerState`, normalizing embedded `\r\n`/`\r` to `\n`. */
export function applyComposerInput(
  state: ComposerState,
  input: string,
  key: Key,
): ComposerKeyOutcome {
  if (isComposerNewlineKey(input, key)) {
    return { next: insertComposerText(state, '\n'), submitted: null, handled: true };
  }
  if (isComposerSubmitKey(input, key)) {
    const res = submitComposerDraft(state);
    return { next: res.next, submitted: res.submitted, handled: true };
  }
  if (key.delete && !key.backspace) {
    return { next: deleteComposerForward(state), submitted: null, handled: true };
  }
  if (key.backspace) {
    return { next: backspaceComposer(state), submitted: null, handled: true };
  }
  if (key.leftArrow) return { next: moveComposerLeft(state), submitted: null, handled: true };
  if (key.rightArrow) return { next: moveComposerRight(state), submitted: null, handled: true };
  if (key.upArrow) return { next: moveComposerUp(state), submitted: null, handled: true };
  if (key.downArrow) return { next: moveComposerDown(state), submitted: null, handled: true };
  if (key.home || (key.ctrl && input.toLowerCase() === 'a')) {
    return { next: moveComposerLineStart(state), submitted: null, handled: true };
  }
  if (key.end || (key.ctrl && input.toLowerCase() === 'e')) {
    return { next: moveComposerLineEnd(state), submitted: null, handled: true };
  }
  if (key.ctrl && input.toLowerCase() === 'u') {
    return { next: clearComposerDraft(state), submitted: null, handled: true };
  }
  if (key.ctrl || key.meta || key.escape || key.tab) {
    return { next: state, submitted: null, handled: false };
  }
  if (input.length > 0) {
    return { next: insertComposerText(state, input), submitted: null, handled: true };
  }
  return { next: state, submitted: null, handled: false };
}

export interface ComposerRenderWindow {
  readonly lines: readonly string[];
  readonly totalLines: number;
  readonly cursorLineInWindow: number;
}

/**
 * Wrap composer text with an inline cursor marker and bound the output to `maxRows` lines
 * centered around the active cursor row so giant pasted text never overflows the frame.
 */
export function composerVisualWindow(
  state: ComposerState,
  width: number,
  maxRows = 5,
): ComposerRenderWindow {
  const safeW = Math.max(8, width);
  const safeMax = Math.max(1, maxRows);
  const before = sanitize(state.text.slice(0, state.cursor));
  const after = sanitize(state.text.slice(state.cursor));
  const marked = `${before}▏${after}`;
  const wrapped = wrapText(marked, safeW);
  const cursorIdx = Math.max(
    0,
    wrapped.findIndex((line) => line.includes('▏')),
  );
  if (wrapped.length <= safeMax) {
    return { lines: wrapped, totalLines: wrapped.length, cursorLineInWindow: cursorIdx };
  }
  let start = Math.max(0, cursorIdx - Math.floor(safeMax / 2));
  if (start + safeMax > wrapped.length) start = Math.max(0, wrapped.length - safeMax);
  return {
    lines: wrapped.slice(start, start + safeMax),
    totalLines: wrapped.length,
    cursorLineInWindow: cursorIdx - start,
  };
}
