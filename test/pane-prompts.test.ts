import { expect, test } from 'bun:test';
import { settleMenu } from '../src/agent/claude/menuStep.ts';
import { scanPane } from '../src/agent/claude/pane.ts';
import {
  atInteractiveMenu,
  detectPrompt,
  policyAnswers,
  terminalMenu,
} from '../src/agent/claude/prompts.ts';
import { initialMenuSettle } from '../src/agent/menuSettle.ts';
import { deriveStatus } from '../src/tui/status.ts';
import { makeMachine } from './helpers.ts';

const TRUST = `
 Accessing workspace:
 /home/user/proj
 Quick safety check: Is this a project you created or one you trust?
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ 1. Yes, I trust this folder
   2. No, exit
 Enter to confirm · Esc to cancel
`;

const DECLARED = `
 Accessing workspace:
 /home/user/proj
 ⚠ This folder pre-approves 2 tool permissions in .claude/settings.local.json:
   Bash(python3 -c "…") and Read(//home/user/other/**)
 These will apply without asking. Only proceed if you trust this configuration.
 Security guide
 ❯ 1. Yes, I trust this folder
   2. No, exit
 Enter to confirm · Esc to cancel
`;

const PICKER = `
 ❯ 1. Resume from summary (recommended)
   2. Resume full session as-is
   3. Don't ask me again
`;

const CALM = `
──────── host-a-agent ──
❯ what should I do next
────────────────────────
   Opus 5 · 100.0k/1.0M 10%
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`;

test('the three startup menus are told apart', () => {
  expect(detectPrompt(TRUST)?.kind).toBe('folder-trust');
  expect(detectPrompt(DECLARED)?.kind).toBe('declared-permissions');
  expect(detectPrompt(PICKER)?.kind).toBe('resume-picker');
});

test('an ordinary pane is not a menu, and a typed line starting with a digit does not fake one', () => {
  expect(detectPrompt(CALM)).toBeNull();
  expect(atInteractiveMenu('❯ 2 more files to review\n')).toBe(false);
});

test('a menu we do not recognise is still reported, never called idle', () => {
  const unknown = '\n ❯ 1. Something new\n   2. Other\n';
  expect(detectPrompt(unknown)?.kind).toBe('unrecognised');
});

test('trusting the directory is answered by default; the permissions a FILE declares are not', () => {
  const m = makeMachine();
  expect(m.trustPrompt).toBe('folder');
  expect(policyAnswers('folder-trust', m)).toBe(true);
  expect(policyAnswers('declared-permissions', m)).toBe(false);
  // Never guess at a menu whose options we cannot read.
  expect(policyAnswers('unrecognised', m)).toBe(false);
});

test('the escalated level accepts declared permissions, and off answers neither', () => {
  expect(
    policyAnswers('declared-permissions', makeMachine({ trustPrompt: 'declared' })),
  ).toBe(true);
  expect(policyAnswers('folder-trust', makeMachine({ trustPrompt: 'declared' }))).toBe(
    true,
  );
  expect(policyAnswers('folder-trust', makeMachine({ trustPrompt: 'off' }))).toBe(false);
});

test('the first key is read from the pane, so a reordered menu still gets the right option', () => {
  const m = makeMachine();
  // Cursor already on "Yes": confirm. The fixture is the numbered rendering of the menu.
  expect(settleMenu(initialMenuSettle, TRUST, m).action).toEqual({
    act: 'press',
    key: 'Enter',
  });
  const reordered = TRUST.replace(
    '❯ 1. Yes, I trust this folder\n   2. No, exit',
    '❯ 1. No, exit\n   2. Yes, I trust this folder',
  );
  // Cursor on "No": move toward "Yes", which is now below it.
  expect(settleMenu(initialMenuSettle, reordered, m).action).toEqual({
    act: 'press',
    key: 'Down',
  });
});

