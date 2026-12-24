import { appendFileSync } from 'node:fs';

/** A turn of Claude in its terminal, and what Escape does to it. */
const [logPath, mode] = Bun.argv.slice(2);
if (!logPath) throw new Error('fixture path required');
process.stdin.setRawMode(true);
process.stdin.resume();
let runs = mode !== 'idle';
/** Messages that wait for the turn to end: the first Escape gives them back to the composer. */
let queued = mode === 'queued' ? 'a message for later' : '';
let typed = '';

function draw() {
  const lines =
    mode === 'menu'
      ? [
          'Do you want to proceed?',
          '❯ 1. Yes',
          '  2. No',
          '',
          'Esc to cancel · Tab to amend',
        ]
      : [
          ...(runs
            ? ['✻ Thinking… (3s)']
            : ['  ⎿  Interrupted · What should Claude do instead?']),
          '',
          '─'.repeat(40),
          `❯ ${typed}`,
          '─'.repeat(40),
          `  ⏵⏵ bypass permissions on (shift+tab to cycle)${runs ? ' · esc to interrupt' : ''}`,
        ];
  process.stdout.write(`\x1b[2J\x1b[H${lines.join('\r\n')}`);
}
process.stdin.on('data', (chunk: Buffer) => {
  const key = chunk.toString();
  appendFileSync(logPath, `${JSON.stringify(key)}\n`);
  if (key === '\x1b' && mode !== 'stubborn') {
    if (queued) {
      typed = queued;
      queued = '';
    } else runs = false;
  }
  draw();
});
draw();
