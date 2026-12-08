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
  AccountListResultSchema,
  AccountWatchSnapshotSchema,
  type AttributedActor,
  AttributedActorSchema,
  type ChatHoldKind,
  ChatHoldKindSchema,
  classifyControlFailure,
  classifyPromptTier,
  controlContract,
  controlHostContract,
  type ControlUnaryClient,
  createExternalStatusEncoder,
  createInjectedControlClient,
  createUnaryControlClient,
  currentExternalStatus,
  type DeliveryHold,
  DeliveryHoldSchema,
  ExternalAdoptReceiptSchema,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverResultSchema,
  ExternalDiscoverRowSchema,
  ExternalStatusSnapshotSchema,
  FleetAnswerSchema,
  type GrantIssueInput,
  type GrantMessageOrigin,
  type GrantMessageOriginInput,
  GrantMessageOriginInputSchema,
  GrantMessageOriginSchema,
  GrantSessionEnvironmentSchema,
  HostDoctorResultSchema,
  HostMacosAppBundleSchema,
  HostMacosDoctorSchema,
  HostMacosTmuxAgentSchema,
  isNonRetryableControlFailure,
  isReservedSessionEnvName,
  LogPayloadSchema,
  type MachineUsageSummary,
  type MachineUsageSummaryInput,
  MachineUsageSummaryInputSchema,
  MachineUsageSummarySchema,
  MachineUsageTokenTotalsSchema,
  NativeContextUsageSchema,
  type NativeTurnError,
  type NativeTurnErrorCode,
  NativeTurnErrorCodeSchema,
  NativeTurnErrorSchema,
  type OperationEffect,
  OriginTokenSchema,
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
  type SessionEnvEntry,
  SessionEnvEntrySchema,
  type SessionEnvironment,
  type SessionEnvironmentInput,
  SessionEnvironmentSchema,
  SessionEnvNameSchema,
  SessionMcpServerSchema,
  totalTokensOf,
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
const usageSummaryEffect: OperationEffect = controlContract.endpoints['usage.summary'].effect;
// @ts-expect-error An unknown operation effect must be rejected by the published types.
const invalidEffect: OperationEffect = 'not-a-control-effect';

const injected = createInjectedControlClient(async () => new Response('{}'), {
  grantToken: 'smg_injected_test',
});
const unary: ControlUnaryClient = createUnaryControlClient(async () => new Response('{}'));
const readUsage: (input: { address: string }) => Promise<UsageSummary> = injected['usage.read'];
const readMachineUsage: (input: MachineUsageSummaryInput) => Promise<MachineUsageSummary> =
  injected['usage.summary'];
const listAccounts = resident['account.list'];
const promptTier = classifyPromptTier(250_000);
const tokenSum = totalTokensOf(
  MachineUsageTokenTotalsSchema.parse({
    uncachedInputTokens: 100,
    cachedInputTokens: 200,
    cacheCreationTokens: 50,
    cacheCreation1hTokens: 20,
    outputTokens: 80,
    reasoningTokens: 30,
  }),
);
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
const sampleGrantOriginActor: AttributedActor = AttributedActorSchema.parse('human');
const sampleGrantOriginChannel: string = OriginTokenSchema.parse('desktop');
const sampleGrantOriginInput: GrantMessageOriginInput = { channels: [sampleGrantOriginChannel] };
const sampleGrantIssueInput: GrantIssueInput = {
  appId: 'sample-app',
  messageOrigin: sampleGrantOriginInput,
  sessionEnvironment: GrantSessionEnvironmentSchema.parse(['SESSION_API_KEY']),
};
const sampleEnvName: string = SessionEnvNameSchema.parse('SESSION_API_KEY');
const sampleEnvEntry: SessionEnvEntry = SessionEnvEntrySchema.parse({
  name: sampleEnvName,
  value: 'opaque-secret',
});
const sampleEnvInput: SessionEnvironmentInput = [sampleEnvEntry];
const sampleEnv: SessionEnvironment = SessionEnvironmentSchema.parse(sampleEnvInput);
const reservedEnvFlag: boolean = isReservedSessionEnvName('PATH');
type WakeRefusalCode = NonNullable<
  ReturnType<(typeof resident)['session.wake']['refusal']>
>['code'];
const wakeConflictRefusal: WakeRefusalCode = 'IDEMPOTENCY_CONFLICT';
const sampleGrantOrigin: GrantMessageOrigin = GrantMessageOriginSchema.parse({
  revision: 'grant-00000000-0000-4000-8000-000000000000',
  channels: [sampleGrantOriginChannel],
  actors: [sampleGrantOriginActor],
  ownerNotifications: false,
});
const forbiddenOwnerNotificationOrigin: GrantMessageOrigin = {
  revision: 'grant-00000000-0000-4000-8000-000000000000',
  channels: ['desktop'],
  actors: ['human'],
  // @ts-expect-error Grant messageOrigin forbids ownerNotifications: true in published types.
  ownerNotifications: true,
};

