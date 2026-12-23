import { implement } from 'stitchkit/server';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import type { probe } from '../../quota/probe.ts';
import { bindSessionApp, unbindSessionApp } from '../../session/registry.ts';
import type { MachineConfig } from '../../types.ts';
import { probeLocalAccounts } from '../host/accountProbe.ts';
import type { AccountPublisher } from '../host/accountPublisher.ts';
import { listLocalAccounts } from '../host/accounts.ts';
import { runHostDoctor } from '../host/doctor.ts';
import {
  getHostProfileAuthStatus,
  logoutHostProfileAuth,
  respondHostProfileAuth,
  startHostProfileAuth,
} from '../host/profileAuth.ts';
import {
  effectiveMachineConfig,
  setAccountPrice,
  setHostProviderBin,
} from '../host/profileConfig.ts';
import {
  createHostProfile,
  doctorHostProfile,
  listHostProfiles,
  updateHostProfile,
} from '../host/profiles.ts';
import type { HostMode } from '../host/schema.ts';
import { refusals } from '../schema/refusals.ts';
import { controlTarget } from '../target.ts';
import { controlHostContract } from './hostContract.ts';
import { assertHostAdminPrincipal, requireActiveAppGrant } from './policy.ts';
import {
  approveGrantPairingRequest,
  createGrantPairingRequest,
  denyGrantPairingRequest,
  listGrantPairingRequests,
} from './requestsStore.ts';
import type { AppGrantRecord } from './schema.ts';
import {
  findAppGrantById,
  issueAppGrant,
  listAppGrants,
  revokeAppGrant,
  toPublicGrant,
} from './store.ts';
import type { GrantStreamRegistry } from './streams.ts';

export interface ControlHostServiceOptions {
  accounts?: AccountPublisher;
  currentMachine?: () => MachineConfig;
  probeAccount?: typeof probe;
  doctorPathEnv?: string;
  doctorMode?: HostMode;
  onProviderBinUpdated?: () => void;
}

