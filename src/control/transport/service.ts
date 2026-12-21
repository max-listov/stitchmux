import type { ApplicationAdmission } from 'stitchkit/application';
import { implement } from 'stitchkit/server';
import { sameTarget } from '../../chat/identity.ts';
import type { ChatPrincipal } from '../../chat/identitySchema.ts';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import {
  applicationAuthorityCapabilities,
  authorizeApplicationMutation,
  openApplicationAuthority,
  requireApplicationAuthority,
  updateApplicationAuthority,
} from '../../delegation/application.ts';
import { delegationRefused } from '../../delegation/resolve.ts';
import type { ExternalStatusPublisher } from '../../external/residentPublisher.ts';
import { routeFor } from '../../fleet/address.ts';
import { peerChatLogAnswer, peerIdentitiesAnswer, peerListAnswer } from '../../fleet/peerRead.ts';
import { peerReadContract } from '../../fleet/peerReadContract.ts';
import { findSession, loadSessions } from '../../session/registry.ts';
import type { MachineConfig, ManagedPeer } from '../../types.ts';
import { type ControlHostServiceOptions, createControlHostService } from '../grants/hostService.ts';
import {
  assertProfileAllowedForGrant,
  assertSessionInPrincipalScope,
  filterControlSnapshotForGrant,
  profileAllowedForGrant,
  requireActiveAppGrant,
} from '../grants/policy.ts';
import { GrantStreamRegistry } from '../grants/streams.ts';
import { AccountPublisher } from '../host/accountPublisher.ts';
import { effectiveMachineConfig } from '../host/profiles.ts';
import type { ControlOperationDependencies } from '../operations/context.ts';
import type { RemainingBudget } from '../operations/refusal.ts';
import { createControlOperations } from '../operations.ts';
import {
  type ForwardedInput,
  type ForwardedOperation,
  type ForwardedOutput,
  forwardable,
  forwardOperation,
} from '../peerOperation.ts';
import type { ControlPublisher } from '../publisher.ts';
import { controlContract } from '../schema/contract.ts';
import { refusals } from '../schema/refusals.ts';
import { controlTarget } from '../target.ts';
import { createControlEventsService } from './eventsService.ts';

