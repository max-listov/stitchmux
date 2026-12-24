/** Which process of this user has descriptors nobody may read, while the tests of a share run beside. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
const mine = process.getuid?.();
const seen = new Map<string, number>();
const end = Date.now() + Number(process.argv[2] ?? 60) * 1000;
while (Date.now() < end) {
  for (const pid of readdirSync('/proc').filter((one) => /^\d+$/.test(one))) {
    try {
      if (statSync(`/proc/${pid}`).uid !== mine) continue;
      readdirSync(`/proc/${pid}/fd`);
    } catch (error) {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') continue;
      let command = '';
      try { command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(); } catch {}
      const key = `${/agy|antigravity/i.test(command) ? 'AGY ' : ''}${command.slice(0, 60)} … ${command.slice(-120)}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  await Bun.sleep(2);
}
for (const [key, times] of [...seen].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(times, key);
