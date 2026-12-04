#!/usr/bin/env bun
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { buildClientPackage } from 'stitchkit/files/packaging';
import { z } from 'zod';
import {
  STITCHMUX_NATIVE_STREAM_COMMAND,
  STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
  STITCHMUX_NATIVE_STREAM_PROFILE,
} from '../src/control/schema/nativeStreamContract.ts';
import { VERSION } from '../src/util/version.ts';
import { CLIENT_NAME, NPM_REGISTRY } from './control-client-archive.ts';

const ROOT = resolve(import.meta.dir, '..');
const PackageSchema = z.looseObject({
  dependencies: z.object({ zod: z.string().min(1) }),
  peerDependencies: z.object({ stitchkit: z.string().min(1) }),
});

/**
 * The package's entry points: the contract and the injected-transport client (loads in a browser),
 * the client over the local daemon's socket, and the monitoring snapshot reader.
 */
const ENTRIES = {
  '.': join(ROOT, 'src/client.ts'),
  './socket': join(ROOT, 'src/client-socket.ts'),
  './monitoring': join(ROOT, 'src/monitoring-reader.ts'),
} as const;

/** Modules the client package must never reach, directly or transitively. */
const FORBIDDEN_MODULES = [
  'src/util/env.ts',
  'src/commands/',
  'src/daemon/',
  'src/tmux/',
  'bun:sqlite',
  'node:child_process',
  'stitchdevkit',
] as const;

/**
 * Strict consumer typecheck proof executed by `buildClientPackage` under both `bundler` and
 * `NodeNext` module resolution. Includes negative `@ts-expect-error` assertions so narrowed
 * refusal and effect unions cannot silently widen to `string` or `any`.
 */
const CONSUMER_TYPECHECK_PROOF = `import {
  AccountWatchSnapshotSchema,
  classifyControlFailure,
  controlContract,
  controlHostContract,
  type ControlUnaryClient,
  createExternalStatusEncoder,
  createInjectedControlClient,
  createUnaryControlClient,
  currentExternalStatus,
  ExternalAdoptReceiptSchema,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverResultSchema,
  ExternalDiscoverRowSchema,
  ExternalStatusSnapshotSchema,
  FleetAnswerSchema,
  HostDoctorResultSchema,
  HostMacosAppBundleSchema,
  HostMacosDoctorSchema,
  HostMacosTmuxAgentSchema,
  isNonRetryableControlFailure,
  LogPayloadSchema,
  NativeContextUsageSchema,
  type OperationEffect,
  PermissionModeSchema,
  projectValidUntil,
  reconcileUnknownDelivery,
  refusals,
  type RuntimeSubagent,
  RuntimeSubagentActiveStepSchema,
  RuntimeSubagentContextSchema,
  RuntimeSubagentSchema,
  sampleExternalClock,
  SessionChatRequestSchema,
  SessionChatResponseSchema,
  SessionMcpServerSchema,
  type UsageSummary,
} from '@stitchmux/client';
import { MonitoringSnapshotReadSchema, readMonitoringStatus } from '@stitchmux/client/monitoring';
import nativeStream from '@stitchmux/client/native-stream.json' with { type: 'json' };
import packageManifest from '@stitchmux/client/package.json' with { type: 'json' };
import { createControlClient } from '@stitchmux/client/socket';

const resident = createControlClient({ socket: '/unused-consumer-test.sock', grantToken: 'smg_test' });
const readStatus: () => Promise<ReturnType<typeof ExternalStatusSnapshotSchema.parse>> =
  resident['external.list'];
const discoverExternal = resident['external.discover'];
const adoptExternal = resident['external.adopt'];
const setSessionChat = resident['session.chat'];
// A lifecycle operation declares its refusals: the published types narrow a refusal of
// session.sleep to the codes it declares, not to the whole catalog and not to any string.
type SleepRefusalCode = NonNullable<
  ReturnType<(typeof resident)['session.sleep']['refusal']>
>['code'];
const declaredSleepRefusal: SleepRefusalCode = 'NOT_IDLE';
// @ts-expect-error A catalog code session.sleep does not declare must be rejected by the published types.
const wakeOnlyRefusal: SleepRefusalCode = 'WAKE_CAPACITY';
// @ts-expect-error A code outside the catalog must be rejected by the published types.
const unknownRefusal: SleepRefusalCode = 'NOT_A_REFUSAL';

// Each operation's effect travels with the contract the package exports.
const stopEffect: OperationEffect = controlContract.endpoints['session.stop'].effect;
const adoptEffect: OperationEffect = controlContract.endpoints['external.adopt'].effect;
const discoverEffect: OperationEffect = controlContract.endpoints['external.discover'].effect;
const chatEffect: OperationEffect = controlContract.endpoints['session.chat'].effect;
// @ts-expect-error An unknown operation effect must be rejected by the published types.
const invalidEffect: OperationEffect = 'not-a-control-effect';

const injected = createInjectedControlClient(async () => new Response('{}'), {
  grantToken: 'smg_injected_test',
});
const unary: ControlUnaryClient = createUnaryControlClient(async () => new Response('{}'));
const readUsage: (input: { address: string }) => Promise<UsageSummary> = injected['usage.read'];
const watchAccountsStream = injected.watchAccounts;
const inspectHost = injected['host.doctor'];
const readIdentity = injected.identity;
const clockSample = sampleExternalClock(1_000, 10);
const validUntil = projectValidUntil(5_000, clockSample);
const failure = classifyControlFailure('STREAM_UNAVAILABLE');

const version: string = packageManifest.version;
const profile: string = nativeStream.profile;
const sampleSubagentContext: RuntimeSubagent['context'] = RuntimeSubagentContextSchema.parse({
  usedTokens: 120_000,
  limitTokens: 1_048_576,
});
const sampleSubagentStep: RuntimeSubagent['activeStep'] = RuntimeSubagentActiveStepSchema.parse({
  kind: 'tool',
  toolName: 'read_file',
  summary: 'src/index.ts',
});

export {
  AccountWatchSnapshotSchema,
  adoptEffect,
  adoptExternal,
  chatEffect,
  controlHostContract,
  createExternalStatusEncoder,
  currentExternalStatus,
  declaredSleepRefusal,
  discoverEffect,
  discoverExternal,
  ExternalAdoptReceiptSchema,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverResultSchema,
  ExternalDiscoverRowSchema,
  failure,
  FleetAnswerSchema,
  HostDoctorResultSchema,
  HostMacosAppBundleSchema,
  HostMacosDoctorSchema,
  HostMacosTmuxAgentSchema,
  inspectHost,
  invalidEffect,
  isNonRetryableControlFailure,
  LogPayloadSchema,
  MonitoringSnapshotReadSchema,
  NativeContextUsageSchema,
  PermissionModeSchema,
  profile,
  readIdentity,
  readMonitoringStatus,
  readStatus,
  readUsage,
  reconcileUnknownDelivery,
  refusals,
  RuntimeSubagentSchema,
  sampleSubagentContext,
  sampleSubagentStep,
  SessionChatRequestSchema,
  SessionChatResponseSchema,
  SessionMcpServerSchema,
  setSessionChat,
  stopEffect,
  unary,
  unknownRefusal,
  validUntil,
  version,
  wakeOnlyRefusal,
  watchAccountsStream,
};
`;

