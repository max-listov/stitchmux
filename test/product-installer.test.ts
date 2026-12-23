import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ProductDescriptionSchema } from 'stitchkit/products';
import { buildInstaller } from '../scripts/installer/build.ts';
import { machineName } from '../src/commands/install.ts';
import { product } from '../src/product.ts';
import { ensureStitchwire } from '../src/release/stitchwire.ts';
import { standIn } from './helpers/present.ts';
import { releaseKey, sealedRelease } from './releaseFixture.ts';

// `bun run installer:prove` runs DevKit's proof of the whole contract; here is what is ours in it.

test('the description of StitchMux is one an installer accepts', () => {
  expect(ProductDescriptionSchema.parse(product)).toEqual(product);
});

test('install.sh refuses an unknown option and a release of another key, and installs nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'stitchmux-installer-'));
  try {
    const script = join(home, 'install.sh');
    await buildInstaller(script);
    const key = releaseKey();
    const config = join(home, 'machine.json');
    writeFileSync(
      config,
      JSON.stringify({ rcPrefix: 'host-a', stateDir: join(home, 'state') }),
    );
    writeFileSync(join(home, 'key.pem'), releaseKey().publicKey);
    const folder = await sealedRelease({
      version: '1.0.0',
      bundle: 'process.exit(0)',
      key,
    });
    const data = join(home, 'data');
    mkdirSync(data);
    const run = async (...args: string[]) => {
      const child = Bun.spawn(['bash', script, ...args], {
        env: {
          ...process.env,
          HOME: home,
          STITCHMUX_CONFIG: config,
          STITCHMUX_DATA_DIR: data,
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stderr, code] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, reason: stderr.trim().split('\n').at(-1) };
    };
    const foreign = await run('--from', folder, '--pubkey', join(home, 'key.pem'));
    expect(foreign.code).toBe(3);
    expect(await run('--unknown')).toEqual({
      code: 2,
      reason: 'unknown option: --unknown',
    });
    expect(existsSync(join(data, 'app', 'stitchmux.js'))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a machine is named after its host as far as a session name allows', () => {
  expect(machineName('Work-Laptop.local')).toBe('work-laptop');
  expect(machineName("Someone's  Mac")).toBe('someone-s-mac');
  expect(machineName('-')).toBe('local');
  expect(machineName('a'.repeat(31).concat('-long'))).toBe('a'.repeat(31));
});

test('StitchWire is brought to a machine without it, and its failure stops nothing', async () => {
  type Installer = NonNullable<Parameters<typeof ensureStitchwire>[0]>;
  const calls: string[] = [];
  const installer = (
    presence: 'absent' | 'installed' | 'unknown',
    outcome: 'done' | 'incomplete' = 'done',
  ) =>
    standIn<Installer>({
      status: async () => [{ presence, version: '0.65.1', reason: 'no answer' }],
      plan: async () => {
        calls.push('plan');
        return { digest: 'd', products: [{ refusal: null }] };
      },
      apply: async () => {
        calls.push('apply');
        const step = outcome === 'done' ? outcome : ('failed' as const);
        return { outcome, steps: [{ outcome: step, reason: 'no network' }] };
      },
    });
  expect(await ensureStitchwire(installer('installed'))).toBe(
    'StitchWire 0.65.1: installed',
  );
  expect(await ensureStitchwire(installer('unknown'))).toContain('unknown (no answer)');
  expect(calls).toEqual([]);
  expect(await ensureStitchwire(installer('absent'))).toContain('stitchwire enroll');
  expect(calls).toEqual(['plan', 'apply']);
  expect(await ensureStitchwire(installer('absent', 'incomplete'))).toContain(
    'not installed (no network)',
  );
});
