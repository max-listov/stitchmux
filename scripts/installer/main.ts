import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRODUCT_INSTALLER_EXIT } from 'stitchkit/products';
import { processEnv } from '../../src/env.ts';
import { product } from '../../src/product.ts';
import {
  folderFiles,
  LATEST_RELEASE_URL,
  publishedFiles,
  releaseUrl,
} from '../../src/release/releaseFiles.ts';
import { readReleaseSet } from '../../src/release/releaseSet.ts';

/** `scripts/installer/build.ts` puts this program into `install.sh`, which finds Bun and runs it. */

const USAGE = `Usage: install.sh [--version <X.Y.Z>] [--from <folder>] [--pubkey <file>] [--json]
                  [--no-install-bun] [--help]

  --version <X.Y.Z>    Install exactly this release (default: the latest one)
  --from <folder>      Take the release from a local folder: no network, the same checks
  --pubkey <file>      Verify the release with this Ed25519 public key (SPKI PEM)
  --json               Print one JSON line about what was done; progress goes to stderr
  --no-install-bun     Refuse on a machine without Bun instead of installing it

Exit codes: 0 done, 1 error, 2 refused by a rule, 3 the release did not arrive or did not verify.
The last line of stderr is the reason.
`;
const VALUES = ['--version', '--from', '--pubkey'] as const;
const SWITCHES = ['--json', '--no-install-bun'] as const;
const { failed, refused, unverified } = PRODUCT_INSTALLER_EXIT;

class Stop extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function parse(argv: readonly string[]) {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let at = 0; at < argv.length; at++) {
    const name = argv[at] ?? '';
    if (VALUES.some((one) => one === name)) {
      const value = argv[++at];
      if (value === undefined || value === '')
        throw new Stop(refused, `${name} needs a value`);
      if (values.has(name)) throw new Stop(refused, `${name} is given twice`);
      values.set(name, value);
    } else if (SWITCHES.some((one) => one === name)) switches.add(name);
    else throw new Stop(refused, `unknown option: ${name}`);
  }
  const version = values.get('--version');
  if (version !== undefined && !/^\d+\.\d+\.\d+$/.test(version))
    throw new Stop(refused, `--version ${version} is not of the form X.Y.Z`);
  return { version, from: values.get('--from'), key: values.get('--pubkey'), switches };
}

/** Plain http is for a release served by this machine; nothing else leaves https, redirects too. */
async function httpsOnly(url: string, init: RequestInit): Promise<Response> {
  const allowed = (address: string): boolean => {
    const { protocol, hostname } = new URL(address);
    return (
      protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
    );
  };
  if (!allowed(url)) throw new Error('it is not an https address');
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(600_000) });
  if (!allowed(response.url)) throw new Error('it leads away from https');
  return response;
}

async function install(argv: readonly string[]): Promise<number> {
  const { version, from, key, switches } = parse(argv);
  let publicKeys: readonly string[] = Object.values(product.publicKeys);
  if (key !== undefined)
    try {
      publicKeys = [readFileSync(key, 'utf8')];
    } catch {
      throw new Stop(refused, `${key} cannot be read`);
    }
  const base = processEnv.STITCHMUX_RELEASE_BASE_URL;
  const url = base
    ? `${base.replace(/\/$/, '')}/manifest.json`
    : version === undefined
      ? LATEST_RELEASE_URL
      : releaseUrl(version);
  const files = from === undefined ? publishedFiles(url, httpsOnly) : folderFiles(from);
  process.stderr.write(`stitchmux-install: reading the release from ${files.origin}\n`);

  let release: { version: string; bundle: Uint8Array };
  try {
    const set = await readReleaseSet({
      files,
      publicKeys,
      ...(version === undefined ? {} : { version }),
    });
    const bun = set.manifest.requires.find((one) => one.tool === 'bun');
    if (bun !== undefined && Bun.semver.order(Bun.version, bun.version) < 0)
      throw new Stop(
        refused,
        `Bun ${bun.version} is needed, this is ${Bun.version}: bun upgrade`,
      );
    release = { version: set.manifest.version, bundle: await set.readBundle() };
  } catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop(unverified, error instanceof Error ? error.message : String(error));
  }

  // From here the proven bundle installs itself (`src/commands/installRelease.ts`).
  const work = mkdtempSync(join(tmpdir(), 'stitchmux-install-'));
  try {
    // Laid out as an installation is: a bundle looks for its native backend in `../native`.
    const candidate = join(work, 'app', 'stitchmux.js');
    mkdirSync(join(work, 'app'));
    writeFileSync(candidate, release.bundle);
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-install',
        candidate,
        '_install',
        candidate,
        release.version,
        ...(switches.has('--json') ? ['--json'] : []),
      ],
      { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
    );
    // The child puts back what it had; this process stays until it has.
    for (const name of ['SIGINT', 'SIGTERM'] as const)
      process.on(name, () => child.kill(name));
    return await child.exited;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}
process.exit(
  await install(argv).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof Stop ? error.code : failed;
  }),
);
