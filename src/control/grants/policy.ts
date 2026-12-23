import { lstatSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { keptProfileName, STOCK_PROFILE } from '../../config/claudeProfileSchema.ts';
import type { SessionEnvironment } from '../../runtime/envOverlaySchema.ts';
import type {
  SandboxPolicy,
  SessionResourceLimits,
} from '../../runtime/sandboxSchema.ts';
import { loadSessions } from '../../session/registry.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../../types.ts';
import { controlContract } from '../schema/contract.ts';
import {
  CONTROL_MAX_BYTES,
  type ControlSnapshot,
  ControlSnapshotSchema,
} from '../schema/core.ts';
import { controlEventsContract } from '../schema/eventsContract.ts';
import { refusals } from '../schema/refusals.ts';
import { controlHostContract } from './hostContract.ts';
import type { AppGrantRecord } from './schema.ts';
import { findActiveAppGrantById, HOST_ADMIN_ONLY_OPERATIONS } from './store.ts';

/** Require an active App Grant record for an `app-grant` principal; fail closed on revocation. */
export function requireActiveAppGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal,
): AppGrantRecord | null {
  if (principal.kind !== 'app-grant') return null;
  const grant = findActiveAppGrantById(m, principal.grantId);
  if (grant === null)
    throw refusals.errors.UNAUTHORIZED({ message: 'App grant is revoked or expired' });
  return grant;
}

/** Operations allowed for an unauthenticated/owner local caller vs an App Grant caller. */
export function assertHostAdminPrincipal(principal: ChatPrincipal): void {
  if (principal.kind === 'service' && principal.transport === 'local') return;
  throw refusals.errors.FORBIDDEN({
    message: 'Host administration requires local owner IPC without a scoped App Grant',
  });
}

/** Centralized operation allowlist check executed in `hooks.authorize` for every endpoint. */
export function enforceAppGrantOperation(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal,
  serviceName: string,
  endpointKey: string,
): void {
  if (principal.kind !== 'app-grant') return;
  const grant = requireActiveAppGrant(m, principal);
  if (grant === null) return;
  // Contract fingerprint negotiation is safe metadata for any authenticated local grant.
  if (serviceName === 'contract-identity') return;
  if (serviceName === controlHostContract.meta.prefix) {
    if (endpointKey === 'grant.inspect') return;
    if (endpointKey === 'grant.request' || HOST_ADMIN_ONLY_OPERATIONS.has(endpointKey)) {
      throw refusals.errors.FORBIDDEN({
        message: 'This operation requires host owner authority',
      });
    }
    if (!grant.operations.includes(endpointKey)) {
      throw refusals.errors.FORBIDDEN({
        message: `App grant does not allow operation ${endpointKey}`,
      });
    }
    return;
  }
  if (
    serviceName !== controlContract.meta.prefix &&
    serviceName !== controlEventsContract.meta.prefix
  ) {
    throw refusals.errors.FORBIDDEN({
      message: 'This service is not accessible through an App Grant',
    });
  }
  if (HOST_ADMIN_ONLY_OPERATIONS.has(endpointKey))
    throw refusals.errors.FORBIDDEN({
      message: 'This operation requires host owner authority',
    });
  if (!grant.operations.includes(endpointKey))
    throw refusals.errors.FORBIDDEN({
      message: `App grant does not allow operation ${endpointKey}`,
    });
}

/** Whether `session` falls inside `grant`'s visibility scope. */
export function sessionVisibleToGrant(grant: AppGrantRecord, session: Session): boolean {
  if (grant.scope === 'all') return true;
  const bound = session.appBindings?.includes(grant.appId) ?? false;
  if (grant.scope === 'explicit-bindings') return bound;
  return session.appNamespace === grant.appNamespace || bound;
}

/**
 * Enforce resource scope on one resolved session.
 *
 * Throws the exact same `IDENTITY_MISMATCH` error and message as a missing session so an App Grant
 * cannot distinguish an out-of-scope foreign session from a non-existent one (no existence oracle).
 */
