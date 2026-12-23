import { appendFileSync } from 'node:fs';

/** Claude's `/model`, as 2.1.356 draws it. */
const [logPath, mode] = Bun.argv.slice(2);
if (!logPath) throw new Error('fixture path required');
process.stdin.setRawMode(true);
process.stdin.resume();
const LEVELS = ['Low', 'Medium', 'High', 'xHigh', 'Max'];
const recent = ['Default (recommended)', 'Opus 5.6', 'Fable 5.2', 'Haiku 5.5'];
const older = ['Opus 5.5', 'Haiku 4.5'];
let screen: 'composer' | 'picker' | 'confirm' = 'composer';
let typed = mode === 'typed' ? 'half a line' : '';
let current = 'Opus 5.6';
let effort = 2;
let cursor = 1;
let shown = false;
let said: string[] = [];

const names = () => [...recent, null, ...(shown ? older : [])];
function draw() {
  const at = names()[cursor];
  const lines =
    screen === 'composer'
      ? [
          ...said,
          ...(mode === 'working' ? ['✻ Thinking… (3s)'] : []),
          '─'.repeat(40),
          `❯ ${typed}`,
          '─'.repeat(40),
          '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
        ]
      : screen === 'confirm'
        ? [
            '  Switch model?',
            '',
            `  ❯ 1. Yes, switch to ${at}`,
            '    2. No, go back',
            '',
            '  enter to confirm · esc to cancel',
          ]
        : [
            '  Select model',
            '  Your pick is the default for new sessions.',
            '',
            ...names().map((name, index) => {
              const mark = index === cursor ? '❯' : ' ';
              if (name === null) return `  ${mark} ${shown ? '▾' : '▸'}   More models`;
              const number = index < recent.length ? index + 1 : index;
              return `  ${mark} ${number}.  ${name}${name === current ? ' ✔' : ''}      For everyday tasks`;
            }),
            '',
            ...(at === null || at === 'Haiku 4.5'
              ? []
              : [
                  `  ● ${LEVELS[effort]} effort${effort === 1 ? ' (default)' : ''} ←/→ to adjust`,
                ]),
            at === null
              ? '  ↑/↓ to navigate · enter to expand · esc to cancel'
              : '  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel',
          ];
  process.stdout.write(`\x1b[2J\x1b[H${lines.join('\r\n')}`);
}
function answer(text: string) {
  screen = 'composer';
  typed = '';
  said = ['❯ /model', `  ⎿  ${text}`];
}
const chosen = () => {
  current = names()[cursor] ?? '';
  answer(`Set model to ${current} for this session only with ${LEVELS[effort]} effort`);
};
process.stdin.on('data', (chunk: Buffer) => {
  const key = chunk.toString();
  const arrow = key.length === 3 && key.startsWith('\x1b') ? key[2] : null;
  appendFileSync(logPath, `${JSON.stringify(key)}\n`);
  if (screen === 'composer') {
    if (key === '\r') {
      if (typed === '/model') screen = 'picker';
    } else typed += key;
  } else if (key === '\x1b') answer(`Kept model as ${current}`);
  else if (screen === 'confirm') {
    if (key === '\r') chosen();
  } else if (arrow === 'B') cursor = (cursor + 1) % names().length;
  else if (arrow === 'C') effort = Math.min(effort + 1, LEVELS.length - 1);
  else if (arrow === 'D') effort = Math.max(effort - 1, 0);
  else if (key === '\r') {
    if (names()[cursor] === null) shown = !shown;
    else answer('Set model as the default for new sessions');
  } else if (key === 's') {
    if (mode === 'confirm') screen = 'confirm';
    else chosen();
  }
  draw();
});
draw();