/** Local-only host administration service (`controlHostContract`), never exported on StitchWire. */
export function createControlHostService(
  m: MachineConfig,
  grantStreams: GrantStreamRegistry,
  options: ControlHostServiceOptions = {},
) {
  const getMachine = () => effectiveMachineConfig(m, options.currentMachine);
  const resolveHostCaller = (principal: unknown): AppGrantRecord | null => {
    const caller = ChatPrincipalSchema.parse(principal);
    if (caller.kind === 'service' && caller.transport === 'local') return null;
    if (caller.kind === 'app-grant') return requireActiveAppGrant(m, caller);
    throw refusals.errors.FORBIDDEN({
      message: 'Host control operations require local owner IPC or an App Grant',
    });
  };
  return implement(controlHostContract, {
    'grant.issue': ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return issueAppGrant(m, input, signal);
    },
    'grant.list': ({ principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return { grants: listAppGrants(m) };
    },
    'grant.revoke': async ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return grantStreams.withSuppressedSync(async () => {
        const revokedGrantIds = await revokeAppGrant(m, input, signal);
        let abortedStreams = 0;
        for (const grantId of revokedGrantIds)
          abortedStreams += grantStreams.revoke(grantId);
        return { revokedGrantIds, abortedStreams };
      });
    },
    'grant.inspect': ({ input, principal }) => {
      const caller = ChatPrincipalSchema.parse(principal);
      if (caller.kind === 'app-grant') {
        if (input.grantId !== undefined && input.grantId !== caller.grantId) {
          throw refusals.errors.FORBIDDEN({
            message: 'App grant may only inspect its own grant record',
          });
        }
        const active = requireActiveAppGrant(m, caller);
        if (active === null)
          throw refusals.errors.UNAUTHORIZED({
            message: 'App grant is revoked or expired',
          });
        return toPublicGrant(active);
      }
      assertHostAdminPrincipal(caller);
      if (input.grantId === undefined)
        throw refusals.errors.INVALID_INPUT({
          message: 'grantId is required for owner inspect',
        });
      const found = findAppGrantById(m, input.grantId);
      if (found === null)
        throw refusals.errors.NOT_FOUND({ message: 'App grant not found' });
      return toPublicGrant(found);
    },
    'grant.request': ({ input, signal, principal }) => {
      const caller = ChatPrincipalSchema.parse(principal);
      if (caller.kind !== 'service' || caller.transport !== 'local') {
        throw refusals.errors.FORBIDDEN({
          message: 'Grant pairing requests must arrive over local host IPC',
        });
      }
      return createGrantPairingRequest(m, input, signal);
    },
    'grant.request.list': ({ principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return { requests: listGrantPairingRequests(m) };
    },
    'grant.request.approve': ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return approveGrantPairingRequest(m, input.requestId, signal);
    },
    'grant.request.deny': ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      return denyGrantPairingRequest(m, input.requestId, signal);
    },
    'session.bind': async ({ input, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      const session = controlTarget(m, input.target);
      const bindings = await bindSessionApp(m, session.name, input.appId);
      if (bindings === null)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'The exact managed session is unavailable',
        });
      return { target: input.target, appId: input.appId, bindings };
    },
    'session.unbind': async ({ input, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      const session = controlTarget(m, input.target);
      const bindings = await unbindSessionApp(m, session.name, input.appId);
      if (bindings === null)
        throw refusals.errors.IDENTITY_MISMATCH({
          message: 'The exact managed session is unavailable',
        });
      return { target: input.target, appId: input.appId, bindings };
    },
    'account.list': ({ input, principal }) =>
      listLocalAccounts(getMachine(), resolveHostCaller(principal), input),
    'account.probe': ({ input, signal, principal }) => {
      const grant = resolveHostCaller(principal);
      return probeLocalAccounts(getMachine(), grant, input, {
        ...(options.probeAccount === undefined ? {} : { ask: options.probeAccount }),
        signal,
        onRefreshed: () => options.accounts?.refresh(getMachine()),
      });
    },
    'host.doctor': ({ signal, principal }) => {
      resolveHostCaller(principal);
      return runHostDoctor(getMachine(), {
        ...(options.doctorPathEnv === undefined
          ? {}
          : { pathEnv: options.doctorPathEnv }),
        ...(options.doctorMode === undefined ? {} : { mode: options.doctorMode }),
        signal,
      });
    },
    'profile.list': ({ input, principal }) =>
      listHostProfiles(getMachine(), resolveHostCaller(principal), input),
    'profile.doctor': ({ input, signal, principal }) =>
      doctorHostProfile(getMachine(), resolveHostCaller(principal), input, signal),
    'profile.create': async ({ input, signal, principal }) => {
      const grant = resolveHostCaller(principal);
      const result = await createHostProfile(getMachine(), grant, input, signal);
      options.accounts?.refresh(getMachine());
      return result;
    },
    'account.price': async ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      const result = await setAccountPrice(getMachine(), input, signal);
      options.accounts?.refresh(getMachine());
      return result;
    },
    'profile.update': async ({ input, signal, principal }) => {
      assertHostAdminPrincipal(ChatPrincipalSchema.parse(principal));
      const result = await updateHostProfile(getMachine(), input, signal);
      options.accounts?.refresh(getMachine());
      return result;
    },
    'profile.authStatus': ({ input, signal, principal }) =>
      getHostProfileAuthStatus(getMachine(), resolveHostCaller(principal), input, signal),
    'profile.authStart': ({ input, signal, principal }) =>
      startHostProfileAuth(getMachine(), resolveHostCaller(principal), input, signal),
    'profile.authRespond': async ({ input, signal, principal }) => {
      const result = await respondHostProfileAuth(
        getMachine(),
        resolveHostCaller(principal),
        input,
        signal,
      );
      if (result.outcome === 'authenticated') {
        options.accounts?.refresh(getMachine());
      }
      return result;
    },
    'profile.authLogout': async ({ input, signal, principal }) => {
      const result = await logoutHostProfileAuth(
        getMachine(),
        resolveHostCaller(principal),
        input,
        signal,
      );
      if (result.outcome === 'logged-out') {
        options.accounts?.refresh(getMachine());
      }
      return result;
    },
    'profile.setProviderBin': async ({ input, signal, principal }) => {
      const grant = resolveHostCaller(principal);
      const current = getMachine();
      if (grant !== null && !current.pluginMode) {
        throw refusals.errors.FORBIDDEN({
          message: 'App grants may only update provider binary paths in pluginMode',
        });
      }
      const result = await setHostProviderBin(current, input, signal);
      options.onProviderBinUpdated?.();
      options.accounts?.refresh(getMachine());
      return result;
    },
  });
}
