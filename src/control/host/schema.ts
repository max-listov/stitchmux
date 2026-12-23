import { z } from 'zod';
import {
  ProfileDirectorySchema,
  ProfileLabelSchema,
  ProfileNameSchema,
} from '../../config/claudeProfileSchema.ts';
import { FleetAccountSchema } from '../../fleet/fleetSchema.ts';

/** Bounded payload and reader limits for `watchAccounts` NDJSON snapshots. */
export const ACCOUNT_WATCH_MAX_BYTES = 512 * 1024;
export const ACCOUNT_WATCH_MAX_READERS = 16;

export const AccountProviderSchema = z.enum(['claude', 'codex', 'antigravity']);
export type AccountProvider = z.infer<typeof AccountProviderSchema>;

export const AccountProblemSchema = z.object({
  machine: z.string(),
  profile: z.string(),
  provider: AccountProviderSchema,
  reason: z.string(),
});
export type AccountProblem = z.infer<typeof AccountProblemSchema>;

export const AccountListInputSchema = z
  .object({
    provider: AccountProviderSchema.optional(),
  })
  .strict();
export type AccountListInput = z.input<typeof AccountListInputSchema>;

export const AccountListResultSchema = z.object({
  version: z.string(),
  machine: z.string(),
  observedAt: z.iso.datetime(),
  accounts: z.array(FleetAccountSchema),
  problems: z.array(AccountProblemSchema),
});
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
  z.object({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('probed'),
    ok: z.literal(true),
  }),
  z.object({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('probed'),
    ok: z.literal(false),
    error: z.string(),
  }),
  z.object({
    key: z.string(),
    provider: AccountProviderSchema,
    profile: z.string(),
    action: z.literal('skipped'),
    why: z.enum(['off', 'fresh', 'backing-off', 'auth-unavailable', 'unconfigured']),
  }),
]);
export type AccountProbeOutcome = z.infer<typeof AccountProbeOutcomeSchema>;

export const AccountProbeResultSchema = z.object({
  version: z.string(),
  machine: z.string(),
  observedAt: z.iso.datetime(),
  outcomes: z.array(AccountProbeOutcomeSchema),
  accounts: z.array(FleetAccountSchema),
  problems: z.array(AccountProblemSchema),
});
export type AccountProbeResult = z.infer<typeof AccountProbeResultSchema>;

export const AccountWatchSnapshotSchema = z.object({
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
});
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

export const HostBinaryCandidateSchema = z.object({
  path: z.string().min(1),
  resolvedPath: z.string().min(1),
  version: z.string().nullable(),
  error: z.string().nullable(),
});
export type HostBinaryCandidate = z.infer<typeof HostBinaryCandidateSchema>;

export const HostProviderBinaryStatusSchema = z.object({
  provider: HostProviderBinaryNameSchema,
  configuredPath: z.string().nullable(),
  exists: z.boolean(),
  executable: z.boolean(),
  version: z.string().nullable(),
  minVersion: z.string().nullable(),
  supported: z.boolean().nullable(),
  error: z.string().nullable(),
  candidates: z.array(HostBinaryCandidateSchema),
});
export type HostProviderBinaryStatus = z.infer<typeof HostProviderBinaryStatusSchema>;

export const HostPathConflictSchema = z.object({
  provider: HostProviderBinaryNameSchema,
  binaryName: z.string().min(1),
  configuredPath: z.string().nullable(),
  configuredVersion: z.string().nullable(),
  candidates: z.array(HostBinaryCandidateSchema).min(2),
  detail: z.string().min(1),
});
export type HostPathConflict = z.infer<typeof HostPathConflictSchema>;

export const HostUnconfiguredReasonSchema = z.object({
  provider: HostProviderBinaryNameSchema,
  code: z.string().min(1),
  reason: z.string().min(1),
});
export type HostUnconfiguredReason = z.infer<typeof HostUnconfiguredReasonSchema>;

export const HostMacosAppBundleSchema = z.object({
  path: z.string().min(1),
  present: z.boolean(),
  valid: z.boolean(),
  bundleId: z.string().nullable(),
  displayName: z.string().nullable(),
  authority: z.string().nullable(),
  error: z.string().nullable(),
});
export type HostMacosAppBundle = z.infer<typeof HostMacosAppBundleSchema>;

