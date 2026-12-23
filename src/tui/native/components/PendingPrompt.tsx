import { Box } from 'ink';
import { memo } from 'react';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth, sanitize } from '../../format.ts';
import {
  activeQuestion,
  DECISION_META,
  MAX_VISIBLE_CHOICES,
  type PendingPromptDraft,
  visibleChoiceWindow,
} from '../pendingDraft.ts';
import type { NativeApprovalDecision, NativePendingItem } from '../types.ts';

interface PendingPromptProps {
  readonly item: NativePendingItem;
  readonly draft: PendingPromptDraft;
  readonly queueTotal: number;
  readonly omittedPending: number;
  readonly width: number;
  readonly maxChoices?: number | undefined;
}

function formatDecisionTokens(
  decisions: readonly NativeApprovalDecision[],
  selectedIndex: number,
  innerW: number,
): {
  readonly clipped: string | null;
  readonly tokens: readonly {
    dec: NativeApprovalDecision;
    text: string;
    selected: boolean;
  }[];
} {
  const tiers: Array<(dec: NativeApprovalDecision, selected: boolean) => string> = [
    (dec, sel) =>
      `${sel ? '▸ ' : '  '}[${DECISION_META[dec].key}] ${DECISION_META[dec].label} `,
    (dec, sel) =>
      `${sel ? '▸ ' : ' '}[${DECISION_META[dec].key}] ${DECISION_META[dec].short} `,
    (dec, sel) =>
      `${sel ? '▸' : ' '}[${DECISION_META[dec].key}]${DECISION_META[dec].tiny}`,
  ];
  let lastJoined = '';
  for (const fmt of tiers) {
    const tokens = decisions.map((dec, idx) => ({
      dec,
      text: fmt(dec, idx === selectedIndex),
      selected: idx === selectedIndex,
    }));
    const joined = tokens.map((t) => t.text).join('');
    lastJoined = joined;
    if (joined.length <= innerW) return { clipped: null, tokens };
  }
  return { clipped: clipWidth(lastJoined, innerW), tokens: [] };
}

