import { describe, expect, test } from 'bun:test';
import { formatChatInjection } from '../src/chat/format.ts';
import { utf8ByteLength } from '../src/control/schema/nativeStreamWire.ts';
import {
  applyComposerInput,
  createComposerState,
  historyPrev,
  insertComposerText,
  moveComposerDown,
  moveComposerLeft,
  moveComposerUp,
  parseSlashInput,
  submitComposerDraft,
} from '../src/tui/native/composer.ts';
import {
  applyNativeSnapshot,
  applyTranscriptResult,
  createInitialNativeClientState,
} from '../src/tui/native/state.ts';
import {
  buildTimelineEntries,
  extractMessageId,
  parseFramedUserMessage,
  windowTimelineLines,
} from '../src/tui/native/timeline.ts';
import {
  emptyKey,
  MSG_UUID_1,
  MSG_UUID_2,
  MSG_UUID_3,
  makeRecord,
  makeSnapshot,
  makeTranscript,
  makeTranscriptMsg,
  NOW,
  REMOTE_TARGET,
  TARGET,
} from './helpers/nativeClientStateFixture.ts';

describe('timeline framing & visual windowing (src/tui/native/timeline.ts)', () => {
  test('parses all 3 real formatChatInjection headers + optional Stop hook feedback prefix', () => {
    const baseChat = {
      v: 2 as const,
      ts: NOW,
      task: null,
      defer: true,
      onBehalfOf: null,
      notBefore: null,
    };
    const appYou = formatChatInjection({
      ...baseChat,
      id: MSG_UUID_1,
      from: { kind: 'cli', source: 'stitchmux', machine: 'host-a' },
      to: TARGET,
      body: 'Deploy please',
      task: 'task-1',
      origin: {
        ingress: 'cli',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'stitchmux-terminal',
          channelId: 'attach',
          actor: 'human',
          revision: 'r1',
          digest: 'd1',
        },
      },
    });
    const parsedYou = parseFramedUserMessage(appYou);
    expect(parsedYou.badge.kind).toBe('you');
    expect(parsedYou.badge.task).toBe('task-1');
    expect(parsedYou.messageId).toBe(MSG_UUID_1);
    expect(parsedYou.body).toBe('Deploy please');

    const appOtherHuman = formatChatInjection({
      ...baseChat,
      id: MSG_UUID_2,
      from: { kind: 'cli', source: 'stitchmux', machine: 'host-a' },
      to: TARGET,
      body: 'From web client',
      origin: {
        ingress: 'cli',
        actor: 'human',
        assurance: 'application-attested',
        application: {
          applicationId: 'web-ui',
          channelId: 'web',
          actor: 'human',
          revision: 'r1',
          digest: 'd1',
        },
      },
    });
    const parsedHuman = parseFramedUserMessage(appOtherHuman);
    expect(parsedHuman.badge.kind).toBe('human');
    expect(parsedHuman.badge.label).toBe('human via web-ui');
    expect(parsedHuman.body).toBe('From web client');

    const unknownFramed = formatChatInjection({
      ...baseChat,
      id: MSG_UUID_2,
      from: TARGET,
      to: REMOTE_TARGET,
      body: 'Historical relay',
      onBehalfOf: 'operator',
      origin: { ingress: 'unknown', actor: 'unknown', assurance: 'unknown', application: null },
    });
    const parsedUnknown = parseFramedUserMessage(unknownFramed);
    expect(parsedUnknown.badge.kind).toBe('routed-input');
    expect(parsedUnknown.badge.detail).toBe('on behalf of operator');
    expect(parsedUnknown.messageId).toBe(MSG_UUID_2);
    expect(parsedUnknown.body).toBe('Historical relay');

    const peerFramed = formatChatInjection(
      {
        ...baseChat,
        id: MSG_UUID_3,
        from: TARGET,
        to: REMOTE_TARGET,
        body: 'Status check',
        onBehalfOf: 'lead',
        task: 't-9',
        origin: {
          ingress: 'cli',
          actor: 'agent',
          assurance: 'runtime-identity',
          application: null,
        },
      },
      { reply: { replyable: true } },
    );
    const parsedPeer = parseFramedUserMessage(`Stop hook feedback: ${peerFramed}`);
    expect(parsedPeer.hooked).toBe(true);
    expect(parsedPeer.badge.kind).toBe('session-letter');
    expect(parsedPeer.badge.label).toBe('letter from host-a:agent-a');
    expect(parsedPeer.badge.detail).toBe('on behalf of lead');
    expect(parsedPeer.badge.task).toBe('t-9');
    expect(parsedPeer.messageId).toBe(MSG_UUID_3);
    expect(parsedPeer.body).toBe('Status check');
    expect(extractMessageId(`Stop hook feedback: ${peerFramed}`)).toBe(MSG_UUID_3);

    expect(parseFramedUserMessage('Stop hook feedback: plain reminder').badge.kind).toBe('harness');
    expect(parseFramedUserMessage('<task-notification>done</task-notification>').badge.kind).toBe(
      'harness',
    );
    expect(
      parseFramedUserMessage('Spoofed?', {
        verdict: 'unverifiable',
        reason: 'missing proof',
      }).badge.kind,
    ).toBe('unverifiable');
  });

  test('windowTimelineLines strictly bounds a 70-line streaming message to availableRows', () => {
    const longBody = Array.from({ length: 70 }, (_, i) => `Line ${i + 1}: streaming output`).join(
      '\n',
    );
    const entries = [
      {
        kind: 'assistant' as const,
        id: 'live:long',
        text: longBody,
        streaming: true,
        truncatedPrefix: false,
        at: NOW,
      },
    ];
    const bottom = windowTimelineLines(entries, 80, 15, 0, 'compact');
    expect(bottom.lines.length).toBeLessThanOrEqual(15);
    expect(bottom.totalLines).toBe(70);
    expect(bottom.canScrollUp).toBe(true);
    expect(bottom.canScrollDown).toBe(false);
    expect(bottom.lines[bottom.lines.length - 1]?.text).toContain('Line 70');

    const scrolled = windowTimelineLines(entries, 80, 15, 999, 'compact');
    expect(scrolled.lines.length).toBeLessThanOrEqual(15);
    expect(scrolled.clampedOffset).toBe(55);
    expect(scrolled.canScrollUp).toBe(false);
    expect(scrolled.canScrollDown).toBe(true);
    expect(scrolled.lines[0]?.text).toContain('Line 1:');
  });

  test('caches historical TimelineEntry and VisualLine references identically across live streaming deltas', () => {
    const histMsg1 = makeTranscriptMsg({
      id: 'h1',
      role: 'user',
      kind: 'message',
      text: 'Question',
    });
    const histMsg2 = makeTranscriptMsg({
      id: 'h2',
      role: 'assistant',
      kind: 'message',
      text: 'Historical **markdown** reply',
    });
    let state = applyTranscriptResult(
      createInitialNativeClientState({ target: TARGET, isRemote: false }),
      makeTranscript([histMsg1, histMsg2], 2),
    );
    state = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 1,
        state: 'working',
        turn: { id: 'turn-live', status: 'inProgress', startedAt: NOW },
        records: [
          makeRecord({
            sequence: 1,
            turnId: 'turn-live',
            itemId: 'live-1',
            text: 'Streaming chunk 1',
            complete: false,
          }),
        ],
      }),
    );
    const entries1 = buildTimelineEntries(state);
    const win1 = windowTimelineLines(entries1, 80, 20, 0, 'compact');

    // Apply streaming delta to live item while historical transcriptMessages array is unchanged
    const state2 = applyNativeSnapshot(
      state,
      makeSnapshot({
        sequence: 2,
        state: 'working',
        turn: { id: 'turn-live', status: 'inProgress', startedAt: NOW },
        records: [
          makeRecord({
            sequence: 2,
            turnId: 'turn-live',
            itemId: 'live-1',
            text: ' + chunk 2',
            offsetBytes: utf8ByteLength('Streaming chunk 1'),
            complete: false,
          }),
        ],
      }),
    );
    const entries2 = buildTimelineEntries(state2);
    const win2 = windowTimelineLines(entries2, 80, 20, 0, 'compact');

    // Historical TimelineEntry objects AND rendered VisualLine objects MUST be referentially identical (===)
    expect(entries1[0]).toBe(entries2[0]);
    expect(entries1[1]).toBe(entries2[1]);
    const histLines1 = win1.lines.filter((l) => l.key.startsWith('tr:'));
    const histLines2 = win2.lines.filter((l) => l.key.startsWith('tr:'));
    expect(histLines1.length).toBeGreaterThan(0);
    expect(histLines1.length).toBe(histLines2.length);
    for (let i = 0; i < histLines1.length; i++) {
      expect(histLines1[i]).toBe(histLines2[i]);
    }
  });
});