export const HostMacosTmuxAgentSchema = z.object({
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
});
export type HostMacosTmuxAgent = z.infer<typeof HostMacosTmuxAgentSchema>;

export const HostMacosDoctorSchema = z.object({
  appBundle: HostMacosAppBundleSchema,
  tmuxAgent: HostMacosTmuxAgentSchema.nullable(),
});
export type HostMacosDoctor = z.infer<typeof HostMacosDoctorSchema>;

export const HostDoctorInputSchema = z.object({}).strict();
export type HostDoctorInput = z.input<typeof HostDoctorInputSchema>;

export const HostDoctorResultSchema = z.object({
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
});
export type HostDoctorResult = z.infer<typeof HostDoctorResultSchema>;

export const ProfileAgentSchema = z.enum(['claude', 'codex', 'antigravity']);
export type ProfileAgent = z.infer<typeof ProfileAgentSchema>;

/** `default` is the login the agent uses by itself, `machine` a directory the machine lists. A daemon of
 *  0.110.0 or older may still answer with the last value. */
export const ProfileSourceSchema = z.enum(['default', 'machine', 'claude-multiprofile']);
export type ProfileSource = z.infer<typeof ProfileSourceSchema>;

export const ProfileStorageSchema = z.enum(['default', 'file']);
export type ProfileStorage = z.infer<typeof ProfileStorageSchema>;

export const ProfileEntrySchema = z.object({
  agent: ProfileAgentSchema,
  name: ProfileNameSchema,
  source: ProfileSourceSchema,
  storage: ProfileStorageSchema,
  directory: z.string().nullable(),
  directoryExists: z.boolean(),
  email: z.string().nullable(),
  /** How the profile is shown: a label given to it, else its account without the mail server. */
  label: z.string().nullable().optional(),
  /** The label was given by a person, and is not the account. */
  ownLabel: z.boolean().optional(),
});
export type ProfileEntry = z.infer<typeof ProfileEntrySchema>;

export const ProfileListInputSchema = z
  .object({
    agent: ProfileAgentSchema.optional(),
  })
  .strict();
export type ProfileListInput = z.input<typeof ProfileListInputSchema>;

export const ProfileListResultSchema = z.object({
  profiles: z.array(ProfileEntrySchema),
});
export type ProfileListResult = z.infer<typeof ProfileListResultSchema>;

export const ProfileSelectorInputSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema.default('default'),
  })
  .strict();
export type ProfileSelectorInput = z.input<typeof ProfileSelectorInputSchema>;

export const ProfileDoctorResultSchema = z.object({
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
});
export type ProfileDoctorResult = z.infer<typeof ProfileDoctorResultSchema>;

export const ProfileCreateInputSchema = z
  .object({
    agent: z.enum(['claude', 'antigravity']),
    profile: ProfileNameSchema,
    directory: ProfileDirectorySchema.optional(),
  })
  .strict();
export type ProfileCreateInput = z.input<typeof ProfileCreateInputSchema>;

export const ProfileCreateResultSchema = z.object({
  profile: ProfileEntrySchema,
  createdDirectory: z.boolean(),
  configFile: z.string(),
});
export type ProfileCreateResult = z.infer<typeof ProfileCreateResultSchema>;

/** What a Claude profile is called. `label: null` shows its account again. */
export const ProfileUpdateInputSchema = z
  .object({
    profile: ProfileNameSchema,
    name: ProfileNameSchema.optional(),
    label: ProfileLabelSchema.nullable().optional(),
  })
  .strict()
  .refine((input) => input.name !== undefined || input.label !== undefined, {
    message: 'Give a name, a label or both',
  });
export type ProfileUpdateInput = z.input<typeof ProfileUpdateInputSchema>;

export const AccountPriceInputSchema = z
  .object({
    /** The account's id, `<provider>:<label>`, as `account.list` and `fleet.list` give it. */
    account: z.string().min(1).max(320),
    /** US dollars a month; null forgets what was said, and the plan's own price counts again. */
    monthlyUsd: z.number().nonnegative().max(100_000).nullable(),
  })
  .strict();
