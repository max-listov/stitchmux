import { describe, expect, test } from 'bun:test';
import {
  inspectChatPane,
  inspectNativeCodexInput,
  scanPane,
} from '../src/agent/codex/pane.ts';
import frames from './fixtures/codex-pane/v0.147.0.json';
import currentFrames from './fixtures/codex-pane/v0.159.1.json';
import frames0174 from './fixtures/codex-pane/v0.174.0.json';

test('the current styled Codex footer admits only an empty composer', () => {
  const idle = currentFrames.idle;
  for (const inspect of [inspectChatPane, inspectNativeCodexInput]) {
    expect(inspect(idle).state).toBe('deliverable');
    expect(inspect(idle.replace('GPT-6.1-Sol', 'gpt-6.1-sol')).state).toBe('deliverable');
    expect(
      inspect(
        idle.replace('Ask Codex to do anything', 'suggestion').replace('›', '› typed'),
      ).state,
    ).toBe('input-busy');
    expect(inspect(idle.replace('GPT-6.1-Sol xhigh fast', 'unknown model')).state).toBe(
      'unknown',
    );
    expect(
      inspect(
        idle
          .split('\n')
          .filter((line) => !line.includes('GPT-'))
          .join('\n'),
      ).state,
    ).toBe('unknown');
    expect(inspect(`${frames.menu}\n${idle}`).state).toBe('deliverable');
    expect(inspect(`${idle}\n${frames.menu}`).state).toBe('menu');
  }
});

describe('Codex pane state machine from real 0.147.0 frame shapes', () => {
  test('only the structural idle composer is deliverable', () => {
    expect(inspectChatPane(frames.idle).state).toBe('deliverable');
    expect(scanPane(frames.idle)).toMatchObject({
      ready: true,
      state: 'idle',
      atPrompt: null,
    });
  });

  test('a running turn is held even though the composer shows an empty suggestion', () => {
    expect(inspectChatPane(frames.working)).toMatchObject({ state: 'working' });
    expect(scanPane(frames.working).state).toBe('working');
  });

  test('queued follow-up input is distinct from both an empty working composer and idle input', () => {
    expect(inspectChatPane(frames.queued)).toMatchObject({ state: 'queued-input' });
    expect(scanPane(frames.queued).state).toBe('working');
  });

  test('real undimmed composer input is held byte-for-byte', () => {
    expect(inspectChatPane(frames.partial)).toMatchObject({ state: 'input-busy' });
    expect(inspectChatPane(frames.partialWithDimCompletion)).toMatchObject({
      state: 'input-busy',
    });
    expect(scanPane(frames.partial)).toMatchObject({ ready: true, state: 'idle' });
  });

  test('a multiline draft with an empty first line still occupies the native composer', () => {
    const pane = '› \n  unsent second line\n\n  gpt-5.6 · /tmp/demo';
    expect(inspectNativeCodexInput(pane).state).toBe('input-busy');
    expect(inspectChatPane(pane).state).toBe('input-busy');
  });

  test('an anchored selection prompt is a menu, not generic idle', () => {
    expect(inspectChatPane(frames.menu)).toMatchObject({ state: 'menu' });
    expect(inspectChatPane(frames.commandApproval)).toMatchObject({ state: 'menu' });
    expect(scanPane(frames.menu)).toMatchObject({
      ready: true,
      state: 'indeterminate',
      atPrompt: 'Hooks need review',
    });
  });

  test('blank and unfamiliar frames fail closed', () => {
    expect(inspectChatPane(frames.notDrawn).state).toBe('not-drawn');
    expect(inspectChatPane(frames.reconnectOverlay).state).toBe('unknown');
    expect(inspectChatPane(frames.unknown).state).toBe('unknown');
    expect(scanPane(frames.unknown)).toMatchObject({
      ready: false,
      state: 'indeterminate',
    });
  });

  test('prompt-like scrollback without bottom confirmation is not a live menu', () => {
    const adversarial = `${frames.idle}\nEarlier output said: 1. Approve request`;
    expect(inspectChatPane(adversarial).state).toBe('deliverable');
    expect(scanPane(adversarial).atPrompt).toBeNull();
  });

  test('a completed menu in scrollback loses to the newer idle composer', () => {
    const resumed = `${frames.menu}\n${frames.idle}`;
    expect(inspectChatPane(resumed).state).toBe('deliverable');
    expect(scanPane(resumed).atPrompt).toBeNull();
  });

  test('a completed Working animation in scrollback loses to its Worked for boundary', () => {
    const completed = `${frames.working}\n─ Worked for 7s ─\n${frames.idle}`;
    expect(inspectChatPane(completed).state).toBe('deliverable');
  });
});

