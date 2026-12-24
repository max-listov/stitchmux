import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  type AttributedActor,
  type GrantMessageOriginNormalized,
  grantOriginRevision,
  TERMINAL_CLIENT_APPLICATION_ID,
} from '../../chat/originSchema.ts';
import { privateRuntimeDirectory } from '../../runtime/store.ts';
import type { MachineConfig } from '../../types.ts';
import { atomicWrite } from '../../util/atomic.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../../util/lock.ts';
import { refusals } from '../schema/refusals.ts';
import {
  type AppGrantPublic,
  AppGrantPublicSchema,
  type AppGrantRecord,
  AppGrantRecordSchema,
  type GrantIssueInput,
  GrantIssueInputSchema,
  type GrantRevokeInput,
  GrantRevokeInputSchema,
} from './schema.ts';

const GRANTS_MAX_ITEMS = 256;
const STORE_MAX_BYTES = 512 * 1024;

const GrantsFileSchema = z
  .object({
    version: z.literal(1).default(1),
    grants: z.array(AppGrantRecordSchema).max(GRANTS_MAX_ITEMS),
  })
  .strict();

/**
 * Default safe allowlist for an App Grant.
 *
 * Explicitly excludes fleet-wide, cross-machine, host-directory, raw-keys, external-session,
 * daemon-performance, peer-read and host-admin operations (all default-deny unless explicitly
 * granted on an owner-issued grant).
 */
export const DEFAULT_APP_GRANT_OPERATIONS = [
  'account.list',
  'account.probe',
  'attachment.begin',
  'attachment.cancel',
  'attachment.chunk',
  'attachment.finalize',
  'attachment.read',
  'background.stop',
  'command.list',
  'command.run',
  'context.compact',
  'context.handoff',
  'context.operation',
  'grant.inspect',
  'history.read',
  'host.doctor',
  'mcp.control',
  'mcp.list',
  'message.cancel',
  'message.now',
  'message.operation',
  'message.pending',
  'message.read',
  'message.send',
  'model.list',
  'native.read',
  'native.respond',
  'permission.mode',
  'permission.read',
  'permission.update',
  'profile.authStatus',
  'profile.doctor',
  'profile.list',
  'runtime.list',
  'selection.read',
  'selection.update',
  'session.archive',
  'session.create',
  'session.fork',
  'session.get',
  'session.idle',
  'session.list',
  'session.pin',
  'session.remove',
  'session.rename',
  'session.restart',
  'session.sleep',
  'session.start',
  'session.stop',
  'session.wait',
  'session.wake',
  'terminal.prompt',
  'terminal.respond',
  'terminal.model',
  'terminal.interrupt',
  'transcript.image',
  'transcript.read',
  'turn.interrupt',
  'turn.steer',
  'turn.steering-operation',
  'usage.read',
  'watch',
  'watchAccounts',
  'watchNative',
  'watchTranscript',
] as const;

/** Operations that enforce `allowedWorkspaces` via `assertWorkspaceAllowedForGrant` / `workspaceAllowedForGrant` / `resolveDirectoryWorkspacesForGrant`. */
const WORKSPACE_REQUIRED_OPERATIONS = [
  'session.create',
  'session.fork',
  'external.adopt',
  'directory.list',
] as const;

const WORKSPACE_REQUIRED_OPERATION_SET = new Set<string>(WORKSPACE_REQUIRED_OPERATIONS);

/** Return the workspace-gated operations present in `operations` (empty if none). */
export function workspaceRequiredOperations(operations: readonly string[]): string[] {
  return operations.filter((op) => WORKSPACE_REQUIRED_OPERATION_SET.has(op));
}

/** Host-admin operations that an App Grant can NEVER hold, even if requested. */
export const HOST_ADMIN_ONLY_OPERATIONS = new Set<string>([
  'grant.issue',
  'grant.list',
  'grant.revoke',
  'grant.request.list',
  'grant.request.approve',
  'grant.request.deny',
  'session.bind',
  'session.unbind',
  'profile.update',
  'account.price',
  'list', // peerReadContract.list
  'identities', // peerReadContract.identities
  'chat-log', // peerReadContract['chat-log']
]);

export const grantsStorePath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'grants.json');

const grantsLockPath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'grants.lock');

export function hashGrantToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function generateGrantToken(): string {
  return `smg_${randomBytes(32).toString('base64url')}`;
}

export function toPublicGrant(record: AppGrantRecord): AppGrantPublic {
  const { tokenHash: _secret, ...rest } = record;
  return AppGrantPublicSchema.parse(rest);
}

export function assertPrivateStoreFile(path: string, label: string): void {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    stat.size > STORE_MAX_BYTES
  ) {
    throw new Error(`unsafe ${label} store`);
  }
}