export function controlServices(
  m: MachineConfig,
  publisher: ControlPublisher,
  external: ExternalStatusPublisher,
  upstream?: ApplicationAdmission,
  dependencies: ControlOperationDependencies = {},
  grantStreams = new GrantStreamRegistry(m),
  hostOptions: ControlHostServiceOptions = {},
) {
  const accounts =
    hostOptions.accounts ??
    new AccountPublisher(m, () => effectiveMachineConfig(m, hostOptions.currentMachine));
  const { operations, mutations, waits, reads, catalog, machineUsage } = createControlOperations(
    m,
    publisher,
    external,
    upstream,
    {
      ...dependencies,
      ...(hostOptions.currentMachine === undefined
        ? {}
        : { currentMachine: hostOptions.currentMachine }),
    },
  );
  const parsePrincipal = (principal: unknown): ChatPrincipal =>
    ChatPrincipalSchema.parse(principal);
  /** Centralized resource-scope check for any managed target; zero existence oracle. */
  const scopeTarget = (principal: unknown, target: ManagedPeer): ChatPrincipal => {
    const caller = parsePrincipal(principal);
    if (caller.kind === 'app-grant') controlTarget(m, target, caller);
    return caller;
  };
  /** Centralized resource-scope check for address-based reads (`message.read`, `usage.read`). */
  const scopeAddress = (principal: unknown, address: string): ChatPrincipal => {
    const caller = parsePrincipal(principal);
    if (caller.kind !== 'app-grant') return caller;
    const route = routeFor(address, m);
    if (route.kind !== 'local') {
      throw refusals.errors.FORBIDDEN({
        message: 'App grant cannot reach remote fleet machines',
      });
    }
    const session = findSession(loadSessions(m), route.session);
    if (!session) {
      throw refusals.errors.IDENTITY_MISMATCH({
        message: 'The exact managed session is unavailable',
      });
    }
    assertSessionInPrincipalScope(m, caller, session);
    return caller;
  };
  const mutate = <T>(
    principal: unknown,
    target: Parameters<typeof authorizeApplicationMutation>[2],
    run: () => T,
    allowEnded = false,
  ): T => {
    const caller = scopeTarget(principal, target);
    authorizeApplicationMutation(m, caller, target, allowEnded);
    return run();
  };
  /**
   * An operation on a session of another machine is that machine's daemon's to answer
   * (`peerOperation.ts`); one of this machine's runs here. `address` is the session's fleet address.
   */
  const atTarget = <K extends ForwardedOperation>(
    key: K,
    address: string,
    call: {
      input: ForwardedInput<K>;
      principal?: unknown;
      signal?: AbortSignal;
      remainingTimeoutMs?: RemainingBudget;
    },
    here: () => Promise<ForwardedOutput<K>>,
  ): Promise<ForwardedOutput<K>> => {
    const caller = parsePrincipal(call.principal);
    if (!forwardable(caller)) {
      const colon = address.indexOf(':');
      if (colon !== -1 && address.slice(0, colon) !== m.rcPrefix) {
        throw refusals.errors.FORBIDDEN({
          message: 'Caller principal cannot forward operations to remote machines',
        });
      }
      return here();
    }
    const route = routeFor(address, m);
    if (route.kind !== 'remote') return here();
    return forwardOperation(
      m,
      route,
      key,
      call.input,
      caller,
      call.signal,
      dependencies.runPeer,
      call.remainingTimeoutMs,
    );
  };
  const addressOf = (target: { machine: string; session: string }) =>
    `${target.machine}:${target.session}`;
  const service = implement(controlContract, {
    'daemon.performance': operations.performance,
    'daemon.performance.configure': ({ input, signal }) =>
      operations.performanceConfigure(input, signal),
    'terminal.prompt': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.terminalPrompt(input.target);
    },
    'terminal.respond': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.terminalRespond(input, signal);
    },
    'usage.read': ({ input, signal, principal }) => {
      scopeAddress(principal, input.address);
      return operations.usage(input, signal);
    },
    'usage.list': ({ input, signal }) => operations.usageList(input, signal),
    'usage.summary': ({ input, signal, principal }) => {
      const caller = parsePrincipal(principal);
      if (caller.kind === 'app-grant') {
        const grant = requireActiveAppGrant(m, caller);
        if (grant === null) {
          throw refusals.errors.UNAUTHORIZED({ message: 'App grant is revoked or expired' });
        }
        if (grant.scope !== 'all') {
          throw refusals.errors.FORBIDDEN({
            message: 'Machine usage summary requires an App Grant with scope "all"',
          });
        }
        return operations.usageSummary(input, signal, {
          allowProfile: (provider, profileLabel) =>
            profileAllowedForGrant(grant, provider, profileLabel),
        });
      }
      return operations.usageSummary(input, signal);
    },
    'identity.whois': ({ input, signal }) => operations.whois(input, signal),
    'identity.list': ({ input, signal }) => operations.identities(input, signal),
    'chat.log': ({ input, signal }) => operations.chatLog(input, signal),
    'fleet.list': ({ signal }) => operations.fleet(signal),
    'message.read': (call) =>
      atTarget('message.read', call.input.address, call, () => {
        scopeAddress(call.principal, call.input.address);
        return operations.exactMessage(call.input, call.signal, call.remainingTimeoutMs);
      }),
    'letter.list': ({ input, principal }) =>
      operations.sentLetters(input, parsePrincipal(principal)),
    'letter.send': ({ input, principal }) =>
      operations.sendLetter(input, parsePrincipal(principal)),
    'external.history': ({ input, signal }) => operations.externalHistory(input, signal),
    'external.message': ({ input, signal }) => operations.externalMessage(input, signal),
    'external.capabilities': ({ input, signal }) => operations.externalCapabilities(input, signal),
    'external.discover': ({ input, principal, signal, remainingTimeoutMs }) =>
      operations.externalDiscover(input, parsePrincipal(principal), signal, remainingTimeoutMs),
    'external.adopt': ({ input, principal, signal, remainingTimeoutMs }) =>
      operations.externalAdopt(input, parsePrincipal(principal), signal, remainingTimeoutMs),
    'message.cancel': ({ input, principal, signal }) =>
      operations.messageCancel(input, parsePrincipal(principal), signal),
    'message.operation': ({ input, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.messageOperation(input, caller);
    },
    'message.pending': ({ input, principal, signal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.messagePending(input, caller, signal);
    },
    'transcript.read': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.transcript(input, signal);
    },
    'history.read': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.history(input, signal);
    },
    'context.handoff': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.handoff(input, signal);
    },
    'context.compact': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.compact(input, signal)),
    'context.operation': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.contextOperation(input);
    },
    'session.fork': ({ input, signal, principal }) =>
      mutate(principal, input.target, () =>
        operations.fork(input, signal, parsePrincipal(principal)),
      ),
    'turn.steer': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.steer(input, caller, signal);
    },
    'turn.steering-operation': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.steeringOperation(input, caller, signal);
    },
    'selection.read': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.selection(input, signal);
    },
    'selection.update': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.select(input, signal)),
    'attachment.begin': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.attachmentBegin(input, caller, signal);
    },
    'attachment.chunk': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.attachmentChunk(input, caller, signal);
    },
    'attachment.finalize': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.attachmentFinalize(input, caller, signal);
    },
    'attachment.cancel': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.attachmentCancel(input, caller, signal);
    },
    'attachment.read': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.attachmentRead(input, caller, signal);
    },
    'runtime.list': operations.runtimes,
    'directory.list': ({ input, signal, principal }) =>
      operations.directories(input, signal, parsePrincipal(principal)),
    'session.list': ({ principal }) => {
      const caller = parsePrincipal(principal);
      const snapshot = operations.list();
      if (caller.kind !== 'app-grant') return snapshot;
      const grant = requireActiveAppGrant(m, caller);
      return grant === null ? snapshot : filterControlSnapshotForGrant(m, grant, snapshot);
    },
    'external.list': operations.external,
    'session.get': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.get(input);
    },
    'session.create': ({ input, signal, principal }) => {
      const caller = parsePrincipal(principal);
      if (
        caller.kind === 'managed' &&
        (input.delegation === undefined ||
          input.delegation.parent.target.kind !== 'managed' ||
          !sameTarget(caller, input.delegation.parent.target))
      )
        delegationRefused('Managed caller must delegate its own authority');
      return operations.create(input, signal, caller);
    },
    'session.archive': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.archive(input, signal), true),
    'message.send': ({ input, signal, principal, remainingTimeoutMs }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.message(input, caller, signal, remainingTimeoutMs);
    },
    'delegation.application.capabilities': ({ principal }) =>
      applicationAuthorityCapabilities(m, parsePrincipal(principal)),
    'delegation.application.open': ({ input, principal }) =>
      openApplicationAuthority(m, parsePrincipal(principal), input),
    'delegation.application.renew': ({ input, principal }) =>
      updateApplicationAuthority(m, parsePrincipal(principal), input, false),
    'delegation.application.close': ({ input, principal }) =>
      updateApplicationAuthority(m, parsePrincipal(principal), input, true),
    'delegation.cancel': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      if (
        caller.kind === 'managed' &&
        (input.parent.target.kind !== 'managed' ||
          !sameTarget(caller, input.parent.target) ||
          controlTarget(m, caller).registrationGeneration !== input.parent.registrationGeneration)
      )
        delegationRefused('Caller is not the delegated parent');
      authorizeApplicationMutation(m, caller, input.target, true);
      const rootAuthority = controlTarget(m, input.target, caller).delegation?.applicationAuthority;
      if (rootAuthority !== undefined && caller.kind !== 'managed')
        requireApplicationAuthority(m, caller, rootAuthority, true);
      if (input.parent.target.kind === 'application')
        requireApplicationAuthority(
          m,
          caller,
          { ...input.parent, target: input.parent.target },
          true,
        );
      return operations.cancelDelegation(input, signal);
    },
    'session.idle': (call) =>
      atTarget('session.idle', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.idle(call.input, call.signal);
      }),
    'session.sleep': (call) =>
      atTarget('session.sleep', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.sleep(call.input, call.signal, call.remainingTimeoutMs),
        ),
      ),
    'session.sleep-idle': ({ input, signal, remainingTimeoutMs }) =>
      operations.sleepIdle(input, signal, remainingTimeoutMs),
    'session.wake': (call) =>
      atTarget('session.wake', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.wake(
            call.input,
            call.signal,
            call.remainingTimeoutMs,
            parsePrincipal(call.principal),
          ),
        ),
      ),
    'session.pin': (call) =>
      atTarget('session.pin', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.pin(call.input, call.signal, call.remainingTimeoutMs),
        ),
      ),
    'session.chat': (call) =>
      atTarget('session.chat', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.chat(call.input, call.signal, call.remainingTimeoutMs),
        ),
      ),
    'session.start': (call) =>
      atTarget('session.start', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.start(call.input, call.signal, call.remainingTimeoutMs),
        ),
      ),
    'session.stop': (call) =>
      atTarget('session.stop', addressOf(call.input.target), call, () =>
        mutate(
          call.principal,
          call.input.target,
          () => operations.stop(call.input, call.signal, call.remainingTimeoutMs),
          true,
        ),
      ),
    'session.restart': (call) =>
      atTarget('session.restart', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.restart(call.input, call.signal, call.remainingTimeoutMs),
        ),
      ),
    'session.remove': (call) =>
      atTarget('session.remove', addressOf(call.input.target), call, () =>
        mutate(
          call.principal,
          call.input.target,
          () => operations.remove(call.input, call.signal, call.remainingTimeoutMs),
          true,
        ),
      ),
    'session.rename': (call) =>
      atTarget('session.rename', addressOf(call.input.target), call, () =>
        mutate(
          call.principal,
          call.input.target,
          () => operations.rename(call.input, call.signal, call.remainingTimeoutMs),
          true,
        ),
      ),
    'session.keys': (call) =>
      atTarget('session.keys', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.keys(
            call.input,
            parsePrincipal(call.principal),
            call.signal,
            call.remainingTimeoutMs,
          ),
        ),
      ),
    'turn.interrupt': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.interrupt(input, signal)),
    'native.read': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.native(input);
    },
    'command.list': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.commands(input);
    },
    'mcp.list': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.mcpServers(input);
    },
    'mcp.control': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.mcpControl(input, signal)),
    'background.stop': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.backgroundStop(input, signal)),
    'session.rewind': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.rewind(input, signal)),
    'command.run': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.command(input, signal)),
    'permission.read': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.permissionRead(input);
    },
    'permission.update': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.permissionUpdate(input, signal)),
    'permission.mode': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.permissionMode(input, signal)),
    'model.list': ({ input, signal, principal }) => {
      if (input.target !== undefined) {
        scopeTarget(principal, input.target);
      } else {
        const caller = parsePrincipal(principal);
        if (caller.kind === 'app-grant') {
          const grant = requireActiveAppGrant(m, caller);
          if (grant === null) {
            throw refusals.errors.UNAUTHORIZED({ message: 'App grant is revoked or expired' });
          }
          assertProfileAllowedForGrant(grant, input.runtime ?? 'codex', input.profile);
        }
      }
      return operations.models(input, signal);
    },
    'native.respond': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.respond(input, signal)),
    'session.wait': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.wait(input, signal);
    },
  });
  const events = createControlEventsService({
    m,
    publisher,
    external,
    accounts,
    grantStreams,
    operations,
    parsePrincipal,
    scopeTarget,
  });
  const host = createControlHostService(m, grantStreams, {
    ...hostOptions,
    accounts,
    onProviderBinUpdated: () => {
      catalog.invalidate();
      hostOptions.onProviderBinUpdated?.();
    },
  });
  // A fleet reader on another machine, relayed by `stitchmux _peer-read`: answered here, where the
  // caches that make building the rows cheap are warm.
  const measure = dependencies.measure ?? (<T>(_name: string, run: () => T) => run());
  const peerRead = implement(peerReadContract, {
    list: ({ input }) =>
      measure('control/peer-list', async () =>
        peerListAnswer(m, input.known, await dependencies.peerRows?.()),
      ),
    identities: ({ input }) =>
      measure('control/peer-identities', () => peerIdentitiesAnswer(m, input.known)),
    'chat-log': ({ input }) =>
      measure('control/peer-chat-log', () => peerChatLogAnswer(m, input.limit, input.known)),
  });
  return {
    services: [service, events, host, peerRead],
    service,
    host,
    accounts,
    mutations,
    waits,
    reads,
    catalog,
    machineUsage,
  };
}
