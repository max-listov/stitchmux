import { z } from 'zod';
import { ProfileDirectorySchema, ProfileNameSchema } from '../../config/claudeProfileSchema.ts';
import { FleetAccountSchema } from '../../fleet/fleetSchema.ts';

/** Bounded payload and reader limits for `watchAccounts` NDJSON snapshots. */
export const ACCOUNT_WATCH_MAX_BYTES = 512 * 1024;
export const ACCOUNT_WATCH_MAX_READERS = 16;

export const AccountProviderSchema = z.enum(['claude', 'codex', 'antigravity']);
export type AccountProvider = z.infer<typeof AccountProviderSchema>;

export const AccountProblemSchema = z
  .object({
    machine: z.string(),
    profile: z.string(),
    provider: AccountProviderSchema,
    reason: z.string(),
  })
  .strict();
export type AccountProblem = z.infer<typeof AccountProblemSchema>;

export const AccountListInputSchema = z
  .object({
    provider: AccountProviderSchema.optional(),
  })
  .strict();
export type AccountListInput = z.input<typeof AccountListInputSchema>;

export const AccountListResultSchema = z
  .object({
    version: z.string(),
    machine: z.string(),
    observedAt: z.iso.datetime(),
    accounts: z.array(FleetAccountSchema),
    problems: z.array(AccountProblemSchema),
  })
  .strict();
export type AccountListResult = z.infer<typeof AccountListResultSchema>;

export const AccountProbeInputSchema = z
  .object({
    provider: AccountProviderSchema.optional(),
    profile: ProfileNameSchema.optional(),
    force: z.boolean().default(false),
  })
  .strict();
export type AccountProbeInput = z.input<typeof AccountProbeInputSchema>;

export const AccountProbeOutcomeSchema = z.union([
  z.strictObject({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('probed'),
    ok: z.literal(true),
  }),
  z.strictObject({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('probed'),
    ok: z.literal(false),
    error: z.string(),
  }),
  z.strictObject({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('skipped'),
    why: z.enum(['off', 'fresh', 'backing-off', 'auth-unavailable', 'unconfigured']),
  }),
]);
export type AccountProbeOutcome = z.infer<typeof AccountProbeOutcomeSchema>;

export const AccountProbeResultSchema = z
  .object({
    version: z.string(),
    machine: z.string(),
    observedAt: z.iso.datetime(),
    outcomes: z.array(AccountProbeOutcomeSchema),
    accounts: z.array(FleetAccountSchema),
    problems: z.array(AccountProblemSchema),
  })
  .strict();
export type AccountProbeResult = z.infer<typeof AccountProbeResultSchema>;

export const AccountWatchSnapshotSchema = z
  .object({
    protocol: z.literal(1),
    version: z.string(),
    machine: z.string(),
    generation: z.uuid(),
    sequence: z.number().int().nonnegative(),
    status: z.enum(['live', 'unavailable']),
    reason: z.string().nullable(),
    observedAt: z.iso.datetime(),
    accounts: z.array(FleetAccountSchema),
    problems: z.array(AccountProblemSchema),
  })
  .strict();
export type AccountWatchSnapshot = z.infer<typeof AccountWatchSnapshotSchema>;

export const HostModeSchema = z.enum(['system', 'plugin']);
export type HostMode = z.infer<typeof HostModeSchema>;

export const HostProviderBinaryNameSchema = z.enum([
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'tmux',
]);
export type HostProviderBinaryName = z.infer<typeof HostProviderBinaryNameSchema>;

export const HostBinaryCandidateSchema = z
  .object({
    path: z.string().min(1),
    resolvedPath: z.string().min(1),
    version: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type HostBinaryCandidate = z.infer<typeof HostBinaryCandidateSchema>;

export const HostProviderBinaryStatusSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    configuredPath: z.string().nullable(),
    exists: z.boolean(),
    executable: z.boolean(),
    version: z.string().nullable(),
    minVersion: z.string().nullable(),
    supported: z.boolean().nullable(),
    error: z.string().nullable(),
    candidates: z.array(HostBinaryCandidateSchema),
  })
  .strict();
