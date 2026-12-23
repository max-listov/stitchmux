import {
  sessionProfileDirectory,
  sessionProfileName,
  unlistedProfileName,
} from '../session/profileName.ts';
import type { MachineConfig, Session } from '../types.ts';
import type { MonitoringProfile } from './schema.ts';

/**
 * The provider profile a monitoring row names. Only a name leaves here, the last component of a
 * directory the machine does not list, and never the directory itself or an account digest.
 */
export function monitoringProfile(m: MachineConfig, s: Session): MonitoringProfile {
  const directory = sessionProfileDirectory(m, s);
  const name = sessionProfileName(m, s);
  if (directory === null) return { name: name ?? 'default', source: 'default' };
  return { name: name ?? unlistedProfileName(directory), source: 'machine' };
}