export function loadGrantRecords(m: Pick<MachineConfig, 'stateDir'>): AppGrantRecord[] {
  const path = grantsStorePath(m);
  if (!existsSync(path)) return [];
  try {
    assertPrivateStoreFile(path, 'grants');
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    // Support both `{ version: 1, grants: [...] }` and a plain array for pre-seeded plugin configs.
    if (Array.isArray(raw))
      return z.array(AppGrantRecordSchema).max(GRANTS_MAX_ITEMS).parse(raw);
    return GrantsFileSchema.parse(raw).grants;
  } catch {
    throw refusals.errors.CORRUPT_STATE({ message: 'App grant store is unavailable' });
  }
}

async function saveGrantRecords(
  m: Pick<MachineConfig, 'stateDir'>,
  grants: AppGrantRecord[],
): Promise<void> {
  const path = grantsStorePath(m);
  privateRuntimeDirectory(dirname(path));
  const payload = GrantsFileSchema.parse({ version: 1, grants });
  await atomicWrite(path, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

export function isGrantActive(
  grant: Pick<AppGrantPublic, 'revokedAt' | 'expiresAt'>,
  now = Date.now(),
): boolean {
  if (grant.revokedAt !== null) return false;
  if (grant.expiresAt !== null && now >= Date.parse(grant.expiresAt)) return false;
  return true;
}

/** Validate and deduplicate optional per-grant `messageOrigin` input before persisting a grant or request. */
export function normalizeGrantMessageOrigin(
  appId: string,
  operations: readonly string[],
  raw: GrantMessageOriginNormalized | undefined,
): { channels: string[]; actors: AttributedActor[] } | undefined {
  if (raw === undefined) return undefined;
  if (appId === TERMINAL_CLIENT_APPLICATION_ID) {
    throw refusals.errors.INVALID_INPUT({
      message: `Built-in ${TERMINAL_CLIENT_APPLICATION_ID} cannot carry grant messageOrigin`,
    });
  }
  if (!operations.includes('message.send')) {
    throw refusals.errors.INVALID_INPUT({
      message: 'messageOrigin requires the message.send operation',
    });
  }
  const channels: string[] = [];
  const seenChannels = new Set<string>();
  for (const channel of raw.channels) {
    if (!seenChannels.has(channel)) {
      seenChannels.add(channel);
      channels.push(channel);
    }
  }
  const actors: AttributedActor[] = [];
  const seenActors = new Set<AttributedActor>();
  for (const actor of raw.actors) {
    if (!seenActors.has(actor)) {
      seenActors.add(actor);
      actors.push(actor);
    }
  }
  return { channels, actors };
}

/** Deduplicate optional per-grant `sessionEnvironment` allowlist preserving caller order. */
export function normalizeGrantSessionEnvironment(
  raw: readonly string[] | undefined,
): string[] {
  if (raw === undefined || raw.length === 0) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of raw) {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

export function normalizeAllowedWorkspaces(
  workspaces: string[] | null | undefined,
  scope: AppGrantRecord['scope'],
): string[] | null {
  if (workspaces === null) {
    if (scope !== 'all')
      throw refusals.errors.INVALID_INPUT({
        message: 'Unrestricted workspaces (null) require scope "all"',
      });
    return null;
  }
  if (workspaces === undefined) return [];
  const canonical: string[] = [];
  const seen = new Set<string>();
  for (const item of workspaces) {
    let resolved: string;
    try {
      resolved = realpathSync(item);
      if (!lstatSync(resolved).isDirectory()) throw new Error('not a directory');
    } catch {
      throw refusals.errors.INVALID_WORKSPACE({
        message: `Allowed workspace must be an existing directory: ${item}`,
      });
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      canonical.push(resolved);
    }
  }
  return canonical;
}

export function normalizeGrantOperations(operations: string[] | undefined): string[] {
  const list = operations ?? [...DEFAULT_APP_GRANT_OPERATIONS];
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const op of list) {
    if (HOST_ADMIN_ONLY_OPERATIONS.has(op))
      throw refusals.errors.FORBIDDEN({
        message: `Host-admin operation cannot be granted to an App Grant: ${op}`,
      });
    if (!seen.has(op)) {
      seen.add(op);
      filtered.push(op);
    }
  }
  return filtered;
}

/** Verify a raw capability token in constant time and return the active grant record, or null. */
export function resolveActiveAppGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  rawToken: string,
  now = Date.now(),
): AppGrantRecord | null {
  if (!rawToken || rawToken.length > 512) return null;
  const candidate = Buffer.from(hashGrantToken(rawToken), 'hex');
  const records = loadGrantRecords(m);
  let matched: AppGrantRecord | null = null;
  for (const record of records) {
    const stored = Buffer.from(record.tokenHash, 'hex');
    if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
      matched = record;
    }
  }
  if (matched === null || !isGrantActive(matched, now)) return null;
  return matched;
}