export type HostProviderBinaryStatus = z.infer<typeof HostProviderBinaryStatusSchema>;

export const HostPathConflictSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    binaryName: z.string().min(1),
    configuredPath: z.string().nullable(),
    configuredVersion: z.string().nullable(),
    candidates: z.array(HostBinaryCandidateSchema).min(2),
    detail: z.string().min(1),
  })
  .strict();
export type HostPathConflict = z.infer<typeof HostPathConflictSchema>;

export const HostUnconfiguredReasonSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    code: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();
export type HostUnconfiguredReason = z.infer<typeof HostUnconfiguredReasonSchema>;

export const HostMacosAppBundleSchema = z
  .object({
    path: z.string().min(1),
    present: z.boolean(),
    valid: z.boolean(),
    bundleId: z.string().nullable(),
    displayName: z.string().nullable(),
    authority: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type HostMacosAppBundle = z.infer<typeof HostMacosAppBundleSchema>;

export const HostMacosTmuxAgentSchema = z
  .object({
    label: z.string().min(1),
    plistPresent: z.boolean(),
    state: z.enum(['active', 'inactive', 'unknown']),
    pid: z.number().int().positive().nullable(),
    serverPid: z.number().int().positive().nullable(),
    responsiblePid: z.number().int().positive().nullable(),
    responsibleMatchesApp: z.boolean().nullable(),
    responsibleRunsInstalledLauncher: z.boolean().nullable(),
    associatedBundleMatchesApp: z.boolean().nullable(),
    processTypeMatches: z.boolean().nullable(),
    loadedMatchesPlist: z.boolean().nullable(),
    staleLauncherAction: z.string().min(1).nullable(),
    staleLauncherDetail: z.string().min(1).nullable(),
  })
  .strict();
export type HostMacosTmuxAgent = z.infer<typeof HostMacosTmuxAgentSchema>;

export const HostMacosDoctorSchema = z
  .object({
    appBundle: HostMacosAppBundleSchema,
    tmuxAgent: HostMacosTmuxAgentSchema.nullable(),
  })
  .strict();
export type HostMacosDoctor = z.infer<typeof HostMacosDoctorSchema>;

export const HostDoctorInputSchema = z.object({}).strict();
export type HostDoctorInput = z.input<typeof HostDoctorInputSchema>;

export const HostDoctorResultSchema = z
  .object({
    version: z.string(),
    observedAt: z.iso.datetime(),
    machine: z.string(),
    mode: HostModeSchema,
    os: z.string(),
    configFile: z.string(),
    stateDir: z.string(),
    providers: z.array(HostProviderBinaryStatusSchema),
    pathConflicts: z.array(HostPathConflictSchema),
    unconfiguredReasons: z.array(HostUnconfiguredReasonSchema),
    macos: HostMacosDoctorSchema.nullable(),
  })
  .strict();
export type HostDoctorResult = z.infer<typeof HostDoctorResultSchema>;

export const ProfileAgentSchema = z.enum(['claude', 'codex', 'antigravity']);
export type ProfileAgent = z.infer<typeof ProfileAgentSchema>;

export const ProfileSourceSchema = z.enum(['default', 'machine', 'claude-multiprofile']);
export type ProfileSource = z.infer<typeof ProfileSourceSchema>;

export const ProfileStorageSchema = z.enum(['default', 'file']);
export type ProfileStorage = z.infer<typeof ProfileStorageSchema>;

export const ProfileEntrySchema = z
  .object({
    agent: ProfileAgentSchema,
    name: ProfileNameSchema,
    source: ProfileSourceSchema,
    storage: ProfileStorageSchema,
    directory: z.string().nullable(),
    directoryExists: z.boolean(),
    email: z.string().nullable(),
  })
  .strict();
export type ProfileEntry = z.infer<typeof ProfileEntrySchema>;

export const ProfileListInputSchema = z
  .object({
    agent: ProfileAgentSchema.optional(),
  })
  .strict();
export type ProfileListInput = z.input<typeof ProfileListInputSchema>;

export const ProfileListResultSchema = z
  .object({
    profiles: z.array(ProfileEntrySchema),
  })
  .strict();
export type ProfileListResult = z.infer<typeof ProfileListResultSchema>;

export const ProfileSelectorInputSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema.default('default'),
  })
  .strict();
