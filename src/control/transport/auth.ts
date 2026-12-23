import { serviceCaller } from '@stitchwire/client';
import { setRequestDimensions } from 'stitchkit/observability';
import { createAuthHook } from 'stitchkit/server';
import { hasChatCredential } from '../../chat/auth.ts';
import {
  appGrantPrincipal,
  chatPrincipalKey,
  managedPeer,
  servicePrincipal,
} from '../../chat/identity.ts';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import { chatEnabledFor } from '../../config/chat.ts';
import { findSession, loadSessions } from '../../session/registry.ts';
import type { ChatPrincipal, MachineConfig } from '../../types.ts';
import { APP_GRANT_HEADER } from '../grants/schema.ts';
import { resolveActiveAppGrant } from '../grants/store.ts';
import { controlContract } from '../schema/contract.ts';
import { refusals } from '../schema/refusals.ts';
import { ControlTransportCallerSchema } from './boundary.ts';

/** Exact allowlist of operations exposed through the declared StitchWire service. */
const DECLARED_SERVICE_OPERATIONS = new Set<string>(
  Object.keys(controlContract.endpoints),
);

/**
 * The socket authenticates the local OS user.
 * - No auth headers → unrestricted local owner (`service/local`).
 * - `x-stitchmux-grant` → resource-scoped `app-grant` principal (mutually exclusive with managed headers).
 * - `x-stitchmux-session` + `authorization: Bearer` → managed session capability principal.
 */
export function controlPrincipal(m: MachineConfig, headers: Headers): ChatPrincipal {
  const grantToken = headers.get(APP_GRANT_HEADER);
  const sessionName = headers.get('x-stitchmux-session');
  const credential = headers.get('authorization');
  if (grantToken !== null) {
    if (sessionName !== null || credential !== null) {
      throw refusals.errors.UNAUTHORIZED({
        message: 'Conflicting caller authentication headers',
      });
    }
    const grant = resolveActiveAppGrant(m, grantToken);
    if (grant === null) {
      throw refusals.errors.UNAUTHORIZED({
        message: 'Invalid, expired or revoked app grant',
      });
    }
    return appGrantPrincipal(m.rcPrefix, grant.grantId, grant.appId, grant.appNamespace);
  }
  if (sessionName === null && credential === null)
    return servicePrincipal(m.rcPrefix, 'local');
  if (sessionName === null || credential === null || !credential.startsWith('Bearer ')) {
    throw refusals.errors.UNAUTHORIZED({ message: 'Invalid managed caller credentials' });
  }
  const session = findSession(loadSessions(m), sessionName);
  if (
    !session ||
    !chatEnabledFor(session, m) ||
    !hasChatCredential(m, session, credential.slice(7))
  ) {
    throw refusals.errors.UNAUTHORIZED({ message: 'Invalid managed caller credentials' });
  }
  return managedPeer(m.rcPrefix, session);
}

/**
 * A caller of the declared service reaches ONLY the exact allowlisted `controlContract` operations
 * and nothing else on this socket: not `controlHostContract`, not contract identity, not event
 * streams, and not peer reads, regardless of declared `effect` metadata.
 */
export function refuseOutsideService(
  principal: unknown,
  serviceName: string,
  endpointKey: string,
): void {
  const parsed = ChatPrincipalSchema.safeParse(principal);
  if (!parsed.success) return;
  const caller = parsed.data;
  if (caller.kind !== 'service' || caller.transport !== 'declared-service') return;
  if (
    serviceName === controlContract.meta.prefix &&
    DECLARED_SERVICE_OPERATIONS.has(endpointKey)
  )
    return;
  throw refusals.errors.FORBIDDEN({
    message: 'This operation is not part of the declared service',
  });
}

export function controlAuth(m: MachineConfig) {
  return createAuthHook<ChatPrincipal>({
    resolve: async (ctx) => {
      if (!ctx.req)
        throw refusals.errors.UNAUTHORIZED({ message: 'Local request required' });
      const caller = serviceCaller(ctx);
      return caller
        ? servicePrincipal(
            ControlTransportCallerSchema.parse(caller.caller),
            'declared-service',
          )
        : controlPrincipal(m, ctx.req.headers);
    },
    resolveFromContext: async (ctx) => ChatPrincipalSchema.parse(ctx.principal),
    // `public` is the scope of the contract identity the framework mounts; on this socket it is
    // asked by the same local caller as everything else, and answered on the same terms.
    rules: { local: 'authenticated', public: 'authenticated' },
    inject: (ctx, principal) => {
      ctx.principal = principal;
      // Carried to the request log: a failure nobody can attribute is a failure nobody can fix —
      // 314 catalog timeouts were recorded with no way to say who kept asking.
      if (principal !== null)
        setRequestDimensions({ caller: chatPrincipalKey(principal) });
    },
  });
}
