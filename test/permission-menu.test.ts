import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { menuFingerprint, settleMenu } from '../src/agent/claude/menuStep.ts';
import { scanPane } from '../src/agent/claude/pane.ts';
import {
  detectPrompt,
  policyAnswers,
  terminalMenu,
} from '../src/agent/claude/prompts.ts';
import { initialMenuSettle } from '../src/agent/menuSettle.ts';
import { TerminalMenuSchema } from '../src/control/schema/terminalPrompt.ts';
import { makeMachine } from './helpers.ts';

const DIALOG = readFileSync(
  join(import.meta.dir, 'fixtures/claude-pane/permission-dialog.txt'),
  'utf8',
);

test('a permission dialog comes with its question, answers, command, reason and time left', () => {
  const menu = TerminalMenuSchema.omit({ kind: true }).parse(terminalMenu(DIALOG));
  expect(menu).toMatchObject({
    title: 'Do you want to proceed?',
    options: [
      { id: '1', label: 'Yes' },
      { id: '2', label: 'No' },
    ],
    selected: 0,
    permission: { hiddenLines: 19, autoDenySeconds: 16 },
  });
  expect(menu.detail).toStartWith('p=pathlib.Path(sys.argv[1]); s=p.read_text()\n');
  expect(menu.detail).toContain('sed -n 2p; rm -rf\n $S/*; tart list');
  expect(menu.detail).toEndWith(
    'stitchmux inbox | tail -3\n\nDangerous rm operation on possibly-empty variable path: $S/* in `rm -rf\n$S/*` (rewrite it as "${S:?}"/* or use a literal path)',
  );
  expect(scanPane(DIALOG).atPrompt).toBe('Do you want to proceed?');
});

test('the seconds that tick and the key hints do not make it another dialog, another command does', () => {
  const later = DIALOG.replace('in 0:16,', 'in 0:09,');
  expect(later).not.toBe(DIALOG);
  expect(menuFingerprint(later)).toBe(menuFingerprint(DIALOG));
  const hints = DIALOG.replace('tab to amend · ', '');
  expect(hints).not.toBe(DIALOG);
  expect(menuFingerprint(hints)).toBe(menuFingerprint(DIALOG));
  expect(menuFingerprint(DIALOG.replace('tart list', 'tart stop'))).not.toBe(
    menuFingerprint(DIALOG),
  );
});

test('a dialog in a conversation begins at its own rule, and a long answer stays whole', () => {
  const menu = terminalMenu(`
⏺ I will change the file now.

────────────────────────────────────────
 Edit file
 src/app.ts
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 12 - const a = 1;
 12 + const a = 2;
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to make this edit to
 app.ts?
   1. Yes
 ❯ 2. Yes, allow all edits in src/ during
      this session (shift+tab)
   3. No

 Esc to cancel · Tab to amend
`);
  expect(menu).toMatchObject({
    kind: 'permission',
    title: 'Do you want to make this edit to app.ts?',
    selected: 1,
    permission: { hiddenLines: 0, autoDenySeconds: null },
  });
  expect(menu?.options.map((o) => o.label)).toEqual([
    'Yes',
    'Yes, allow all edits in src/ during this session (shift+tab)',
    'No',
  ]);
  expect(menu?.detail).toBe(
    [' Edit file', ' src/app.ts', '', ' 12 - const a = 1;', ' 12 + const a = 2;'].join(
      '\n',
    ),
  );
});

test('nothing half read can be answered, and what is not read is shown as it is', () => {
  const broken = {
    'an answer is missing': DIALOG.replace('❯ 1. Yes', '❯ 1. Yes\n   3. Maybe'),
    'two cursors': DIALOG.replace('  2. No', '❯ 2. No'),
    'no footer': DIALOG.replace('esc to cancel', ''),
    'a composer below': `${DIALOG}\n❯ `,
    'another question': DIALOG.replace('Do you want to proceed?', 'Pick a colour'),
  };
  for (const [what, screen] of Object.entries(broken)) {
    expect([what, screen === DIALOG]).toEqual([what, false]);
    const menu = terminalMenu(screen);
    expect([what, menu?.kind, menu?.options]).toEqual([what, 'unrecognised', []]);
    expect(menu?.detail).toContain('rm -rf');
  }
});

test('stitchmux never answers a permission by itself', () => {
  const m = makeMachine({ trustPrompt: 'declared' });
  expect(detectPrompt(DIALOG)?.kind).toBe('permission');
  expect(policyAnswers('permission', m)).toBe(false);
  expect(settleMenu(initialMenuSettle, DIALOG, m).action).toEqual({ act: 'wait' });
});
