import type { SandboxPolicy } from '../runtime/sandboxSchema.ts';
import type { Session } from '../types.ts';
import { delegationRefused } from './refusal.ts';
import { verifyDelegatedSession } from './resolve.ts';

export interface DelegatedAntigravityOptions {
  readonly sandboxProfile: Extract<SandboxPolicy, 'workspace-readonly'>;
  readonly includeDefaultCustomizations: false;
}

/**
 * Immutable execution constraints for a delegated Antigravity managed-child session.
 *
 * ACP exposes only agent-initiated permission checks (`session/request_permission`), so honest
 * read-only confinement is enforced at the OS layer (`workspace-readonly` Seatbelt / Bubblewrap),
 * combined with `--include-default-customizations=false`, zero MCP servers, and auto-denial of
 * any permission escalation request.
 */
export function delegatedAntigravityOptions(
  session: Session,
): DelegatedAntigravityOptions | null {
  if (session.delegation === undefined) return null;
  verifyDelegatedSession(session);
  if (session.delegation.policy.access !== 'read-only') {
    delegationRefused('Antigravity delegation requires read-only access');
  }
  return {
    sandboxProfile: 'workspace-readonly',
    includeDefaultCustomizations: false,
  };
}