describe('Codex CLI 0.174.0 framed composer with » marker and horizontal rules', () => {
  test('empty » composer between rules with echoed › prompt above is deliverable', () => {
    for (const inspect of [inspectChatPane, inspectNativeCodexInput]) {
      expect(inspect(frames0174.idle).state).toBe('deliverable');
      expect(inspect(frames0174.idleSingleChevron).state).toBe('deliverable');
    }
    expect(scanPane(frames0174.idle)).toMatchObject({
      ready: true,
      state: 'idle',
      atPrompt: null,
    });
  });

  test('consecutive model footer and draft hint below empty composer stays deliverable', () => {
    const emptyWithBothFooters = frames0174.draft.replace(
      'hello draft',
      '\u001b[2mAsk Codex to do anything\u001b[0m',
    );
    for (const inspect of [inspectChatPane, inspectNativeCodexInput]) {
      expect(inspect(emptyWithBothFooters).state).toBe('deliverable');
    }
  });

  test('typed draft and multiline draft inside framed » composer hold as input-busy', () => {
    for (const inspect of [inspectChatPane, inspectNativeCodexInput]) {
      expect(inspect(frames0174.draft).state).toBe('input-busy');
      const multiline = [
        '────────────────────────────────────────────────────────────────',
        '» ',
        '  unsent second line',
        '────────────────────────────────────────────────────────────────',
        '  GPT-6.2-Astra ultra · /work/project',
      ].join('\n');
      expect(inspect(multiline).state).toBe('input-busy');
      const typedRule = [
        '────────────────────────────────────────────────────────────────',
        '» ────',
        '────────────────────────────────────────────────────────────────',
        '  GPT-6.2-Astra ultra · /work/project',
      ].join('\n');
      expect(inspect(typedRule).state).toBe('input-busy');
      const colZeroRuleInDraft = [
        '────────────────────────────────────────────────────────────────',
        '» ',
        '────────────────────────────────────────────────────────────────',
        '────────────────────────────────────────────────────────────────',
        '  GPT-6.2-Astra ultra · /work/project',
      ].join('\n');
      // Only ONE bottom border rule is popped; a user-typed column-0 rule remains input-busy.
      expect(inspect(colZeroRuleInDraft).state).toBe('input-busy');

      // Bare `tab to queue message` without `% context left` and without a `GPT-...` footer line.
      const bareDraftFooter = [
        '────────────────────────────────────────────────────────────────',
        '» unsent line',
        '────────────────────────────────────────────────────────────────',
        '  tab to queue message',
      ].join('\n');
      expect(inspect(bareDraftFooter).state).toBe('input-busy');

      // Stray `»` below the bottom-most footer must not mask the real composer above the footer.
      const strayBelowFooter = [
        '────────────────────────────────────────────────────────────────',
        '» draft above footer',
        '────────────────────────────────────────────────────────────────',
        '  GPT-6.2-Astra ultra · /work/project',
        '» ',
      ].join('\n');
      expect(inspect(strayBelowFooter).state).toBe('input-busy');

      // ANSI SGR reset emitted before leading indentation on the prompt line.
      const ansiBeforeIndent = [
        '────────────────────────────────────────────────────────────────',
        '\u001b[39m  \u001b[1m»\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m',
        '────────────────────────────────────────────────────────────────',
        '  GPT-6.2-Astra ultra · /work/project',
      ].join('\n');
      expect(inspect(ansiBeforeIndent).state).toBe('deliverable');
    }
  });

  test('working, queued-input, and menu ordering work with » composer frames', () => {
    expect(inspectChatPane(frames0174.working).state).toBe('working');
    expect(inspectChatPane(frames0174.queued).state).toBe('queued-input');
    expect(inspectNativeCodexInput(frames0174.working).state).toBe('deliverable');
    expect(inspectNativeCodexInput(frames0174.queued).state).toBe('input-busy');
    expect(inspectChatPane(`${frames.menu}\n${frames0174.idle}`).state).toBe(
      'deliverable',
    );
    expect(inspectChatPane(`${frames0174.idle}\n${frames.menu}`).state).toBe('menu');
    const guillemetMenu = [
      'Approve command?',
      '» 1. Yes, allow once',
      '  2. No, decline',
      'Press enter to confirm or esc to go back',
    ].join('\n');
    expect(inspectChatPane(guillemetMenu).state).toBe('menu');
  });
});
