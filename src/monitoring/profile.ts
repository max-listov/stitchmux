import { basename } from 'node:path';
import { claudeProfile } from '../agent/claude/profileRoot.ts';
import type { MachineConfig, Session } from '../types.ts';
import type { MonitoringProfile } from './schema.ts';

const DEFAULT: MonitoringProfile = { name: 'default', source: 'default' };

/**
 * The provider profile a monitoring row names: the session's declared binding, else the
 * `CLAUDE_CONFIG_DIR` its env file declares (`claudeProfile`, the same answer the launch applies),
 * else the default login. Only a name leaves here — for an env-file profile the last component of
 * its directory — never the directory itself or an account digest.
 */
export function monitoringProfile(
  m: Pick<MachineConfig, 'projectsDir'>,
  s: Pick<Session, 'agent' | 'dir' | 'envFile' | 'profile'>,
): MonitoringProfile {
  if (s.profile !== undefined) return { name: s.profile.name, source: s.profile.source };
  if (s.agent !== 'claude') return DEFAULT;
  const dir = claudeProfile(s, m).configDir;
  if (dir === null) return DEFAULT;
  const name = basename(dir).replace(/^\.+/, '').slice(0, 128);
  return { name: name === '' ? 'env-file' : name, source: 'env-file' };
}