export function findActiveAppGrantById(
  m: Pick<MachineConfig, 'stateDir'>,
  grantId: string,
  now = Date.now(),
): AppGrantRecord | null {
  const found = loadGrantRecords(m).find((record) => record.grantId === grantId);
  if (!found || !isGrantActive(found, now)) return null;
  return found;
}

export function findAppGrantById(
  m: Pick<MachineConfig, 'stateDir'>,
  grantId: string,
): AppGrantRecord | null {
  return loadGrantRecords(m).find((record) => record.grantId === grantId) ?? null;
}

export async function issueAppGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  rawInput: GrantIssueInput,
  signal?: AbortSignal,
): Promise<{ grant: AppGrantPublic; token: string }> {
  const input = GrantIssueInputSchema.parse(rawInput);
  const operations = normalizeGrantOperations(input.operations);
  const allowedWorkspaces = normalizeAllowedWorkspaces(
    input.allowedWorkspaces,
    input.scope,
  );
  const normalizedMessageOrigin = normalizeGrantMessageOrigin(
    input.appId,
    operations,
    input.messageOrigin,
  );
  const sessionEnvironment = normalizeGrantSessionEnvironment(input.sessionEnvironment);
  privateRuntimeDirectory(dirname(grantsStorePath(m)));
  return withLock(
    grantsLockPath(m),
    async () => {
      const now = Date.now();
      let current = loadGrantRecords(m);
      if (current.length >= GRANTS_MAX_ITEMS) {
        current = current.filter((record) => isGrantActive(record, now));
      }
      if (current.length >= GRANTS_MAX_ITEMS)
        throw refusals.errors.CAPACITY({ message: 'App grant capacity reached' });
      const token = generateGrantToken();
      const grantId = randomUUID();
      const record = AppGrantRecordSchema.parse({
        grantId,
        appId: input.appId,
        appNamespace: input.appNamespace ?? input.appId,
        label: input.label ?? null,
        scope: input.scope,
        operations,
        profiles: input.profiles ?? [],
        allowedWorkspaces,
        ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
        ...(input.resourceLimits === undefined
          ? {}
          : { resourceLimits: input.resourceLimits }),
        ...(normalizedMessageOrigin === undefined
          ? {}
          : {
              messageOrigin: {
                revision: grantOriginRevision(grantId),
                channels: normalizedMessageOrigin.channels,
                actors: normalizedMessageOrigin.actors,
                ownerNotifications: false as const,
              },
            }),
        sessionEnvironment,
        createdAt: new Date(now).toISOString(),
        expiresAt:
          input.ttlSeconds === undefined || input.ttlSeconds === null
            ? null
            : new Date(now + input.ttlSeconds * 1000).toISOString(),
        revokedAt: null,
        tokenHash: hashGrantToken(token),
      });
      await saveGrantRecords(m, [...current, record]);
      return { grant: toPublicGrant(record), token };
    },
    'control grants',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

export function listAppGrants(m: Pick<MachineConfig, 'stateDir'>): AppGrantPublic[] {
  return loadGrantRecords(m).map(toPublicGrant);
}

export async function revokeAppGrant(
  m: Pick<MachineConfig, 'stateDir'>,
  rawInput: GrantRevokeInput,
  signal?: AbortSignal,
): Promise<string[]> {
  const input = GrantRevokeInputSchema.parse(rawInput);
  privateRuntimeDirectory(dirname(grantsStorePath(m)));
  return withLock(
    grantsLockPath(m),
    async () => {
      const current = loadGrantRecords(m);
      const now = new Date().toISOString();
      const revoked: string[] = [];
      const next = current.map((record) => {
        const matches =
          input.grantId !== undefined
            ? record.grantId === input.grantId
            : record.appId === input.appId;
        if (!matches || record.revokedAt !== null) return record;
        revoked.push(record.grantId);
        return { ...record, revokedAt: now };
      });
      if (revoked.length === 0) {
        const exists = current.some((record) =>
          input.grantId !== undefined
            ? record.grantId === input.grantId
            : record.appId === input.appId,
        );
        if (!exists) throw refusals.errors.NOT_FOUND({ message: 'App grant not found' });
      } else {
        await saveGrantRecords(m, next);
      }
      return revoked;
    },
    'control grants',
    LOCK_TIMEOUT_MS,
    signal,
  );
}
