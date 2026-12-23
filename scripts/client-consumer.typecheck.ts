// StitchKit checks this file against the installed package under Bundler and NodeNext.
import {
  AccountListResultSchema,
  AccountWatchSnapshotSchema,
  type AttributedActor,
  AttributedActorSchema,
  type ChatHoldKind,
  ChatHoldKindSchema,
  type ControlUnaryClient,
  classifyControlFailure,
  classifyPromptTier,
  controlContract,
  controlHostContract,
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
  type ExternalStatusSnapshotSchema,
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
  type RuntimeSubagent,
  RuntimeSubagentActiveStepSchema,
  RuntimeSubagentContextSchema,
  RuntimeSubagentSchema,
  reconcileUnknownDelivery,
  refusals,
  SessionChatRequestSchema,
  SessionChatResponseSchema,
  type SessionEnvEntry,
  SessionEnvEntrySchema,
  type SessionEnvironment,
  type SessionEnvironmentInput,
  SessionEnvironmentSchema,
  SessionEnvNameSchema,
  SessionMcpServerSchema,
  sampleExternalClock,
  totalTokensOf,
  type UsageSummary,
} from '@stitchmux/client';
import {
  MonitoringSnapshotReadSchema,
  readMonitoringStatus,
} from '@stitchmux/client/monitoring';
import nativeStream from '@stitchmux/client/native-stream.json' with { type: 'json' };
import packageManifest from '@stitchmux/client/package.json' with { type: 'json' };
import { createControlClient } from '@stitchmux/client/socket';

const resident = createControlClient({
  socket: '/unused-consumer-test.sock',
  grantToken: 'smg_test',
});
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
const discoverEffect: OperationEffect =
  controlContract.endpoints['external.discover'].effect;
const chatEffect: OperationEffect = controlContract.endpoints['session.chat'].effect;
const usageSummaryEffect: OperationEffect =
  controlContract.endpoints['usage.summary'].effect;
// @ts-expect-error An unknown operation effect must be rejected by the published types.
const invalidEffect: OperationEffect = 'not-a-control-effect';

const injected = createInjectedControlClient(async () => new Response('{}'), {
  grantToken: 'smg_injected_test',
});
const unary: ControlUnaryClient = createUnaryControlClient(
  async () => new Response('{}'),
);
const readUsage: (input: { address: string }) => Promise<UsageSummary> =
  injected['usage.read'];
const readMachineUsage: (
  input: MachineUsageSummaryInput,
) => Promise<MachineUsageSummary> = injected['usage.summary'];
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
const sampleSubagentContext: RuntimeSubagent['context'] =
  RuntimeSubagentContextSchema.parse({
    usedTokens: 120_000,
    limitTokens: 1_048_576,
  });
const sampleSubagentStep: RuntimeSubagent['activeStep'] =
  RuntimeSubagentActiveStepSchema.parse({
    kind: 'tool',
    toolName: 'read_file',
    summary: 'src/index.ts',
  });
const sampleGrantOriginActor: AttributedActor = AttributedActorSchema.parse('human');
const sampleGrantOriginChannel: string = OriginTokenSchema.parse('desktop');
const sampleGrantOriginInput: GrantMessageOriginInput = {
  channels: [sampleGrantOriginChannel],
};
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
const sampleTurnErrorCode: NativeTurnErrorCode =
  NativeTurnErrorCodeSchema.parse('rate_limit');
// @ts-expect-error An unknown turn error code must be rejected by the published types.
const invalidTurnErrorCode: NativeTurnErrorCode = 'not_a_turn_error';
const sampleTurnError: NativeTurnError = NativeTurnErrorSchema.parse({
  code: sampleTurnErrorCode,
  message: 'Weekly limit reached',
});

export {
  AccountListResultSchema,
  AccountWatchSnapshotSchema,
  AttributedActorSchema,
  adoptEffect,
  adoptExternal,
  ChatHoldKindSchema,
  chatEffect,
  controlHostContract,
  createExternalStatusEncoder,
  currentExternalStatus,
  DeliveryHoldSchema,
  declaredSleepRefusal,
  discoverEffect,
  discoverExternal,
  ExternalAdoptReceiptSchema,
  ExternalAdoptRequestSchema,
  ExternalDiscoverRequestSchema,
  ExternalDiscoverResultSchema,
  ExternalDiscoverRowSchema,
  FleetAnswerSchema,
  failure,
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
  LogPayloadSchema,
  listAccounts,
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
  RuntimeSubagentSchema,
  readIdentity,
  readMachineUsage,
  readMonitoringStatus,
  readStatus,
  readUsage,
  reconcileUnknownDelivery,
  refusals,
  reservedEnvFlag,
  SessionChatRequestSchema,
  SessionChatResponseSchema,
  SessionEnvEntrySchema,
  SessionEnvironmentSchema,
  SessionEnvNameSchema,
  SessionMcpServerSchema,
  sampleDeliveryHold,
  sampleEnv,
  sampleGrantIssueInput,
  sampleGrantOrigin,
  sampleSubagentContext,
  sampleSubagentStep,
  sampleTurnError,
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
