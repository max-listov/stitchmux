import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { privateRuntimeDirectory } from '../../runtime/store.ts';
import type { MachineConfig } from '../../types.ts';
import { atomicWrite } from '../../util/atomic.ts';
import { LOCK_TIMEOUT_MS, withLock } from '../../util/lock.ts';
import { refusals } from '../schema/refusals.ts';
import {
  type AppGrantPublic,
  type GrantPairingRequest,
  GrantPairingRequestRecordSchema,
  type GrantRequestInput,
  GrantRequestInputSchema,
} from './schema.ts';
import {
  assertPrivateStoreFile,
  issueAppGrant,
  normalizeAllowedWorkspaces,
  normalizeGrantMessageOrigin,
  normalizeGrantOperations,
  normalizeGrantSessionEnvironment,
  workspaceRequiredOperations,
} from './store.ts';

const REQUESTS_MAX_ITEMS = 256;
const REQUEST_TTL_MS = 15 * 60_000;

const RequestsFileSchema = z
  .object({
    version: z.literal(1).default(1),
    requests: z.array(GrantPairingRequestRecordSchema).max(REQUESTS_MAX_ITEMS),
  })
  .strict();

export const grantRequestsPath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'grant-requests.json');

const grantRequestsLockPath = (m: Pick<MachineConfig, 'stateDir'>) =>
  join(m.stateDir, 'control', 'grant-requests.lock');

function loadGrantRequests(m: Pick<MachineConfig, 'stateDir'>): GrantPairingRequest[] {
  const path = grantRequestsPath(m);
  if (!existsSync(path)) return [];
  try {
    assertPrivateStoreFile(path, 'grant requests');
    return RequestsFileSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).requests;
  } catch {
    throw refusals.errors.CORRUPT_STATE({
      message: 'Grant request store is unavailable',
    });
  }
}