/**
 * Build `@stitchmux/client` over one module graph via StitchKit's `buildClientPackage`, keeping
 * `zod` and `stitchkit` as peers, replacing the root `package.json` import with `{ version }`,
 * proving Node + Bun imports and Bundler + NodeNext consumer types, and writing `client.sha256`.
 */
export async function packageClient(directory: string): Promise<{
  artifact: string;
  sha256: string;
  bytes: number;
}> {
  const destination = resolve(directory);
  const sourcePackage = PackageSchema.parse(
    JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')),
  );
  const work = await mkdtemp(join(tmpdir(), 'stitchmux-client-stage-'));
  try {
    const nativeStreamPath = join(work, 'native-stream.json');
    await writeFile(
      nativeStreamPath,
      `${JSON.stringify(
        {
          profile: STITCHMUX_NATIVE_STREAM_PROFILE,
          command: STITCHMUX_NATIVE_STREAM_COMMAND,
          protocol: 'stable-cursor-ndjson/v1',
          stdinBytes: STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
          frameBytes: STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
          heartbeatMs: STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
        },
        null,
        2,
      )}\n`,
    );
    const consumerProofPath = join(work, 'consumer-proof.ts');
    await writeFile(consumerProofPath, CONSUMER_TYPECHECK_PROOF);

    const built = await buildClientPackage({
      name: CLIENT_NAME,
      version: VERSION,
      entries: ENTRIES,
      tsconfig: join(ROOT, 'tsconfig.json'),
      peerDependencies: {
        ...sourcePackage.peerDependencies,
        zod: sourcePackage.dependencies.zod,
      },
      forbiddenModules: FORBIDDEN_MODULES,
      runtime: 'node',
      outDir: destination,
      manifest: {
        description:
          'The StitchMux client: the control contract and schemas with an injected-transport client (browser-safe), a client over the local daemon socket, and monitoring snapshots.',
        license: 'MIT',
        repository: { type: 'git', url: 'git+https://github.com/max-listov/stitchmux.git' },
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
        [join(ROOT, 'package.json')]: JSON.stringify({ version: VERSION }),
      },
      proof: {
        typecheck: [consumerProofPath],
        exports: {
          '.': [
            'CONTROL_CLIENT_VERSION',
            'classifyControlFailure',
            'controlContract',
            'controlEventsContract',
            'controlHostContract',
            'createInjectedControlClient',
            'createUnaryControlClient',
            'externalClockNow',
            'isNonRetryableControlFailure',
            'projectValidUntil',
            'reconcileUnknownDelivery',
            'refusals',
            'sampleExternalClock',
          ],
          './socket': ['ControlClientOptionsSchema', 'createControlClient', 'createControlProxy'],
          './monitoring': [
            'MONITORING_READER_VERSION',
            'MonitoringSnapshotReadSchema',
            'readMonitoringStatus',
          ],
        },
      },
      executables: { bun: process.execPath },
    });

    const expectedName = `stitchmux-client-${VERSION}.tgz`;
    if (basename(built.tarball) !== expectedName) {
      throw new Error(`Unexpected client archive: ${built.tarball}`);
    }
    await writeFile(
      join(destination, 'client.sha256'),
      `${built.sha256}  ${basename(built.tarball)}\n`,
    );
    return { artifact: built.tarball, sha256: built.sha256, bytes: built.bytes };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const destination = Bun.argv[2];
  if (!destination) throw new Error('usage: bun scripts/package-client.ts <output-directory>');
  console.log(JSON.stringify(await packageClient(destination)));
}