const sampleHoldKind: ChatHoldKind = ChatHoldKindSchema.parse('input-busy');
const sampleDeliveryHold: DeliveryHold = DeliveryHoldSchema.parse({
  messageId: '00000000-0000-4000-8000-000000000000',
  kind: sampleHoldKind,
  reason: 'composer occupied',
  since: '2026-01-01T00:00:00.000Z',
});
const sampleTurnErrorCode: NativeTurnErrorCode = NativeTurnErrorCodeSchema.parse('rate_limit');
// @ts-expect-error An unknown turn error code must be rejected by the published types.
const invalidTurnErrorCode: NativeTurnErrorCode = 'not_a_turn_error';
const sampleTurnError: NativeTurnError = NativeTurnErrorSchema.parse({
  code: sampleTurnErrorCode,
  message: 'Weekly limit reached',
});

export {
  AccountListResultSchema,
  AccountWatchSnapshotSchema,
  adoptEffect,
  adoptExternal,
  AttributedActorSchema,
  chatEffect,
  ChatHoldKindSchema,
  controlHostContract,
  createExternalStatusEncoder,
  currentExternalStatus,
  declaredSleepRefusal,
  DeliveryHoldSchema,
  discoverEffect,
  discoverExternal,
  ExternalAdoptReceiptSchema,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverResultSchema,
  ExternalDiscoverRowSchema,
  failure,
  FleetAnswerSchema,
  forbiddenOwnerNotificationOrigin,
  GrantMessageOriginInputSchema,
  GrantMessageOriginSchema,
  GrantSessionEnvironmentSchema,
  HostDoctorResultSchema,
  HostMacosAppBundleSchema,
  HostMacosDoctorSchema,
  HostMacosTmuxAgentSchema,
  inspectHost,
  invalidEffect,
  invalidTurnErrorCode,
  isNonRetryableControlFailure,
  isReservedSessionEnvName,
  listAccounts,
  LogPayloadSchema,
  MachineUsageSummaryInputSchema,
  MachineUsageSummarySchema,
  MonitoringSnapshotReadSchema,
  NativeContextUsageSchema,
  NativeTurnErrorCodeSchema,
  NativeTurnErrorSchema,
  OriginTokenSchema,
  PermissionModeSchema,
  profile,
  promptTier,
  readIdentity,
  readMachineUsage,
  readMonitoringStatus,
  readStatus,
  readUsage,
  reconcileUnknownDelivery,
  refusals,
  RuntimeSubagentSchema,
  sampleDeliveryHold,
  sampleEnv,
  sampleGrantIssueInput,
  sampleGrantOrigin,
  sampleSubagentContext,
  sampleSubagentStep,
  sampleTurnError,
  reservedEnvFlag,
  SessionChatRequestSchema,
  SessionChatResponseSchema,
  SessionEnvEntrySchema,
  SessionEnvironmentSchema,
  SessionEnvNameSchema,
  SessionMcpServerSchema,
  setSessionChat,
  stopEffect,
  tokenSum,
  unary,
  unknownRefusal,
  usageSummaryEffect,
  validUntil,
  version,
  wakeConflictRefusal,
  wakeOnlyRefusal,
  watchAccountsStream,
};
`;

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
 * proving Node + Bun imports and Bundler + NodeNext consumer types, and writing `client.sha256`.
 */
export async function packageClient(
  directory: string,
  options: { version?: string } = {},
): Promise<{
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
      version: targetVersion,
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
        [join(ROOT, 'package.json')]: JSON.stringify({ version: targetVersion }),
      },
      proof: {
        typecheck: [consumerProofPath],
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

    const expectedName = `stitchmux-client-${targetVersion}.tgz`;
    if (basename(built.tarball) !== expectedName) {
      throw new Error(`Unexpected client archive: ${built.tarball}`);
    }
    await writeFile(
      join(destination, 'client.sha256'),
      `${built.sha256}  ${basename(built.tarball)}\n`,
    );
    return {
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
        `usage: bun scripts/package-client.ts <output-directory> [--version <semver>]`,
      );
    }
  }
  if (!destination) {
    throw new Error('usage: bun scripts/package-client.ts <output-directory> [--version <semver>]');
  }
  console.log(
    JSON.stringify(await packageClient(destination, version !== undefined ? { version } : {})),
  );
}