async function saveGrantRequests(
  m: Pick<MachineConfig, 'stateDir'>,
  requests: GrantPairingRequest[],
): Promise<void> {
  const path = grantRequestsPath(m);
  privateRuntimeDirectory(dirname(path));
  const payload = RequestsFileSchema.parse({ version: 1, requests });
  await atomicWrite(path, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
}

export async function createGrantPairingRequest(
  m: Pick<MachineConfig, 'stateDir'>,
  rawInput: GrantRequestInput,
  signal?: AbortSignal,
): Promise<GrantPairingRequest> {
  const input = GrantRequestInputSchema.parse(rawInput);
  const operations = normalizeGrantOperations(input.operations);
  const allowedWorkspaces = normalizeAllowedWorkspaces(
    input.allowedWorkspaces,
    input.scope,
  );
  const messageOrigin = normalizeGrantMessageOrigin(
    input.appId,
    operations,
    input.messageOrigin,
  );
  const sessionEnvironment = normalizeGrantSessionEnvironment(input.sessionEnvironment);
  const workspaceOps = workspaceRequiredOperations(operations);
  if (
    workspaceOps.length > 0 &&
    allowedWorkspaces !== null &&
    allowedWorkspaces.length === 0
  ) {
    throw refusals.errors.INVALID_INPUT({
      message: `A grant requesting ${workspaceOps.join(', ')} requires allowedWorkspaces (or scope "all" with allowedWorkspaces: null); omit those operations for a grant without workspace access`,
    });
  }
  privateRuntimeDirectory(dirname(grantRequestsPath(m)));
  return withLock(
    grantRequestsLockPath(m),
    async () => {
      const now = Date.now();
      let current = loadGrantRequests(m).map((item) =>
        item.status === 'pending' && now >= Date.parse(item.expiresAt)
          ? {
              ...item,
              status: 'expired' as const,
              resolvedAt: new Date(now).toISOString(),
            }
          : item,
      );
      if (current.length >= REQUESTS_MAX_ITEMS) {
        current = current.filter((item) => item.status === 'pending');
      }
      if (current.length >= REQUESTS_MAX_ITEMS)
        throw refusals.errors.CAPACITY({
          message: 'Grant pairing request capacity reached',
        });
      const request = GrantPairingRequestRecordSchema.parse({
        requestId: randomUUID(),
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
        ...(messageOrigin === undefined ? {} : { messageOrigin }),
        sessionEnvironment,
        ttlSeconds: input.ttlSeconds ?? null,
        status: 'pending',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + REQUEST_TTL_MS).toISOString(),
        resolvedAt: null,
        grantId: null,
      });
      await saveGrantRequests(m, [...current, request]);
      return request;
    },
    'control grant requests',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

export function listGrantPairingRequests(
  m: Pick<MachineConfig, 'stateDir'>,
): GrantPairingRequest[] {
  const now = Date.now();
  return loadGrantRequests(m).map((item) =>
    item.status === 'pending' && now >= Date.parse(item.expiresAt)
      ? { ...item, status: 'expired' as const }
      : item,
  );
}

export async function approveGrantPairingRequest(
  m: Pick<MachineConfig, 'stateDir'>,
  requestId: string,
  signal?: AbortSignal,
): Promise<{ grant: AppGrantPublic; token: string }> {
  privateRuntimeDirectory(dirname(grantRequestsPath(m)));
  return withLock(
    grantRequestsLockPath(m),
    async () => {
      const current = loadGrantRequests(m);
      const found = current.find((item) => item.requestId === requestId);
      if (!found)
        throw refusals.errors.NOT_FOUND({ message: 'Grant pairing request not found' });
      const now = Date.now();
      if (found.status !== 'pending')
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Grant pairing request is already ${found.status}`,
        });
      if (now >= Date.parse(found.expiresAt)) {
        const expired = current.map((item) =>
          item.requestId === requestId
            ? {
                ...item,
                status: 'expired' as const,
                resolvedAt: new Date(now).toISOString(),
              }
            : item,
        );
        await saveGrantRequests(m, expired);
        throw refusals.errors.PRECONDITION_FAILED({
          message: 'Grant pairing request has expired',
        });
      }
      const issued = await issueAppGrant(
        m,
        {
          appId: found.appId,
          appNamespace: found.appNamespace,
          label: found.label,
          scope: found.scope,
          operations: found.operations,
          profiles: found.profiles,
          allowedWorkspaces: found.allowedWorkspaces,
          ...(found.sandbox === undefined ? {} : { sandbox: found.sandbox }),
          ...(found.resourceLimits === undefined
            ? {}
            : { resourceLimits: found.resourceLimits }),
          ...(found.messageOrigin === undefined
            ? {}
            : { messageOrigin: found.messageOrigin }),
          ...(found.sessionEnvironment.length === 0
            ? {}
            : { sessionEnvironment: found.sessionEnvironment }),
          ttlSeconds: found.ttlSeconds,
        },
        signal,
      );
      const updated = current.map((item) =>
        item.requestId === requestId
          ? {
              ...item,
              status: 'approved' as const,
              resolvedAt: new Date(now).toISOString(),
              grantId: issued.grant.grantId,
            }
          : item,
      );
      await saveGrantRequests(m, updated);
      return issued;
    },
    'control grant requests',
    LOCK_TIMEOUT_MS,
    signal,
  );
}

export async function denyGrantPairingRequest(
  m: Pick<MachineConfig, 'stateDir'>,
  requestId: string,
  signal?: AbortSignal,
): Promise<GrantPairingRequest> {
  privateRuntimeDirectory(dirname(grantRequestsPath(m)));
  return withLock(
    grantRequestsLockPath(m),
    async () => {
      const current = loadGrantRequests(m);
      const found = current.find((item) => item.requestId === requestId);
      if (!found)
        throw refusals.errors.NOT_FOUND({ message: 'Grant pairing request not found' });
      if (found.status !== 'pending')
        throw refusals.errors.PRECONDITION_FAILED({
          message: `Grant pairing request is already ${found.status}`,
        });
      const resolvedAt = new Date().toISOString();
      const denied: GrantPairingRequest = { ...found, status: 'denied', resolvedAt };
      await saveGrantRequests(
        m,
        current.map((item) => (item.requestId === requestId ? denied : item)),
      );
      return denied;
    },
    'control grant requests',
    LOCK_TIMEOUT_MS,
    signal,
  );
}