export function assertSessionInPrincipalScope(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal | undefined,
  session: Session,
): void {
  if (principal === undefined || principal.kind !== 'app-grant') return;
  const grant = requireActiveAppGrant(m, principal);
  if (grant !== null && !sessionVisibleToGrant(grant, session)) {
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'The exact managed session is unavailable',
    });
  }
}

/** True when canonical `target` equals canonical `root` or lies strictly inside it. */
export function isWithinWorkspaceRoot(target: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(prefix);
}

/** Resolve the `allowedWorkspaces` confinement list for `directory.list` (`undefined` = unrestricted). */
export function resolveDirectoryWorkspacesForGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal | undefined,
): readonly string[] | undefined {
  if (principal === undefined || principal.kind !== 'app-grant') return undefined;
  const grant = requireActiveAppGrant(m, principal);
  if (grant === null) return undefined;
  if (grant.allowedWorkspaces === null) {
    if (grant.scope === 'all') return undefined;
    throw refusals.errors.FORBIDDEN({
      message: 'App grant has no allowed workspaces configured',
    });
  }
  return grant.allowedWorkspaces;
}

/** Enforce canonical `realpath`-resolved workspace confinement for an App Grant. */
export function assertWorkspaceAllowedForGrant(
  grant: AppGrantRecord,
  workspacePath: string,
): void {
  if (grant.allowedWorkspaces === null) {
    if (grant.scope === 'all') return;
    throw refusals.errors.FORBIDDEN({
      message: 'App grant has no allowed workspaces configured',
    });
  }
  if (grant.allowedWorkspaces.length === 0)
    throw refusals.errors.FORBIDDEN({
      message: 'App grant does not permit access to any workspace',
    });
  let resolvedTarget: string;
  try {
    resolvedTarget = realpathSync(workspacePath);
    if (!lstatSync(resolvedTarget).isDirectory()) throw new Error('not a directory');
  } catch {
    throw refusals.errors.INVALID_WORKSPACE({ message: 'Workspace does not exist' });
  }
  for (const root of grant.allowedWorkspaces) {
    let resolvedRoot: string;
    try {
      resolvedRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (isWithinWorkspaceRoot(resolvedTarget, resolvedRoot)) return;
  }
  throw refusals.errors.FORBIDDEN({
    message: 'Workspace is outside the App Grant allowedWorkspaces',
  });
}

/**
 * Whether a provider profile falls inside an App Grant's `profiles` allowlist.
 *
 * Empty `profiles` allows only the login an agent uses by itself (matching `session.create`), which
 * is `default` here even when the machine gave it another name, while non-empty patterns (`*`, `<agent>:*`, `<agent>:<name>`) strictly gate visibility and
 * diagnostics. An unregistered directory (`profileName === null`) matches only wildcards.
 */
export function profileAllowedForGrant(
  m: Pick<MachineConfig, 'claudeProfiles'>,
  grant: AppGrantRecord,
  runtime: string,
  profileName: string | null | undefined,
): boolean {
  const effective =
    profileName === null
      ? null
      : keptProfileName(m, runtime, profileName ?? STOCK_PROFILE);
  if (grant.profiles.length === 0) return effective === STOCK_PROFILE;
  if (grant.profiles.includes('*') || grant.profiles.includes(`${runtime}:*`))
    return true;
  if (effective === null) return false;
  return grant.profiles.some((pattern) => {
    const [agent, ...name] = pattern.split(':');
    return agent === runtime && keptProfileName(m, runtime, name.join(':')) === effective;
  });
}

/** Enforce profile allowlist (`<agent>:<profile>`, `<agent>:*`, `*`) for an App Grant. */
export function assertProfileAllowedForGrant(
  m: Pick<MachineConfig, 'claudeProfiles'>,
  grant: AppGrantRecord,
  runtime: string,
  profileName: string | undefined,
): void {
  if (profileAllowedForGrant(m, grant, runtime, profileName)) return;
  throw refusals.errors.FORBIDDEN({
    message: `App grant does not allow ${grant.profiles.length === 0 ? 'named ' : ''}profile ${runtime}:${profileName ?? STOCK_PROFILE}`,
  });
}

/** Resolve and pin `appNamespace` on `session.create` so an App Grant cannot spoof another namespace. */
export function resolveAppNamespaceForCreate(
  m: Pick<MachineConfig, 'stateDir' | 'claudeProfiles'>,
  principal: ChatPrincipal | undefined,
  requestedNamespace: string | undefined,
  workspacePath: string,
  runtime: string,
  profileName: string | undefined,
): string | undefined {
  if (principal === undefined || principal.kind !== 'app-grant')
    return requestedNamespace;
  const grant = requireActiveAppGrant(m, principal);
  if (grant === null) return requestedNamespace;
  if (requestedNamespace !== undefined && requestedNamespace !== grant.appNamespace) {
    throw refusals.errors.FORBIDDEN({
      message: 'App grant cannot create sessions in another appNamespace',
    });
  }
  assertWorkspaceAllowedForGrant(grant, workspacePath);
  assertProfileAllowedForGrant(m, grant, runtime, profileName);
  return grant.appNamespace;
}

/** Enforce per-grant `sessionEnvironment` allowlist for `session.create` and `session.wake`. */
export function assertSessionEnvironmentAllowedForGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal | undefined,
  environment: SessionEnvironment | undefined,
): void {
  if (
    principal === undefined ||
    principal.kind !== 'app-grant' ||
    environment === undefined
  )
    return;
  const grant = requireActiveAppGrant(m, principal);
  if (grant === null) return;
  for (const entry of environment) {
    if (!grant.sessionEnvironment.includes(entry.name)) {
      throw refusals.errors.FORBIDDEN({
        message: `App grant does not allow session environment variable ${entry.name}`,
      });
    }
  }
}