test('the menu without numbers is answered too — the form the current client draws', () => {
  // Measured on a real client: no digits, cursor on either option. The number-based reader found no
  // answer in this form, and the session waited at the question indefinitely.
  const unnumbered = (cursorOnYes: boolean) => `
 Accessing workspace:
 /home/user/proj
 Security guide
 ${cursorOnYes ? ' ' : '❯'} No, exit
 ${cursorOnYes ? '❯' : ' '} Yes, I trust this folder
 Enter to confirm · Esc to cancel
`;
  const m = makeMachine();
  expect(settleMenu(initialMenuSettle, unnumbered(false), m).action).toEqual({
    act: 'press',
    key: 'Down',
  });
  expect(settleMenu(initialMenuSettle, unnumbered(true), m).action).toEqual({
    act: 'press',
    key: 'Enter',
  });
});

test('the first question of a Claude nobody has used yet is a question, not an idle session', () => {
  // Measured on Claude Code 2.1.357, started in a home without `.claude.json`.
  const first = `
Welcome to Claude Code v2.1.357
 Let's get started.
 Choose the text style that looks best with your terminal
 To change this later, run /theme
 ❯ ✔ Auto (match terminal)
     Dark mode
     Light mode
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1  function greet() {
  2 +  console.log("Hello, Claude!");
  3  }
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 ↑/↓ to navigate · enter to continue · ctrl+t to disable highlighting
`;
  expect(scanPane(first).atPrompt).toBe('first setup of Claude');
  expect(terminalMenu(first)).toMatchObject({ kind: 'unrecognised', options: [] });
  expect(terminalMenu(first)?.detail).toContain('Choose the text style');
  expect(settleMenu(initialMenuSettle, first, makeMachine()).action).toEqual({
    act: 'wait',
  });
});

test('the question after it is how to sign in', () => {
  // Measured on Claude Code 2.1.357, one Enter further.
  const login = `
Welcome to Claude Code v2.1.357
 Claude Code can be used with your Claude subscription or billed based on API
 usage through your Console account.
 Select login method:
 ❯ 1. Claude account with subscription · Individual, Team, or Enterprise
   2. Anthropic Console account · API usage billing
   3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI
`;
  expect(scanPane(login).atPrompt).toBe('how to sign in to Claude');
  expect(terminalMenu(login)?.kind).toBe('unrecognised');
  expect(settleMenu(initialMenuSettle, login, makeMachine()).action).toEqual({
    act: 'wait',
  });
});

test('the menu footer the client draws in lower case is a menu too', () => {
  // Measured on Claude Code 2.1.348: `enter to confirm · esc to cancel`. Read case-sensitively, the
  // trust question went unseen — the session was listed idle and waited at it for good.
  const lower = `
 Accessing workspace:
 /tmp/proj
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel
`;
  expect(scanPane(lower).atPrompt).toBe('trust this folder');
  expect(settleMenu(initialMenuSettle, lower, makeMachine()).action).toEqual({
    act: 'press',
    key: 'Down',
  });
});

test('a declined prompt yields no key — the session waits rather than being answered for', () => {
  expect(settleMenu(initialMenuSettle, DECLARED, makeMachine()).action).toEqual({
    act: 'wait',
  });
  expect(
    settleMenu(initialMenuSettle, DECLARED, makeMachine({ trustPrompt: 'declared' }))
      .action,
  ).toEqual({ act: 'press', key: 'Enter' });
});

test('the pane scan carries the question, so the fleet can stop calling it idle', () => {
  expect(scanPane(TRUST).atPrompt).toBe('trust this folder');
  expect(scanPane(DECLARED).atPrompt).toBe('trust folder + permissions it declares');
  expect(scanPane(CALM).atPrompt).toBeNull();
});

test('a session at a menu reads as needing an answer, not as idle', () => {
  const idle = deriveStatus({ running: true, isWorking: false, lastMessage: null });
  expect(idle.key).not.toBe('prompt');

  const waiting = deriveStatus({
    running: true,
    isWorking: false,
    lastMessage: null,
    atPrompt: 'trust this folder',
  });
  expect(waiting.key).toBe('prompt');
  // The label carries the question: "needs something" is not actionable, "needs THIS" is.
  expect(waiting.label).toContain('trust this folder');
  expect(waiting.active).toBe(false);
});