export type AccountPriceInput = z.input<typeof AccountPriceInputSchema>;

export const AccountPriceResultSchema = z.object({
  account: z.string(),
  monthlyUsd: z.number().nonnegative().nullable(),
});
export type AccountPriceResult = z.infer<typeof AccountPriceResultSchema>;

export const ProfileUpdateResultSchema = z.object({
  profile: ProfileEntrySchema,
  configFile: z.string(),
});
export type ProfileUpdateResult = z.infer<typeof ProfileUpdateResultSchema>;

export const ProfileAuthStatusResultSchema = z.object({
  agent: ProfileAgentSchema,
  profile: ProfileNameSchema,
  directory: z.string().nullable(),
  loggedIn: z.boolean().nullable(),
  authMethod: z.string().nullable(),
  email: z.string().nullable(),
  subscription: z.string().nullable(),
  error: z.string().nullable(),
});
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
  z.object({
    outcome: z.literal('already-authenticated'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    email: z.string().nullable(),
    authMethod: z.string().nullable(),
  }),
  z.object({
    outcome: z.literal('browser-opened'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    verificationUrl: z.string().nullable(),
    command: z.array(z.string()).min(1),
    detail: z.string(),
  }),
  z.object({
    outcome: z.literal('device-code'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    verificationUrl: z.string(),
    userCode: z.string(),
    detail: z.string(),
  }),
  z.object({
    outcome: z.literal('code-entry'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    flowId: z.string().min(1),
    authorizationUrl: z.url(),
    expiresAt: z.iso.datetime(),
    detail: z.string(),
  }),
  z.object({
    outcome: z.literal('external-command-required'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    command: z.array(z.string()).min(1),
    env: z.record(z.string(), z.string()),
    verificationUrl: z.string().nullable(),
    reason: z.string(),
  }),
  z.object({
    outcome: z.literal('unsupported'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    reason: z.string(),
  }),
]);
export type ProfileAuthStartResult = z.infer<typeof ProfileAuthStartResultSchema>;

export const ProfileAuthRespondInputSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema.default('default'),
    flowId: z.string().min(1).max(128),
    codeOrUrl: z.string().min(1).max(4096),
  })
  .strict();
export type ProfileAuthRespondInput = z.input<typeof ProfileAuthRespondInputSchema>;

export const ProfileAuthRespondResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('authenticated'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    email: z.string().nullable(),
    authMethod: z.string().nullable(),
    detail: z.string(),
  }),
  z.object({
    outcome: z.literal('failed'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    reason: z.string(),
  }),
]);
export type ProfileAuthRespondResult = z.infer<typeof ProfileAuthRespondResultSchema>;

export const ProfileAuthLogoutInputSchema = z
  .object({
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema.default('default'),
  })
  .strict();
export type ProfileAuthLogoutInput = z.input<typeof ProfileAuthLogoutInputSchema>;

export const ProfileAuthLogoutResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('logged-out'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    detail: z.string(),
  }),
  z.object({
    outcome: z.literal('unsupported'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    reason: z.string(),
  }),
  z.object({
    outcome: z.literal('failed'),
    agent: ProfileAgentSchema,
    profile: ProfileNameSchema,
    reason: z.string(),
  }),
]);
export type ProfileAuthLogoutResult = z.infer<typeof ProfileAuthLogoutResultSchema>;

export const ProfileSetProviderBinInputSchema = z
  .object({
    provider: HostProviderBinaryNameSchema,
    path: ProfileDirectorySchema.nullable(),
  })
  .strict();
export type ProfileSetProviderBinInput = z.input<typeof ProfileSetProviderBinInputSchema>;

export const ProfileSetProviderBinResultSchema = z.object({
  provider: HostProviderBinaryNameSchema,
  configKey: z.enum([
    'claudeBin',
    'codexBin',
    'antigravityBin',
    'opencodeBin',
    'tmuxBin',
  ]),
  path: z.string().nullable(),
  version: z.string().nullable(),
  configFile: z.string(),
});
export type ProfileSetProviderBinResult = z.infer<
  typeof ProfileSetProviderBinResultSchema
>;
