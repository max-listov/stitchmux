import { appendFileSync, readFileSync } from 'node:fs';

const [statePath, logPath] = Bun.argv.slice(2);
if (!statePath || !logPath) throw new Error('fixture paths required');
process.stdin.setRawMode(true);
process.stdin.resume();
let selected = 0;
let state = '';
/** The countdown of a permission changes the screen all the time. */
let ticks = 0;
const asks = () => state === 'menu' || state === 'permission';
function draw() {
  process.stdout.write('\x1b[2J\x1b[H');
  if (state === 'menu')
    process.stdout.write(
      [
        'Allow external imports?',
        `${selected === 0 ? '❯' : ' '} No, disable external imports`,
        `${selected === 1 ? '❯' : ' '} Yes, allow`,
        'Enter to confirm · Esc to cancel',
      ].join('\r\n'),
    );
  else if (state === 'permission')
    process.stdout.write(
      [
        ' │ rm -rf $OUT/*',
        '╌╌╌╌╌╌╌╌╌╌╌╌',
        ` ⚠ Claude Code will automatically block this request in 0:${ticks % 2 ? 11 : 12}, to avoid holding`,
        ' up an unattended session',
        '',
        ' Do you want to proceed?',
        ` ${selected === 0 ? '❯' : ' '} 1. Yes`,
        ` ${selected === 1 ? '❯' : ' '} 2. No`,
        // Claude names other keys as the cursor moves.
        selected === 0
          ? ' tab to amend · esc to cancel'
          : ' ctrl+x r to report · esc to cancel',
      ].join('\r\n'),
    );
  else process.stdout.write('Composer ready\r\n❯ ');
}
process.stdin.on('data', (chunk: Buffer) => {
  appendFileSync(logPath, `${JSON.stringify(chunk.toString())}\n`);
  if (!asks()) return;
  if (chunk.toString() === '\x1b[B' || chunk.toString() === '\x1bOB') selected = 1;
  if (chunk.toString() === '\x1b[A' || chunk.toString() === '\x1bOA') selected = 0;
  if (chunk.includes(13)) state = 'submitted';
  draw();
});
setInterval(() => {
  const next = readFileSync(statePath, 'utf8');
  if (next !== state && state !== 'submitted') {
    state = next;
    draw();
  }
}, 10);
setInterval(() => {
  ticks++;
  if (state === 'permission') draw();
}, 150);
