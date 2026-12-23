import type { Key } from 'ink';
import { normalizeComposerNewlines } from './composer.ts';
import type {
  NativeApprovalDecision,
  NativePendingItem,
  NativePendingQuestion,
} from './types.ts';

export const MAX_VISIBLE_CHOICES = 6;

export const DECISION_META: Record<
  NativeApprovalDecision,
  {
    readonly key: string;
    readonly label: string;
    readonly short: string;
    readonly tiny: string;
    readonly color: string;
  }
> = {
  accept: { key: 'a', label: 'Accept', short: 'Accept', tiny: 'Ok', color: 'green' },
  acceptForSession: {
    key: 's',
    label: 'Always (session)',
    short: 'Always',
    tiny: 'All',
    color: 'cyan',
  },
  decline: { key: 'd', label: 'Decline', short: 'Decline', tiny: 'No', color: 'red' },
  cancel: { key: 'c', label: 'Cancel', short: 'Cancel', tiny: 'Can', color: 'yellow' },
};

/** Compute a scroll window of at most `maxVisible` choices centered on `optionIndex`. */
export function visibleChoiceWindow(
  totalChoices: number,
  optionIndex: number,
  maxVisible = MAX_VISIBLE_CHOICES,
): { readonly start: number; readonly end: number } {
  const cap = Math.max(1, maxVisible);
  if (totalChoices <= cap) return { start: 0, end: totalChoices };
  const clamped = Math.max(0, Math.min(optionIndex, totalChoices - 1));
  let start = Math.max(0, clamped - Math.floor(cap / 2));
  if (start + cap > totalChoices) start = totalChoices - cap;
  return { start, end: start + cap };
}

export interface PendingPromptDraft {
  readonly requestId: string;
  readonly decisionIndex: number;
  readonly questionIndex: number;
  readonly optionIndex: number;
  readonly selectedOptions: Readonly<Record<string, readonly string[]>>;
  readonly textValues: Readonly<Record<string, string>>;
  readonly typingOther: boolean;
  readonly error: string | null;
}

export function createPendingPromptDraft(item: NativePendingItem): PendingPromptDraft {
  return {
    requestId: item.requestId,
    decisionIndex: 0,
    questionIndex: 0,
    optionIndex: 0,
    selectedOptions: {},
    textValues: {},
    typingOther: false,
    error: null,
  };
}

export function activeQuestion(
  item: NativePendingItem,
  draft: PendingPromptDraft,
): NativePendingQuestion | null {
  if (item.kind !== 'input') return null;
  return item.questions[draft.questionIndex] ?? null;
}

/** True when the active pending prompt is currently accepting free-text input (for `usePaste` routing). */
export function isPendingAcceptingText(
  item: NativePendingItem | undefined,
  draft: PendingPromptDraft | null,
): boolean {
  if (item === undefined || draft === null || item.kind !== 'input') return false;
  const q = activeQuestion(item, draft);
  if (q === null) return false;
  return q.options === null || q.options.length === 0 || draft.typingOther;
}

export function pasteIntoPendingDraft(
  item: NativePendingItem,
  draft: PendingPromptDraft,
  raw: string,
): PendingPromptDraft {
  const q = activeQuestion(item, draft);
  if (q === null) return draft;
  const cleaned = normalizeComposerNewlines(raw).replace(/\n/g, ' ');
  const current = draft.textValues[q.id] ?? '';
  return {
    ...draft,
    textValues: { ...draft.textValues, [q.id]: current + cleaned },
    error: null,
  };
}

function answerForQuestion(
  q: NativePendingQuestion,
  draft: PendingPromptDraft,
): string[] {
  const text = (draft.textValues[q.id] ?? '').trim();
  const chosen = draft.selectedOptions[q.id] ?? [];
  if (q.options === null || q.options.length === 0) {
    return text.length > 0 ? [text] : [];
  }
  if (q.multiple === true) {
    const out = [...chosen];
    if (q.isOther && text.length > 0 && !out.includes(text)) out.push(text);
    return out;
  }
  if (draft.typingOther && text.length > 0) return [text];
  if (chosen.length > 0) return [chosen[0] ?? ''].filter((v) => v.length > 0);
  if (q.isOther && text.length > 0) return [text];
  return [];
}

function buildPendingAnswers(
  item: NativePendingItem,
  draft: PendingPromptDraft,
):
  | { readonly ok: true; readonly answers: Record<string, string[]> }
  | { readonly ok: false; readonly error: string } {
  const answers: Record<string, string[]> = {};
  for (const q of item.questions) {
    const vals = answerForQuestion(q, draft);
    if (vals.length === 0) {
      return { ok: false, error: `Answer required for "${q.header || q.question}"` };
    }
    answers[q.id] = vals;
  }
  return { ok: true, answers };
}

export type PendingKeyResult =
  | { readonly kind: 'update'; readonly draft: PendingPromptDraft }
  | { readonly kind: 'submit-approval'; readonly decision: NativeApprovalDecision }
  | { readonly kind: 'submit-input'; readonly answers: Record<string, string[]> };

function advanceOrSubmitQuestion(
  item: NativePendingItem,
  q: NativePendingQuestion,
  draft: PendingPromptDraft,
): PendingKeyResult {
  const vals = answerForQuestion(q, draft);
  if (vals.length === 0) {
    return {
      kind: 'update',
      draft: { ...draft, error: 'Please provide at least one answer before continuing.' },
    };
  }
  if (draft.questionIndex + 1 < item.questions.length) {
    return {
      kind: 'update',
      draft: {
        ...draft,
        questionIndex: draft.questionIndex + 1,
        optionIndex: 0,
        typingOther: false,
        error: null,
      },
    };
  }
  const built = buildPendingAnswers(item, draft);
  if (!built.ok) {
    return { kind: 'update', draft: { ...draft, error: built.error } };
  }
  return { kind: 'submit-input', answers: built.answers };
}

