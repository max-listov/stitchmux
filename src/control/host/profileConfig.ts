import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { z } from 'zod';
import {
  antigravityProfileDataDir,
  namedAntigravityProfiles,
} from '../../agent/antigravity/namedProfiles.ts';
import {
  ANTIGRAVITY_MIN_VERSION,
  antigravityDataDir,
} from '../../agent/antigravity/preflight.ts';
import { classifyOpenCodeVersion } from '../../agent/opencode/version.ts';
import { claudeProfileEntries } from '../../config/claudeProfileSchema.ts';
import { machineConfigPath } from '../../config/location.ts';
import { MachineConfigSchema } from '../../config/machineSchema.ts';
import { privateRuntimeDirectory } from '../../runtime/store.ts';
import type { MachineConfig } from '../../types.ts';
import { atomicWrite } from '../../util/atomic.ts';
import { HOME } from '../../util/home.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../../util/lock.ts';
import { isJsonObject } from '../../util/record.ts';
import { compareSemver } from '../../util/version.ts';
import { refusals } from '../schema/refusals.ts';
import { probeProviderBinaryVersion } from './doctor.ts';
import {
  type AccountPriceInput,
  AccountPriceInputSchema,
  type AccountPriceResult,
  AccountPriceResultSchema,
  type HostProviderBinaryName,
  type ProfileSetProviderBinInput,
  ProfileSetProviderBinInputSchema,
  type ProfileSetProviderBinResult,
  ProfileSetProviderBinResultSchema,
} from './schema.ts';

const MachinePatchSchema = MachineConfigSchema.partial();

type ProviderBinConfigKey =
  'claudeBin' | 'codexBin' | 'antigravityBin' | 'opencodeBin' | 'tmuxBin';

const PROVIDER_CONFIG_KEYS: Record<HostProviderBinaryName, ProviderBinConfigKey> = {
  claude: 'claudeBin',
  codex: 'codexBin',
  antigravity: 'antigravityBin',
  opencode: 'opencodeBin',
  tmux: 'tmuxBin',
};

const clearedProviderKeys = new Map<string, Set<ProviderBinConfigKey>>();

export function canonicalProfilePath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function existingProfileDirectories(m: MachineConfig): Set<string> {
  const dirs = new Set<string>([
    canonicalProfilePath(join(HOME, '.claude')),
    canonicalProfilePath(antigravityDataDir(m)),
    canonicalProfilePath(join(HOME, '.gemini', 'antigravity-cli')),
  ]);
  for (const { directory } of claudeProfileEntries(m)) {
    if (directory !== null) dirs.add(canonicalProfilePath(directory));
  }
  for (const p of namedAntigravityProfiles(m)) {
    dirs.add(canonicalProfilePath(antigravityProfileDataDir(m, p)));
  }
  return dirs;
}

function readMachineConfigOverlay(): z.output<typeof MachinePatchSchema> | null {
  const path = machineConfigPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = MachinePatchSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.data ?? null;
  } catch {
    return null;
  }
}

/**
 * Effective machine config reflecting live `machine.json` profile and provider-binary updates
 * (including explicit `null` clears) even when the control server runs with a static config supplier.
 */
export function effectiveMachineConfig(
  m: MachineConfig,
  currentMachine: () => MachineConfig = () => m,
): MachineConfig {
  const base = currentMachine();
  const overlay = readMachineConfigOverlay();
  if (overlay === null) return base;
  const cleared = clearedProviderKeys.get(machineConfigPath());
  const next: MachineConfig = {
    ...base,
    ...(overlay.claudeBin !== undefined ? { claudeBin: overlay.claudeBin } : {}),
    ...(overlay.codexBin !== undefined ? { codexBin: overlay.codexBin } : {}),
    ...(overlay.antigravityBin !== undefined
      ? { antigravityBin: overlay.antigravityBin }
      : {}),
    ...(overlay.opencodeBin !== undefined ? { opencodeBin: overlay.opencodeBin } : {}),
    ...(overlay.tmuxBin !== undefined ? { tmuxBin: overlay.tmuxBin } : {}),
    ...(overlay.claudeProfiles !== undefined
      ? { claudeProfiles: overlay.claudeProfiles }
      : {}),
    ...(overlay.planPrices !== undefined ? { planPrices: overlay.planPrices } : {}),
    ...(overlay.antigravityProfiles !== undefined
      ? { antigravityProfiles: overlay.antigravityProfiles }
      : {}),
  };
  if (cleared !== undefined) {
    for (const key of cleared) {
      if (overlay[key] === undefined) delete next[key];
    }
  }
  return next;
}

