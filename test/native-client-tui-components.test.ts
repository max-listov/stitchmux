import { describe, expect, test } from 'bun:test';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import { NO_LETTERS } from '../src/chat/letters.ts';
import type { FleetItem } from '../src/tui/fleet.ts';
import { Panels } from '../src/tui/native/components/Panels.tsx';
import {
  applyPendingKey,
  createPendingPromptDraft,
  isPendingAcceptingText,
  PendingPrompt,
  pasteIntoPendingDraft,
  pendingPromptRowCount,
} from '../src/tui/native/components/PendingPrompt.tsx';
import { SleepBanner } from '../src/tui/native/components/SleepBanner.tsx';
import { StatusBar } from '../src/tui/native/components/StatusBar.tsx';
import { createInitialNativeClientState } from '../src/tui/native/state.ts';
import type { NativeClientState, NativePendingItem } from '../src/tui/native/types.ts';
import { FullscreenView } from '../src/tui/views/FullscreenView.tsx';
import { emptyKey, NOW, SUB_1, TARGET } from './helpers/nativeClientTuiFixture.ts';
import { makeSession } from './helpers.ts';

describe('TUI components (StatusBar, Panels, SleepBanner, PendingPrompt)', () => {
  test('StatusBar renders runtime, model+effort, mode, context %, state, chat on/off, and remote badge', () => {
    const state: NativeClientState = {
      ...createInitialNativeClientState({ target: TARGET, isRemote: true }),
      connectionStatus: 'live',
      sessionState: 'idle',
      chatEnabled: true,
      permissionMode: 'plan',
      selection: {
        revision: 1,
        options: {
          runtime: 'claude',
          model: { provider: 'anthropic', model: 'claude-opus-4' },
          effort: 'high',
        },
      },
      contextUsage: {
        usedTokens: 42_000,
        limitTokens: 100_000,
        rawLimitTokens: 200_000,
        percent: 42,
        window: 'compaction-window',
        observedAt: NOW,
      },
    };
    const screen = render(
      createElement(StatusBar, { state, width: 100, spin: '⠋', isBusy: false }),
    );
    const frame = screen.lastFrame() ?? '';
    expect(frame).toContain('agent-a');
    expect(frame).toContain('claude');
    expect(frame).toContain('remote:host-a');
    expect(frame).toContain('idle');
    expect(frame).toContain('anthropic/claude-opus-4 (high)');
    expect(frame).toContain('mode:plan');
    expect(frame).toContain('42%');
    expect(frame).toContain('chat on');
    screen.unmount();
  });

  test('Panels renders plan steps and subagents, and SleepBanner renders sleeping/archived/blocked', () => {
    const plan = {
      steps: [
        { title: 'Inspect schema', status: 'completed' as const },
        { title: 'Build client', status: 'in_progress' as const },
      ],
    };
    const subagents = [
      {
        conversationId: SUB_1,
        parentSessionId: TARGET.threadId,
        role: 'Researcher',
        typeName: 'research',
        agentName: null,
        state: 'working' as const,
        stepCount: 3,
        nestingDepth: 1,
        directInput: false as const,
        activeStep: { kind: 'tool' as const, toolName: 'rg', summary: 'Scanning files' },
      },
    ];
    const pScreen = render(
      createElement(Panels, { plan, subagents, showPlan: true, width: 80, spin: '⠙' }),
    );
    const pFrame = pScreen.lastFrame() ?? '';
    expect(pFrame).toContain('Plan 1/2');
    expect(pFrame).toContain('Inspect schema');
    expect(pFrame).toContain('Build client');
    expect(pFrame).toContain('Subagents (1)');
    expect(pFrame).toContain('Researcher [working]');
    expect(pFrame).toContain('Scanning files');
    pScreen.unmount();

    const sScreen = render(
      createElement(SleepBanner, { status: 'sleeping', failure: null, width: 80, spin: '⠋' }),
    );
    expect(sScreen.lastFrame()).toContain('Session is sleeping');
    sScreen.unmount();

    const aScreen = render(
      createElement(SleepBanner, {
        status: 'archived',
        failure: { code: 'ARCHIVED', message: 'archived', retryable: false },
        width: 80,
        spin: '⠋',
      }),
    );
    expect(aScreen.lastFrame()).toContain('Session is archived');
    aScreen.unmount();
  });

  test('PendingPrompt approval renders scope patterns + omitted counts and honors only listed decisions', () => {
    const approval: NativePendingItem = {
      requestId: 'req-app',
      kind: 'approval',
      approvalKind: 'file',
      turnId: 'turn-1',
      itemId: 'item-1',
      reason: 'Write config file',
      decisions: ['accept', 'decline'],
      scope: {
        operation: 'file.write',
        kind: 'filesystem-patterns',
        requested: { patterns: ['/Users/u/work/a.ts'], omitted: 2, complete: false },
        session: { patterns: ['/Users/u/work/**'], omitted: 1, complete: false },
      },
      questions: [],
      requestedAt: NOW,
    };
    const draft = createPendingPromptDraft(approval);
    const screen = render(
      createElement(PendingPrompt, {
        item: approval,
        draft,
        queueTotal: 2,
        omittedPending: 1,
        width: 90,
      }),
    );
    const frame = screen.lastFrame() ?? '';
    expect(frame).toContain('[1/3, +1 loading]');
    expect(frame).toContain('Scope: file.write (filesystem-patterns)');
    expect(frame).toContain('/Users/u/work/a.ts, +2 omitted');
    expect(frame).toContain('/Users/u/work/**, +1 omitted');
    expect(frame).toContain('[a] Accept');
    expect(frame).toContain('[d] Decline');
    expect(frame).not.toContain('[s] Always');
    screen.unmount();

    // Decisions not in item.decisions MUST be ignored
    expect(applyPendingKey(approval, draft, 's', emptyKey())).toBeNull();
    expect(applyPendingKey(approval, draft, 'c', emptyKey())).toBeNull();
    expect(applyPendingKey(approval, draft, 'a', emptyKey())).toEqual({
      kind: 'submit-approval',
      decision: 'accept',
    });
  });

  test('PendingPrompt input masks isSecret:true (plaintext NEVER in frame), enforces .min(1), supports options:null, multiple, isOther', () => {
    const secretItem: NativePendingItem = {
      requestId: 'req-sec',
      kind: 'input',
      approvalKind: null,
      turnId: 'turn-1',
      itemId: 'item-2',
      reason: null,
      scope: null,
      decisions: [],
      questions: [
        {
          id: 'api_key',
          header: 'API Token',
          question: 'Enter deploy token',
          isOther: false,
          isSecret: true,
          options: null,
        },
        {
          id: 'targets',
          header: 'Targets',
          question: 'Choose environments',
          isOther: true,
          isSecret: false,
          multiple: true,
          options: [
            { label: 'dev', description: 'Development' },
            { label: 'staging', description: 'Staging' },
          ],
        },
      ],
      requestedAt: NOW,
    };

    let draft = createPendingPromptDraft(secretItem);
    expect(isPendingAcceptingText(secretItem, draft)).toBe(true);

    // Empty Enter violates .min(1) -> sets error without submitting
    const emptySubmit = applyPendingKey(secretItem, draft, '', emptyKey({ return: true }));
    expect(emptySubmit?.kind).toBe('update');
    if (emptySubmit?.kind === 'update') expect(emptySubmit.draft.error).toBeTruthy();

    // Type secret plaintext
    const secretVal = 'super-secret-token-99';
    draft = pasteIntoPendingDraft(secretItem, draft, secretVal);
    const secScreen = render(
      createElement(PendingPrompt, {
        item: secretItem,
        draft,
        queueTotal: 1,
        omittedPending: 0,
        width: 80,
      }),
    );
    const secFrame = secScreen.lastFrame() ?? '';
    expect(secFrame).not.toContain(secretVal);
    expect(secFrame).toContain('•'.repeat(secretVal.length));
    secScreen.unmount();

    // Advance to Q2 (multiple + isOther)
    const step2 = applyPendingKey(secretItem, draft, '', emptyKey({ return: true }));
    expect(step2?.kind).toBe('update');
    if (step2?.kind !== 'update') throw new Error('expected advance to Q2');
    draft = step2.draft;
    expect(draft.questionIndex).toBe(1);
    expect(isPendingAcceptingText(secretItem, draft)).toBe(false);

    // Space toggles 'dev', Down x2 highlights 'Other…', Enter opens text box, paste custom value, Enter submits all
    const toggleDev = applyPendingKey(secretItem, draft, ' ', emptyKey());
    if (toggleDev?.kind !== 'update') throw new Error('expected toggle');
    draft = toggleDev.draft;
    const d1 = applyPendingKey(secretItem, draft, '', emptyKey({ downArrow: true }));
    if (d1?.kind !== 'update') throw new Error('expected down1');
    const d2 = applyPendingKey(secretItem, d1.draft, '', emptyKey({ downArrow: true }));
    if (d2?.kind !== 'update') throw new Error('expected down2');
    const openOther = applyPendingKey(secretItem, d2.draft, '', emptyKey({ return: true }));
    if (openOther?.kind !== 'update') throw new Error('expected typingOther');
    draft = openOther.draft;
    expect(isPendingAcceptingText(secretItem, draft)).toBe(true);
    draft = pasteIntoPendingDraft(secretItem, draft, 'canary');

    const submitted = applyPendingKey(secretItem, draft, '', emptyKey({ return: true }));
    expect(submitted).toEqual({
      kind: 'submit-input',
      answers: {
        api_key: [secretVal],
        targets: ['dev', 'canary'],
      },
    });
  });

  test('PendingPrompt scrolls through >5 options cleanly and keeps all 4 approval decisions on one clipped line at <68 cols', () => {
    const manyOptionsItem: NativePendingItem = {
      requestId: 'req-many',
      kind: 'input',
      approvalKind: null,
      turnId: 'turn-1',
      itemId: 'item-many',
      reason: null,
      scope: null,
      decisions: [],
      questions: [
        {
          id: 'pick',
          header: 'Choice',
          question: 'Pick one of twelve options',
          isOther: true,
          isSecret: false,
          options: Array.from({ length: 12 }, (_, i) => ({
            label: `option-${i + 1}`,
            description: `Description ${i + 1}`,
          })),
        },
      ],
      requestedAt: NOW,
    };

    let draft = createPendingPromptDraft(manyOptionsItem);
    // Move down 8 times -> optionIndex = 8 ('option-9') MUST be visible inside the scroll window
    for (let i = 0; i < 8; i++) {
      const step = applyPendingKey(manyOptionsItem, draft, '', emptyKey({ downArrow: true }));
      if (step?.kind !== 'update') throw new Error('expected down step');
      draft = step.draft;
    }
    expect(draft.optionIndex).toBe(8);
    const s9 = render(
      createElement(PendingPrompt, {
        item: manyOptionsItem,
        draft,
        queueTotal: 1,
        omittedPending: 0,
        width: 80,
      }),
    );
    const f9 = s9.lastFrame() ?? '';
    expect(f9).toContain('option-9');
    expect(f9).toContain('(9/13)');
    expect(f9.split('\n').length).toBe(pendingPromptRowCount(manyOptionsItem, draft));
    s9.unmount();

    // Move down 4 more times -> optionIndex = 12 ('Other…') MUST be visible
    for (let i = 0; i < 4; i++) {
      const step = applyPendingKey(manyOptionsItem, draft, '', emptyKey({ downArrow: true }));
      if (step?.kind !== 'update') throw new Error('expected down step');
      draft = step.draft;
    }
    expect(draft.optionIndex).toBe(12);
    const sOther = render(
      createElement(PendingPrompt, {
        item: manyOptionsItem,
        draft,
        queueTotal: 1,
        omittedPending: 0,
        width: 80,
      }),
    );
    const fOther = sOther.lastFrame() ?? '';
    expect(fOther).toContain('Other…');
    expect(fOther.split('\n').length).toBe(pendingPromptRowCount(manyOptionsItem, draft));
    sOther.unmount();

    // Narrow <68-col terminal with all 4 approval decisions: must stay on ONE line matching pendingPromptRowCount
    const narrowApproval: NativePendingItem = {
      requestId: 'req-narrow',
      kind: 'approval',
      approvalKind: 'command',
      turnId: 'turn-1',
      itemId: 'item-n',
      reason: 'Run migration',
      decisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
      scope: null,
      questions: [],
      requestedAt: NOW,
    };
    const appDraft = createPendingPromptDraft(narrowApproval);
    const sNarrow = render(
      createElement(PendingPrompt, {
        item: narrowApproval,
        draft: appDraft,
        queueTotal: 1,
        omittedPending: 0,
        width: 50,
      }),
    );
    const fNarrow = sNarrow.lastFrame() ?? '';
    const lines = fNarrow.split('\n');
    expect(lines.length).toBe(pendingPromptRowCount(narrowApproval, appDraft));
    const decisionLine = lines.find((l) => l.includes('[a]') && l.includes('[d]'));
    expect(decisionLine).toBeDefined();
    expect(decisionLine).toContain('[s]');
    expect(decisionLine).toContain('[c]');
    sNarrow.unmount();
  });

  test('FullscreenView handles empty fleet cleanly and omits "i message" footer hint for headless native sessions', () => {
    const baseProps = {
      externalStart: 0,
      cursor: 0,
      winStart: 0,
      visibleCards: 5,
      spin: '⠋',
      rcPrefix: 'host-a',
      messages: [],
      transcriptOffset: 0,
      focus: 'list' as const,
      listWidth: 32,
      handleActive: false,
      hoverPane: null,
      hoverCard: null,
      composing: false,
      composeDraft: '',
      sending: false,
      canCompose: false,
      load: { loaded: true, externalOn: false, externalScanning: false },
    };

    // 1. Empty fleet (!sel): never shows "headless native session" or "i message"
    const emptyScreen = render(createElement(FullscreenView, { ...baseProps, items: [] }));
    const emptyFrame = emptyScreen.lastFrame() ?? '';
    expect(emptyFrame).toContain('no session selected');
    expect(emptyFrame).not.toContain('headless native session');
    expect(emptyFrame).not.toContain('i message');
    emptyScreen.unmount();

    const makeItem = (name: string): FleetItem => ({
      key: `managed:${name}`,
      external: false,
      ext: null,
      status: {
        key: 'idle',
        icon: '●',
        color: 'green',
        label: 'idle',
        active: false,
      },
      activityText: 'now',
      row: {
        session: makeSession({
          name,
          agent: 'antigravity',
          runtime: 'native',
          dir: '/Users/u/work',
        }),
        running: true,
        sleeping: false,
        state: 'idle',
        lifecycleError: null,
        model: null,
        modelId: null,
        account: null,
        planLimits: null,
        costUsd: null,
        contextLabel: '',
        context: {
          text: null,
          usedTokens: null,
          limitTokens: null,
          percent: null,
          rawLimitTokens: null,
          window: null,
        },
        uptimeText: '',
        uptimeSeconds: null,
        createdAt: NOW,
        tmux: null,
        lastMessage: null,
        letters: NO_LETTERS,
        lastActivityMs: null,
        stale: [],
        staleUnknown: null,
        turnStartedAt: null,
        atPrompt: null,
        waitingFor: null,
      },
    });

    // 2. Headless native session (canCompose: false): shows headless hint, omits "i message" in footer
    const headlessScreen = render(
      createElement(FullscreenView, {
        ...baseProps,
        items: [makeItem('agy-headless')],
        externalStart: 1,
        canCompose: false,
      }),
    );
    const headlessFrame = headlessScreen.lastFrame() ?? '';
    expect(headlessFrame).toContain('headless native session');
    expect(headlessFrame).not.toContain('i message');
    headlessScreen.unmount();

    // 3. Positive control (canCompose: true): shows "i message" in footer
    const tmuxScreen = render(
      createElement(FullscreenView, {
        ...baseProps,
        items: [makeItem('claude-tui')],
        externalStart: 1,
        canCompose: true,
      }),
    );
    expect(tmuxScreen.lastFrame() ?? '').toContain('i message');
    tmuxScreen.unmount();
  });
});
