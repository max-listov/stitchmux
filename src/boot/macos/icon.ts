import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appIcon } from './appIcon.ts';

function runStrict(command: string[], label: string): void {
  const result = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode === 0) return;
  const err = result.stderr.toString().trim() || result.stdout.toString().trim();
  throw new Error(`${label}: ${err || `exit ${result.exitCode}`}`);
}

/** Build `AppIcon.icns` inside `resourcesDir` with the tools every Mac has. */
export function buildMacosIcns(resourcesDir: string): void {
  const work = mkdtempSync(join(tmpdir(), 'stitchmux-icon-'));
  try {
    const iconset = join(work, 'AppIcon.iconset');
    mkdirSync(iconset);
    const master = join(work, 'AppIcon-1024.png');
    writeFileSync(master, appIcon());
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const px = String(size * scale);
        const name =
          scale === 1 ? `icon_${size}x${size}.png` : `icon_${size}x${size}@2x.png`;
        runStrict(['sips', '-z', px, px, master, '--out', join(iconset, name)], 'sips');
      }
    }
    mkdirSync(resourcesDir, { recursive: true });
    runStrict(
      ['iconutil', '-c', 'icns', iconset, '-o', join(resourcesDir, 'AppIcon.icns')],
      'iconutil',
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