export type ProfileSelectorInput = z.input<typeof ProfileSelectorInputSchema>;

export const ProfileDoctorResultSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    source: ProfileSourceSchema,
    storage: ProfileStorageSchema,
    directory: z.string().nullable(),
    directoryExists: z.boolean(),
    executable: z.string().nullable(),
    version: z.string().nullable(),
    minVersion: z.string().nullable(),
    loggedIn: z.boolean().nullable(),
    authMethod: z.string().nullable(),
    email: z.string().nullable(),
    ok: z.boolean(),
    error: z.string().nullable(),
  })
  .strict();
export type ProfileDoctorResult = z.infer<typeof ProfileDoctorResultSchema>;

export const ProfileCreateInputSchema = z
  .object({
    agent: z.enum(['claude', 'antigravity']),
    profile: ProfileNameSchema,
    directory: ProfileDirectorySchema.optional(),
  })
  .strict();
export type ProfileCreateInput = z.input<typeof ProfileCreateInputSchema>;

export const ProfileCreateResultSchema = z
  .object({
    profile: ProfileEntrySchema,
    createdDirectory: z.boolean(),
    configFile: z.string(),
  })
  .strict();
export type ProfileCreateResult = z.infer<typeof ProfileCreateResultSchema>;

export const ProfileAuthStatusResultSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    directory: z.string().nullable(),
    loggedIn: z.boolean().nullable(),
    authMethod: z.string().nullable(),
    email: z.string().nullable(),
    subscription: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type ProfileAuthStatusResult = z.infer<typeof ProfileAuthStatusResultSchema>;

export const ProfileAuthStartInputSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema.default('default'),
    openBrowser: z.boolean().default(true),
  })
  .strict();
export type ProfileAuthStartInput = z.input<typeof ProfileAuthStartInputSchema>;

export const ProfileAuthStartResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('already-authenticated'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    email: z.string().nullable(),
    authMethod: z.string().nullable(),
  }),
  z.strictObject({
    outcome: z.literal('browser-opened'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    verificationUrl: z.string().nullable(),
    command: z.array(z.string()).min(1),
    detail: z.string(),
  }),
  z.strictObject({
    outcome: z.literal('device-code'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    verificationUrl: z.string(),
    userCode: z.string(),
    detail: z.string(),
  }),
  z.strictObject({
    outcome: z.literal('external-command-required'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    command: z.array(z.string()).min(1),
    env: z.record(z.string(), z.string()),
    verificationUrl: z.string().nullable(),
    reason: z.string(),
  }),
  z.strictObject({
    outcome: z.literal('unsupported'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    reason: z.string(),
  }),
]);
export type ProfileAuthStartResult = z.infer<typeof ProfileAuthStartResultSchema>;

export const ProfileSetProviderBinInputSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    path: ProfileDirectorySchema.nullable(),
  })
  .strict();
export type ProfileSetProviderBinInput = z.input<typeof ProfileSetProviderBinInputSchema>;

export const ProfileSetProviderBinResultSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    configKey: z.enum(['claudeBin', 'codexBin', 'antigravityBin', 'opencodeBin', 'tmuxBin']),
    path: z.string().nullable(),
    version: z.string().nullable(),
    configFile: z.string(),
  })
  .strict();
export type ProfileSetProviderBinResult = z.infer<typeof ProfileSetProviderBinResultSchema>;