describe('composer (src/tui/native/composer.ts)', () => {
  test('distinguishes Ink 8 Backspace (key.backspace) from Forward Delete (key.delete, input:"")', () => {
    let comp = insertComposerText(createComposerState(), 'abcd');
    comp = moveComposerLeft(moveComposerLeft(comp)); // cursor = 2 (between 'b' and 'c')
    expect(comp.cursor).toBe(2);

    // Ink 8 Forward Delete (\x1b[3~ -> key.delete: true, key.backspace: false, input: '')
    const afterDel = applyComposerInput(comp, '', emptyKey({ delete: true })).next;
    expect(afterDel.text).toBe('abd');
    expect(afterDel.cursor).toBe(2);

    // Ink 8 Backspace (\x7f -> key.backspace: true, key.delete: false, input: '')
    const afterBs = applyComposerInput(comp, '', emptyKey({ backspace: true })).next;
    expect(afterBs.text).toBe('acd');
    expect(afterBs.cursor).toBe(1);
  });

  test('normalizes CRLF/CR on both paste and multi-char input, supports all newline keybindings', () => {
    let comp = createComposerState();
    comp = insertComposerText(comp, 'line1\r\nline2\rline3');
    expect(comp.text).toBe('line1\nline2\nline3');

    comp = applyComposerInput(createComposerState(), 'a\r\nb\rc', emptyKey()).next;
    expect(comp.text).toBe('a\nb\nc');

    for (const [inp, k] of [
      ['', emptyKey({ return: true, shift: true })],
      ['', emptyKey({ return: true, meta: true })],
      ['\n', emptyKey()],
      ['j', emptyKey({ ctrl: true })],
    ] as const) {
      const res = applyComposerInput(insertComposerText(createComposerState(), 'hi'), inp, k);
      expect(res.submitted).toBeNull();
      expect(res.next.text).toBe('hi\n');
    }

    const sub = applyComposerInput(
      insertComposerText(createComposerState(), 'hello'),
      '',
      emptyKey({ return: true }),
    );
    expect(sub.submitted).toBe('hello');
    expect(sub.next.text).toBe('');
    expect(sub.next.history).toEqual(['hello']);

    let nav = submitComposerDraft(insertComposerText(createComposerState(), 'prev-cmd')).next;
    nav = insertComposerText(nav, 'draft');
    nav = historyPrev(nav);
    expect(nav.text).toBe('prev-cmd');
    nav = moveComposerDown(nav);
    expect(nav.text).toBe('draft');

    let multi = insertComposerText(createComposerState(), 'row1\nrow2');
    multi = moveComposerUp(multi);
    expect(multi.cursor).toBe(4);
    expect(parseSlashInput('/model gpt-5')).toEqual({ name: 'model', args: 'gpt-5' });
    expect(parseSlashInput('/model\nsecond line')).toBeNull();
    expect(parseSlashInput('not a command')).toBeNull();
  });
});
