import { antigravityLaunchOptions } from '../agent/antigravity/namedProfiles.ts';
import { antigravityAcpArgs, antigravityBin } from '../agent/antigravity/preflight.ts';
import type { AgentProvider } from '../agent/index.ts';
import { IDENTITY_ENV_KEYS, pinIdentity } from '../agent/launch/identityEnv.ts';
import { sessionEnvRecipe } from '../agent/launch/sessionEnv.ts';
import { preflightOpenCode } from '../agent/opencode/server.ts';
import { isAntigravityProfileBinding } from '../config/antigravityProfileSchema.ts';
import { delegatedAntigravityOptions } from '../delegation/antigravity.ts';
import { processEnv } from '../env.ts';
import { mergeStricterSandboxPolicy } from './sandboxSchema.ts';

/** Native runtimes have no JSONL/pane parser. Their observations use the prepared native feed. */
export function nativeProvider(
  id: 'opencode' | 'custom' | 'claude' | 'antigravity',
): AgentProvider {
  return {
    id,
    preflight: id === 'opencode' ? preflightOpenCode : () => undefined,
    buildArgv: (s, m) => {
      if (id === 'custom') return ['stitchkit/agent-runtime/harness'];
      // Deliberately fictional but STABLE, like the Custom runtime's: the launch stamp compares
      // argv across restarts, and a native mode whose stamp drifts would demand restarts for
      // changes its runtime cannot act on. The real process is the stitchmux-owned SDK bridge.
      if (id === 'claude') return ['stitchmux/claude-native-bridge'];
      if (id === 'antigravity') {
        const bin = antigravityBin(m);
        if (!bin) throw new Error('Antigravity CLI (agy) is not configured on this host');
        const binding = isAntigravityProfileBinding(s.profile) ? s.profile : undefined;
        const launch = antigravityLaunchOptions(m, binding);
        const delegated = delegatedAntigravityOptions(s);
        const sandboxProfile = mergeStricterSandboxPolicy(
          s.sandbox,
          delegated?.sandboxProfile,
        );
        return [
          bin,
          ...antigravityAcpArgs(launch.dirFlags, {
            sandbox: sandboxProfile !== undefined || delegated !== null,
            ...(delegated === null
              ? {}
              : { includeDefaultCustomizations: delegated.includeDefaultCustomizations }),
          }),
        ];
      }
      if (id !== 'opencode' || m.opencodeBin === undefined)
        throw new Error('Native executable is unavailable');
      return [
        m.opencodeBin,
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        '<owned-ephemeral>',
      ];
    },
    launchEnv: (m, s) =>
      pinIdentity(sessionEnvRecipe(s, processEnv, processEnv.NODE_ENV).env, m, s),
    launchEnvKeys: () => [
      ...IDENTITY_ENV_KEYS,
      'OPENCODE_SERVER_USERNAME',
      'OPENCODE_SERVER_PASSWORD',
    ],
    launchInputs: () => [],
    historyFile: () => null,
    parse: () => {
      throw new Error('Native runtime history requires the structured control feed');
    },
    usedTokens: () => null,
    lastModel: () => null,
    scanPane: () => ({
      ready: false,
      state: 'indeterminate',
      atPrompt: null,
      contextLabel: '-',
      context: {
        text: null,
        usedTokens: null,
        limitTokens: null,
        percent: null,
        rawLimitTokens: null,
        window: null,
      },
    }),
  };
}
