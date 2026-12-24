import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureMacosAppBundle,
  findDeveloperId,
  macosBundleStep,
  verifyMacosBundle,
} from '../src/boot/macos/bundle.ts';
import {
  MACOS_APP_DISPLAY_NAME,
  MACOS_DEFAULT_BUNDLE_ID,
} from '../src/boot/macos/launcherSource.ts';

describe('who signs stitchmux.app', () => {
  test('findDeveloperId extracts Developer ID Application SHA-1 and ignores Apple Development', () => {
    const sample = [
      '  1) DC7AA4A54301FFED44EE3A210B9E39D3A9093F74 "Apple Development: Example (AAA)"',
      '  2) 1BDDE0D75FA93E695F42F942ED1A07042D97AEBF "Developer ID Application: Example (BBB)"',
    ].join('\n');
    expect(findDeveloperId(() => sample)).toBe(
      '1BDDE0D75FA93E695F42F942ED1A07042D97AEBF',
    );
    expect(
      findDeveloperId(
        () =>
          '  1) DC7AA4A54301FFED44EE3A210B9E39D3A9093F74 "Apple Development: Example (AAA)"',
      ),
    ).toBeNull();
  });

  test('a Mac without a certificate signs for itself, and never over the signature of a developer', () => {
    const none = () => null;
    const certificate = () => 'A'.repeat(40);
    const unasked = () => {
      throw new Error('the keychain was asked');
    };
    const want = { bundleId: MACOS_DEFAULT_BUNDLE_ID, force: false };
    const missing = {
      ok: false,
      bundleId: null,
      displayName: null,
      authority: null,
      teamId: null,
      error: 'bundle missing',
    };
    const own = {
      ok: true,
      bundleId: MACOS_DEFAULT_BUNDLE_ID,
      displayName: MACOS_APP_DISPLAY_NAME,
      authority: null,
      teamId: null,
      error: null,
    };
    const developers = {
      ...own,
      authority: 'Developer ID Application: Example (EXAMPLE123)',
      teamId: 'EXAMPLE123',
    };

    expect(macosBundleStep(missing, want, none)).toEqual({ identity: null });
    expect(macosBundleStep(missing, want, certificate)).toEqual({
      identity: certificate(),
    });

    expect(macosBundleStep(own, want, none)).toBe('keep');
    expect(macosBundleStep(own, { ...want, force: true }, none)).toEqual({
      identity: null,
    });
    // Better once there is a certificate.
    expect(macosBundleStep(own, want, certificate)).toEqual({ identity: certificate() });

    expect(macosBundleStep(developers, want, unasked)).toBe('keep');
    const renamed = { ...developers, displayName: 'stitchmux' };
    expect(macosBundleStep(renamed, want, none)).toBe('keep');
    expect(macosBundleStep(renamed, want, certificate)).toEqual({
      identity: certificate(),
    });
    // Whatever is wrong with it, without the certificate it is not signed again.
    for (const [found, wanted] of [
      [developers, { ...want, force: true }],
      [{ ...developers, ok: false, error: 'a sealed resource is missing' }, want],
      [developers, { ...want, bundleId: 'com.example.other' }],
    ] as const) {
      expect(() => macosBundleStep(found, wanted, none)).toThrow(/no such certificate/);
      expect(macosBundleStep(found, wanted, certificate)).toEqual({
        identity: certificate(),
      });
    }
    // A keychain that does not answer is not a Mac without a certificate.
    expect(() => macosBundleStep(missing, want, unasked)).toThrow(/was asked/);
  });
});

test.skipIf(process.platform !== 'darwin')(
  'stitchmux.app is installed without a certificate, stays as it is, and is repaired',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'stitchmux-bundle-signature-'));
    afterAll(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, 'Applications'));
    const install = (force = false) =>
      ensureMacosAppBundle({ home, identity: null, force });
    const installed = {
      state: 'installed',
      bundleId: MACOS_DEFAULT_BUNDLE_ID,
      authority: null,
      teamId: null,
    };
    const first = await install();
    expect(first).toMatchObject(installed);
    expect(verifyMacosBundle(first.appPath)).toMatchObject({ ok: true, error: null });

    const file = () => Bun.file(first.launcherPath).stat();
    const { ino } = await file();
    expect(await install()).toMatchObject({ ...installed, state: 'current' });
    expect((await file()).ino).toBe(ino);
    expect(await install(true)).toMatchObject(installed);
    expect((await file()).ino).not.toBe(ino);

    writeFileSync(join(first.appPath, 'Contents', 'Resources', 'AppIcon.icns'), 'x');
    expect(verifyMacosBundle(first.appPath)).toMatchObject({
      ok: false,
      bundleId: MACOS_DEFAULT_BUNDLE_ID,
    });
    expect(await install()).toMatchObject(installed);
    expect(verifyMacosBundle(first.appPath).ok).toBe(true);
  },
  60_000,
);