/** Resolve mandatory sandbox and cgroup resource limits pinned on an active App Grant. */
export function resolveGrantExecutionPolicy(
  m: Pick<MachineConfig, 'stateDir'>,
  principal: ChatPrincipal | undefined,
): { sandbox?: SandboxPolicy; resourceLimits?: SessionResourceLimits } {
  if (principal === undefined || principal.kind !== 'app-grant') return {};
  const grant = requireActiveAppGrant(m, principal);
  if (grant === null) return {};
  return {
    ...(grant.sandbox === undefined ? {} : { sandbox: grant.sandbox }),
    ...(grant.resourceLimits === undefined
      ? {}
      : { resourceLimits: grant.resourceLimits }),
  };
}

/**
 * Filter a prepared `ControlSnapshot` strictly to `grant`'s visible sessions.
 *
 * Recomputes `omitted` exclusively inside the grant's scope so foreign sessions never leak via
 * `omitted` counters.
 */
export function filterControlSnapshotForGrant(
  m: MachineConfig,
  grant: AppGrantRecord,
  snapshot: ControlSnapshot,
): ControlSnapshot {
  if (grant.scope === 'all') return snapshot;
  const byName = new Map(loadSessions(m).map((session) => [session.name, session]));
  const visible = [];
  let omitted = 0;
  let bytes = 4096;
  for (const row of snapshot.sessions) {
    const session = byName.get(row.identity.session);
    if (
      !session ||
      session.uuid !== row.identity.threadId ||
      session.agent !== row.identity.agent
    )
      continue;
    if (!sessionVisibleToGrant(grant, session)) continue;
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > CONTROL_MAX_BYTES) {
      omitted++;
      continue;
    }
    bytes += size;
    visible.push(row);
  }
  return ControlSnapshotSchema.parse({
    ...snapshot,
    omitted,
    sessions: visible,
  });
}