export async function updateMachineConfigFile(
  m: Pick<MachineConfig, 'stateDir'>,
  mutate: (draft: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<string> {
  const configFile = machineConfigPath();
  const lockPath = join(m.stateDir, 'control', 'machine-config.lock');
  privateRuntimeDirectory(dirname(lockPath));
  return withLock(
    lockPath,
    async () => {
      let current: Record<string, unknown> = {};
      if (existsSync(configFile)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(configFile, 'utf8'));
          if (!isJsonObject(parsed)) {
            throw new Error('machine.json must be a JSON object');
          }
          current = { ...parsed };
        } catch (error) {
          throw refusals.errors.CORRUPT_STATE({
            message: `Cannot read machine config: ${error instanceof Error ? error.message : 'invalid JSON'}`,
          });
        }
      }
      mutate(current);
      const validated = MachinePatchSchema.safeParse(current);
      if (!validated.success) {
        throw refusals.errors.INVALID_INPUT({
          message: `Updated machine config failed validation: ${validated.error.issues[0]?.message ?? 'invalid config'}`,
        });
      }
      mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 });
      await atomicWrite(configFile, `${JSON.stringify(current, null, 2)}\n`, 0o600);
      return configFile;
    },
    'machine config',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

/** Say what an account's subscription costs a month, or forget what was said (`null`). */
export async function setAccountPrice(
  m: Pick<MachineConfig, 'stateDir'>,
  rawInput: AccountPriceInput,
  signal?: AbortSignal,
): Promise<AccountPriceResult> {
  const { account, monthlyUsd } = AccountPriceInputSchema.parse(rawInput);
  await updateMachineConfigFile(
    m,
    (draft) => {
      const prices = MachinePatchSchema.shape.planPrices.safeParse(draft.planPrices);
      if (!prices.success)
        throw refusals.errors.CORRUPT_STATE({
          message: 'planPrices in machine.json is invalid',
        });
      const { [account]: _before, ...others } = prices.data ?? {};
      draft.planPrices =
        monthlyUsd === null ? others : { ...others, [account]: monthlyUsd };
    },
    signal,
  );
  return AccountPriceResultSchema.parse({ account, monthlyUsd });
}

/** Safely validate and persist a provider binary path into `machine.json` without manual editing. */
export async function setHostProviderBin(
  m: MachineConfig,
  rawInput: ProfileSetProviderBinInput,
  signal?: AbortSignal,
): Promise<ProfileSetProviderBinResult> {
  const input = ProfileSetProviderBinInputSchema.parse(rawInput);
  const configKey = PROVIDER_CONFIG_KEYS[input.provider];
  let version: string | null = null;

  if (input.path !== null) {
    if (!existsSync(input.path)) {
      throw refusals.errors.INVALID_INPUT({
        message: `Provider binary does not exist: ${input.path}`,
      });
    }
    let isFile = false;
    try {
      isFile = statSync(input.path).isFile();
      if (isFile) accessSync(input.path, constants.X_OK);
    } catch {
      throw refusals.errors.INVALID_INPUT({
        message: `Provider binary is not executable: ${input.path}`,
      });
    }
    if (!isFile) {
      throw refusals.errors.INVALID_INPUT({
        message: `Provider binary path is not a file: ${input.path}`,
      });
    }
    const probed = await probeProviderBinaryVersion(input.provider, input.path, signal);
    if (input.provider === 'antigravity') {
      if (probed.version === null) {
        throw refusals.errors.INVALID_INPUT({
          message: `Antigravity binary failed version check: ${probed.error ?? 'unreadable output'}`,
        });
      }
      if (compareSemver(probed.version, ANTIGRAVITY_MIN_VERSION) < 0) {
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Antigravity requires agy ${ANTIGRAVITY_MIN_VERSION} or newer (found ${probed.version})`,
        });
      }
    }
    if (input.provider === 'opencode') {
      if (probed.version === null) {
        throw refusals.errors.INVALID_INPUT({
          message: `OpenCode binary failed version check: ${probed.error ?? 'unreadable output'}`,
        });
      }
      const check = classifyOpenCodeVersion(probed.version);
      if (!check.ok) {
        throw refusals.errors.PRECONDITION_FAILED({
          message: check.message,
        });
      }
    }
    version = probed.version;
  }

  const configFile = await updateMachineConfigFile(
    m,
    (draft) => {
      if (input.path === null) delete draft[configKey];
      else draft[configKey] = input.path;
    },
    signal,
  );
  let cleared = clearedProviderKeys.get(configFile);
  if (input.path === null) {
    if (cleared === undefined) {
      cleared = new Set();
      clearedProviderKeys.set(configFile, cleared);
    }
    cleared.add(configKey);
  } else {
    cleared?.delete(configKey);
  }

  return ProfileSetProviderBinResultSchema.parse({
    provider: input.provider,
    configKey,
    path: input.path,
    version,
    configFile,
  });
}
