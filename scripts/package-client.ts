#!/usr/bin/env bun
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { buildClientPackage, type ClientPackage } from 'stitchkit/files/packaging';
import { z } from 'zod';
import { VERSION } from '../src/util/version.ts';
import nativeStream from './client-native-stream.ts';
import { CLIENT_NAME, NPM_REGISTRY } from './control-client-archive.ts';

const ROOT = resolve(import.meta.dir, '..');
const PackageSchema = z.looseObject({
  dependencies: z.object({ zod: z.string().min(1) }),
  peerDependencies: z.object({ stitchkit: z.string().min(1) }),
});

/**
 * The package's entry points: the contract and the injected-transport client (loads in a browser),
 * the client over the local daemon's socket, the monitoring snapshot reader, and what an installer
 * has to know about StitchMux.
 */
const ENTRIES = {
  '.': join(ROOT, 'src/client.ts'),
  './socket': join(ROOT, 'src/client-socket.ts'),
  './monitoring': join(ROOT, 'src/monitoring-reader.ts'),
  './product': join(ROOT, 'src/product.ts'),
} as const;

/** Modules the client package must never reach, directly or transitively. */
export const CLIENT_FORBIDDEN_MODULES = [
  'src/util/env.ts',
  'src/commands/',
  'src/daemon/',
  'src/tmux/',
  'bun:sqlite',
  'node:child_process',
  'stitchdevkit',
  'stitchkit/tools/mcp',
  'stitchkit/application',
] as const;

const SEMVER_PRERELEASE_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

/** Validate an explicit client package version override (strict SemVer 2.0.0 without build meta). */
export function resolveClientPackageVersion(override?: string): string {
  if (override === undefined) return VERSION;
  const trimmed = override.trim();
  if (!SEMVER_PRERELEASE_RE.test(trimmed)) {
    throw new Error(
      `Invalid client package version "${override}": expected strict SemVer 2.0.0 (e.g. 1.2.3 or 1.2.3-dev.sabcdef123456)`,
    );
  }
  return trimmed;
}

/**
 * Build `@stitchmux/client` over one module graph via StitchKit's `buildClientPackage`, keeping
 * `zod` and `stitchkit` as peers, replacing the root `package.json` import with `{ version }`,
 * proving browser, Node and Bun imports and Bundler + NodeNext consumer types, and writing `client.sha256`.
 */