function PendingPromptImpl({
  item,
  draft,
  queueTotal,
  omittedPending,
  width,
  maxChoices = MAX_VISIBLE_CHOICES,
}: PendingPromptProps) {
  const safeW = Math.max(24, width);
  const innerW = Math.max(16, safeW - 4);
  const effectiveTotal = queueTotal + omittedPending;
  const queueTag =
    effectiveTotal > 1
      ? ` [1/${effectiveTotal}${omittedPending > 0 ? `, +${omittedPending} loading` : ''}]`
      : '';

  if (item.kind === 'approval') {
    const scope = item.scope;
    const reqLine =
      scope !== null
        ? [
            ...scope.requested.patterns.slice(0, 3),
            ...(scope.requested.omitted > 0
              ? [`+${scope.requested.omitted} omitted`]
              : []),
          ].join(', ')
        : '';
    const sessLine =
      scope !== null
        ? [
            ...scope.session.patterns.slice(0, 3),
            ...(scope.session.omitted > 0 ? [`+${scope.session.omitted} omitted`] : []),
          ].join(', ')
        : '';
    const decisionRow = formatDecisionTokens(item.decisions, draft.decisionIndex, innerW);

    return (
      <Box
        flexDirection='column'
        width={safeW}
        borderStyle='round'
        borderColor='magenta'
        paddingX={1}
      >
        <Txt bold color='magenta'>
          {clipWidth(
            `Approval required (${item.approvalKind ?? 'action'})${queueTag}`,
            innerW,
          )}
        </Txt>
        {item.reason !== null && <Txt>{clipWidth(sanitize(item.reason), innerW)}</Txt>}
        {scope !== null && (
          <>
            <Txt dim>
              {clipWidth(`Scope: ${scope.operation} (${scope.kind})`, innerW)}
            </Txt>
            {reqLine.length > 0 && (
              <Txt dim>{clipWidth(`  requested: ${sanitize(reqLine)}`, innerW)}</Txt>
            )}
            {sessLine.length > 0 && (
              <Txt dim>{clipWidth(`  session: ${sanitize(sessLine)}`, innerW)}</Txt>
            )}
          </>
        )}
        <Box height={1} width={innerW} overflow='hidden'>
          {decisionRow.clipped !== null ? (
            <Txt bold>{decisionRow.clipped}</Txt>
          ) : (
            decisionRow.tokens.map(({ dec, text, selected }) => (
              <Txt
                key={dec}
                color={DECISION_META[dec].color}
                bold={selected}
                dim={!selected}
              >
                {text}
              </Txt>
            ))
          )}
        </Box>
        {draft.error !== null && <Txt color='red'>{clipWidth(draft.error, innerW)}</Txt>}
      </Box>
    );
  }

  const q = activeQuestion(item, draft);
  if (q === null) return null;
  const qTag =
    item.questions.length > 1
      ? ` [Q ${draft.questionIndex + 1}/${item.questions.length}]`
      : '';
  const freeText = q.options === null || q.options.length === 0 || draft.typingOther;
  const rawVal = draft.textValues[q.id] ?? '';
  const displayVal = q.isSecret ? '•'.repeat(rawVal.length) : sanitize(rawVal);
  const opts = q.options ?? [];
  const totalChoices = opts.length + (q.isOther ? 1 : 0);
  const choiceCap = Math.max(1, maxChoices);
  const win = visibleChoiceWindow(totalChoices, draft.optionIndex, choiceCap);
  const chosenSet = new Set(draft.selectedOptions[q.id] ?? []);
  const choiceScrollTag =
    !freeText && totalChoices > choiceCap
      ? ` (${draft.optionIndex + 1}/${totalChoices})`
      : '';

  return (
    <Box
      flexDirection='column'
      width={safeW}
      borderStyle='round'
      borderColor='magenta'
      paddingX={1}
    >
      <Txt bold color='magenta'>
        {clipWidth(
          `Input required${qTag}${queueTag}${q.header ? ` · ${sanitize(q.header)}` : ''}`,
          innerW,
        )}
      </Txt>
      <Txt>{clipWidth(sanitize(q.question), innerW)}</Txt>
      {freeText ? (
        <Box height={1}>
          <Txt color='cyan'>{q.isSecret ? 'secret> ' : '> '}</Txt>
          <Txt>{clipWidth(`${displayVal}▏`, Math.max(8, innerW - 8))}</Txt>
        </Box>
      ) : (
        <Box flexDirection='column'>
          {Array.from({ length: win.end - win.start }, (_, offset) => {
            const idx = win.start + offset;
            const cursor = idx === draft.optionIndex;
            if (idx === opts.length) {
              return (
                <Txt key='__other__' color={cursor ? 'cyan' : undefined} bold={cursor}>
                  {clipWidth(`${cursor ? '▸ ' : '  '}Other…`, innerW)}
                </Txt>
              );
            }
            const opt = opts[idx];
            if (opt === undefined) return null;
            const checked = chosenSet.has(opt.label);
            const prefix = q.multiple
              ? checked
                ? '[x] '
                : '[ ] '
              : cursor
                ? '▸ '
                : '  ';
            const line = `${prefix}${opt.label}${opt.description ? ` — ${opt.description}` : ''}`;
            return (
              <Txt
                key={`${idx}:${opt.label}`}
                color={cursor ? 'cyan' : undefined}
                bold={cursor}
              >
                {clipWidth(sanitize(line), innerW)}
              </Txt>
            );
          })}
        </Box>
      )}
      <Txt dim>
        {clipWidth(
          freeText
            ? `Enter submit${draft.typingOther ? ' · Esc back' : ''}${q.isSecret ? ' · masked' : ''}`
            : q.multiple
              ? `↑/↓ move${choiceScrollTag} · Space toggle · Enter confirm`
              : `↑/↓ move${choiceScrollTag} · Enter select`,
          innerW,
        )}
      </Txt>
      {draft.error !== null && <Txt color='red'>{clipWidth(draft.error, innerW)}</Txt>}
    </Box>
  );
}

export const PendingPrompt = memo(PendingPromptImpl);