export function applyPendingKey(
  item: NativePendingItem,
  draft: PendingPromptDraft,
  input: string,
  key: Key,
): PendingKeyResult | null {
  if (item.kind === 'approval') {
    const decisions = item.decisions;
    if (decisions.length === 0) return null;
    const lower = input.toLowerCase();
    for (const dec of decisions) {
      if (DECISION_META[dec].key === lower && !key.ctrl && !key.meta) {
        return { kind: 'submit-approval', decision: dec };
      }
    }
    if (key.leftArrow || key.upArrow) {
      const next = (draft.decisionIndex - 1 + decisions.length) % decisions.length;
      return { kind: 'update', draft: { ...draft, decisionIndex: next, error: null } };
    }
    if (key.rightArrow || key.downArrow || key.tab) {
      const next = (draft.decisionIndex + 1) % decisions.length;
      return { kind: 'update', draft: { ...draft, decisionIndex: next, error: null } };
    }
    if (key.return) {
      const chosen = decisions[draft.decisionIndex] ?? decisions[0];
      if (chosen !== undefined) return { kind: 'submit-approval', decision: chosen };
    }
    return null;
  }

  // kind === 'input'
  const q = activeQuestion(item, draft);
  if (q === null) return null;
  const freeText = q.options === null || q.options.length === 0 || draft.typingOther;

  if (freeText) {
    const cur = draft.textValues[q.id] ?? '';
    if (key.escape && draft.typingOther) {
      return { kind: 'update', draft: { ...draft, typingOther: false, error: null } };
    }
    if (key.backspace || key.delete) {
      const chars = [...cur];
      chars.pop();
      return {
        kind: 'update',
        draft: {
          ...draft,
          textValues: { ...draft.textValues, [q.id]: chars.join('') },
          error: null,
        },
      };
    }
    if (key.return) {
      const nextDraft =
        q.multiple === true && cur.trim().length > 0
          ? { ...draft, typingOther: false, error: null }
          : draft;
      return advanceOrSubmitQuestion(item, q, nextDraft);
    }
    if (!key.ctrl && !key.meta && input.length > 0) {
      return {
        kind: 'update',
        draft: pasteIntoPendingDraft(item, draft, input),
      };
    }
    return null;
  }

  const opts = q.options ?? [];
  const totalChoices = opts.length + (q.isOther ? 1 : 0);
  if (totalChoices === 0) return null;

  if (key.upArrow) {
    return {
      kind: 'update',
      draft: {
        ...draft,
        optionIndex: (draft.optionIndex - 1 + totalChoices) % totalChoices,
        error: null,
      },
    };
  }
  if (key.downArrow) {
    return {
      kind: 'update',
      draft: {
        ...draft,
        optionIndex: (draft.optionIndex + 1) % totalChoices,
        error: null,
      },
    };
  }
  const onOther = q.isOther && draft.optionIndex === opts.length;
  if (q.multiple === true && input === ' ') {
    if (onOther) {
      return { kind: 'update', draft: { ...draft, typingOther: true, error: null } };
    }
    const label = opts[draft.optionIndex]?.label;
    if (label === undefined) return null;
    const prev = draft.selectedOptions[q.id] ?? [];
    const next = prev.includes(label)
      ? prev.filter((v) => v !== label)
      : [...prev, label];
    return {
      kind: 'update',
      draft: {
        ...draft,
        selectedOptions: { ...draft.selectedOptions, [q.id]: next },
        error: null,
      },
    };
  }
  if (key.return) {
    if (onOther) {
      return { kind: 'update', draft: { ...draft, typingOther: true, error: null } };
    }
    if (q.multiple === true) {
      return advanceOrSubmitQuestion(item, q, draft);
    }
    const label = opts[draft.optionIndex]?.label;
    if (label === undefined) return null;
    const updated: PendingPromptDraft = {
      ...draft,
      selectedOptions: { ...draft.selectedOptions, [q.id]: [label] },
      error: null,
    };
    return advanceOrSubmitQuestion(item, q, updated);
  }
  return null;
}

export function pendingPromptRowCount(
  item: NativePendingItem | undefined,
  draft: PendingPromptDraft | null,
  maxChoices = MAX_VISIBLE_CHOICES,
): number {
  if (item === undefined || draft === null) return 0;
  let inner = 2; // title + hint/actions
  if (item.kind === 'approval') {
    if (item.reason !== null) inner += 1;
    if (item.scope !== null) {
      inner += 1;
      if (item.scope.requested.patterns.length > 0 || item.scope.requested.omitted > 0)
        inner += 1;
      if (item.scope.session.patterns.length > 0 || item.scope.session.omitted > 0)
        inner += 1;
    }
  } else {
    const q = activeQuestion(item, draft);
    if (q === null) return 0;
    inner += 1; // question text
    const freeText = q.options === null || q.options.length === 0 || draft.typingOther;
    if (freeText) inner += 1;
    else
      inner += Math.min(
        Math.max(1, maxChoices),
        (q.options?.length ?? 0) + (q.isOther ? 1 : 0),
      );
  }
  if (draft.error !== null) inner += 1;
  return inner + 2; // round border top + bottom
}