export async function packageClient(
  directory: string,
  options: { version?: string } = {},
): Promise<{
  browser: NonNullable<ClientPackage['proof']['browser']>;
  artifact: string;
  sha256: string;
  bytes: number;
  version: string;
}> {
  const targetVersion = resolveClientPackageVersion(options.version);
  const destination = resolve(directory);
  const sourcePackage = PackageSchema.parse(
    JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')),
  );
  const work = await mkdtemp(join(tmpdir(), 'stitchmux-client-stage-'));
  try {
    const nativeStreamPath = join(work, 'native-stream.json');
    await writeFile(nativeStreamPath, `${JSON.stringify(nativeStream, null, 2)}\n`);

    const built = await buildClientPackage({
      name: CLIENT_NAME,
      version: targetVersion,
      entries: ENTRIES,
      tsconfig: join(ROOT, 'tsconfig.json'),
      peerDependencies: {
        ...sourcePackage.peerDependencies,
        zod: sourcePackage.dependencies.zod,
      },
      forbiddenModules: CLIENT_FORBIDDEN_MODULES,
      runtime: 'node',
      outDir: destination,
      manifest: {
        description:
          'The StitchMux client: the control contract and schemas with an injected-transport client (browser-safe), a client over the local daemon socket, and monitoring snapshots.',
        license: 'MIT',
        repository: {
          type: 'git',
          url: 'git+https://github.com/max-listov/stitchmux.git',
        },
        publishConfig: { access: 'public', registry: NPM_REGISTRY },
      },
      files: {
        LICENSE: join(ROOT, 'LICENSE'),
        'README.md': join(ROOT, 'docs/client/README.md'),
        'native-stream.json': nativeStreamPath,
      },
      exportedFiles: ['./native-stream.json', './package.json'],
      // `src/util/version.ts` imports the root `package.json` for one field; ship only `version`.
      replaceModules: {
        [join(ROOT, 'package.json')]: JSON.stringify({ version: targetVersion }),
      },
      proof: {
        allowPrerelease: ['stitchkit'],
        browserEntries: ['.', './product'],
        typecheck: [join(ROOT, 'scripts/client-consumer.typecheck.ts')],
        exports: {
          '.': [
            'AttributedActorSchema',
            'CONTROL_CLIENT_VERSION',
            'ChatHoldKindSchema',
            'DeliveryHoldSchema',
            'GrantMessageOriginInputSchema',
            'GrantMessageOriginSchema',
            'GrantSessionEnvironmentSchema',
            'IanaTimezoneSchema',
            'MachineUsageBucketSchema',
            'MachineUsageProviderSummarySchema',
            'MachineUsageSourceSchema',
            'MachineUsageSummaryInputSchema',
            'MachineUsageSummarySchema',
            'MachineUsageTokenTotalsSchema',
            'MachineUsageUnattributedSchema',
            'NativeTurnErrorCodeSchema',
            'NativeTurnErrorSchema',
            'OriginTokenSchema',
            'SESSION_ENV_NAME_RE',
            'SessionEnvEntrySchema',
            'SessionEnvironmentSchema',
            'SessionEnvNameSchema',
            'USAGE_SUMMARY_MAX_BYTES',
            'UsageCostBasisSchema',
            'UsagePromptTierSchema',
            'UsageProviderSchema',
            'UsageResolutionSchema',
            'UsageSourceReasonSchema',
            'UsageSourceStatusSchema',
            'UsageSpeedSchema',
            'classifyControlFailure',
            'classifyPromptTier',
            'controlContract',
            'controlEventsContract',
            'controlHostContract',
            'createInjectedControlClient',
            'createUnaryControlClient',
            'externalClockNow',
            'isNonRetryableControlFailure',
            'isReservedSessionEnvName',
            'projectValidUntil',
            'promptTokensOf',
            'reconcileUnknownDelivery',
            'refusals',
            'sampleExternalClock',
            'totalTokensOf',
          ],
          './socket': [
            'ControlClientOptionsSchema',
            'createControlClient',
            'createControlProxy',
          ],
          './monitoring': [
            'MONITORING_READER_VERSION',
            'MonitoringSnapshotReadSchema',
            'readMonitoringStatus',
          ],
        },
      },
      executables: { bun: process.execPath },
    });

    const browser = built.proof.browser;
    if (browser?.entries[0] !== '.')
      throw new Error('Missing browser proof for the client root');
    const expectedName = `stitchmux-client-${targetVersion}.tgz`;
    if (basename(built.tarball) !== expectedName) {
      throw new Error(`Unexpected client archive: ${built.tarball}`);
    }
    await writeFile(
      join(destination, 'client.sha256'),
      `${built.sha256}  ${basename(built.tarball)}\n`,
    );
    return {
      browser,
      artifact: built.tarball,
      sha256: built.sha256,
      bytes: built.bytes,
      version: targetVersion,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  let destination: string | undefined;
  let version: string | undefined;
  const setVersion = (value: string | undefined): void => {
    if (version !== undefined) throw new Error('--version may only be specified once');
    if (value === undefined || value.trim() === '') {
      throw new Error('--version requires a SemVer value');
    }
    version = value;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--version') {
      setVersion(args[++i]);
    } else if (arg?.startsWith('--version=')) {
      setVersion(arg.slice('--version='.length));
    } else if (arg && !arg.startsWith('-') && destination === undefined) {
      destination = arg;
    } else {
      throw new Error(
        'usage: bun scripts/package-client.ts <output-directory> [--version <semver>]',
      );
    }
  }
  if (!destination) {
    throw new Error(
      'usage: bun scripts/package-client.ts <output-directory> [--version <semver>]',
    );
  }
  console.log(
    JSON.stringify(
      await packageClient(destination, version !== undefined ? { version } : {}),
    ),
  );
}
