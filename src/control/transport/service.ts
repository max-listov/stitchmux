import type { ApplicationAdmission } from 'stitchkit/application';
import { implement } from 'stitchkit/server';
import { isLocalOwner, sameTarget } from '../../chat/identity.ts';
import type { ChatPrincipal } from '../../chat/identitySchema.ts';
import { ChatPrincipalSchema } from '../../chat/identitySchema.ts';
import {
  applicationAuthorityCapabilities,
  authorizeApplicationMutation,
  openApplicationAuthority,
  requireApplicationAuthority,
  updateApplicationAuthority,
} from '../../delegation/application.ts';
import { delegationRefused } from '../../delegation/refusal.ts';
import type { ExternalStatusPublisher } from '../../external/residentPublisher.ts';
import { routeFor } from '../../fleet/address.ts';
import {
  peerChatLogAnswer,
  peerIdentitiesAnswer,
  peerListAnswer,
} from '../../fleet/peerRead.ts';
import { peerReadContract } from '../../fleet/peerReadContract.ts';
import { findSession, loadSessions } from '../../session/registry.ts';
import type { MachineConfig, ManagedPeer } from '../../types.ts';
import type { DiscoverRootsOptions } from '../../usage/summary/roots.ts';
import {
  type ControlHostServiceOptions,
  createControlHostService,
} from '../grants/hostService.ts';
import {
  assertProfileAllowedForGrant,
  assertSessionInPrincipalScope,
  filterControlSnapshotForGrant,
  profileAllowedForGrant,
  requireActiveAppGrant,
} from '../grants/policy.ts';
import { GrantStreamRegistry } from '../grants/streams.ts';
import { AccountPublisher } from '../host/accountPublisher.ts';
import { effectiveMachineConfig } from '../host/profileConfig.ts';
import { sentAbroadBy } from '../messageNow.ts';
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
  const { operations, mutations, waits, reads, catalog, machineUsage } =
    createControlOperations(m, publisher, external, upstream, {
      ...dependencies,
      ...(hostOptions.currentMachine === undefined
        ? {}
        : { currentMachine: hostOptions.currentMachine }),
    });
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
  /** Whose history a caller may count: a person's all of it, an application's what its grant allows. */
  const ownUsage = (
    principal: unknown,
    asked?: string,
  ): DiscoverRootsOptions | undefined => {
    const caller = parsePrincipal(principal);
    if (caller.kind !== 'app-grant') return undefined;
    const grant = requireActiveAppGrant(m, caller);
    if (grant === null) {
      throw refusals.errors.UNAUTHORIZED({ message: 'App grant is revoked or expired' });
    }
    if (grant.scope !== 'all') {
      throw refusals.errors.FORBIDDEN({
        message: 'Machine usage summary requires an App Grant with scope "all"',
      });
    }
    if (asked !== undefined && asked !== m.rcPrefix) {
      throw refusals.errors.FORBIDDEN({
        message: 'An App Grant reads the usage of its own machine',
      });
    }
    return {
      allowProfile: (provider, profileLabel) =>
        profileAllowedForGrant(machine(), grant, provider, profileLabel),
    };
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
  const atTarget = async <K extends ForwardedOperation>(
    key: K,
    address: string,
    call: {
      input: ForwardedInput<K>;
      principal?: unknown;
      signal?: AbortSignal;
      remainingTimeoutMs?: RemainingBudget;
    },
    here: () => ForwardedOutput<K> | Promise<ForwardedOutput<K>>,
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
  const machine = () => effectiveMachineConfig(m, hostOptions.currentMachine);
  const addressOf = (target: { machine: string; session: string }) =>
    `${target.machine}:${target.session}`;
  const service = implement(controlContract, {
    'daemon.performance': operations.performance,
    'daemon.performance.configure': ({ input, signal }) =>
      operations.performanceConfigure(input, signal),
    'terminal.prompt': (call) =>
      atTarget('terminal.prompt', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.terminalPrompt(call.input.target);
      }),
    'terminal.respond': (call) =>
      atTarget('terminal.respond', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.terminalRespond(call.input, call.signal);
      }),
    'terminal.model': (call) =>
      atTarget('terminal.model', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.terminalModel(call.input, call.signal);
      }),
    'terminal.interrupt': (call) =>
      atTarget('terminal.interrupt', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.terminalInterrupt(call.input, call.signal);
      }),
    'usage.read': ({ input, signal, principal }) => {
      scopeAddress(principal, input.address);
      return operations.usage(input, signal);
    },
    'usage.list': ({ input, signal }) => operations.usageList(input, signal),
    'usage.summary': ({ input, signal, principal }) =>
      operations.usageSummary(input, signal, ownUsage(principal, input.machine)),
    'usage.pace': ({ input, signal, principal }) =>
      operations.usagePace(input, signal, ownUsage(principal, input.machine)),
    'identity.whois': ({ input, signal }) => operations.whois(input, signal),
    'identity.list': ({ input, signal }) => operations.identities(input, signal),
    'chat.log': ({ input, signal }) => operations.chatLog(input, signal),
    'fleet.list': ({ signal }) => operations.fleet(signal),
    'message.read': (call) =>
      atTarget('message.read', call.input.address, call, () => {
        scopeAddress(call.principal, call.input.address);
        return operations.exactMessage(call.input, call.signal, call.remainingTimeoutMs);
      }),
    'project.picture': (call) =>
      atTarget('project.picture', call.input.address, call, () => {
        scopeAddress(call.principal, call.input.address);
        return operations.projectPicture(
          call.input,
          call.signal,
          call.remainingTimeoutMs,
        );
      }),
    'letter.list': ({ input, principal }) =>
      operations.sentLetters(input, parsePrincipal(principal)),
    'letter.send': ({ input, principal }) =>
      operations.sendLetter(input, parsePrincipal(principal)),
    'external.history': ({ input, signal }) => operations.externalHistory(input, signal),
    'external.message': ({ input, signal }) => operations.externalMessage(input, signal),
    'external.capabilities': ({ input, signal }) =>
      operations.externalCapabilities(input, signal),
    'external.discover': ({ input, principal, signal, remainingTimeoutMs }) =>
      operations.externalDiscover(
        input,
        parsePrincipal(principal),
        signal,
        remainingTimeoutMs,
      ),
    'external.adopt': ({ input, principal, signal, remainingTimeoutMs }) =>
      operations.externalAdopt(
        input,
        parsePrincipal(principal),
        signal,
        remainingTimeoutMs,
      ),
    'message.cancel': (call) => {
      const { target, messageId } = call.input;
      const caller = parsePrincipal(call.principal);
      const here = () => operations.messageCancel(call.input, caller, call.signal);
      if (target === undefined || target.machine === m.rcPrefix) return here();
      // As with `message.now`, but a withdrawal is only the sender's, whoever sits at the machine.
      if (!sentAbroadBy(m, messageId, caller))
        return { messageId, outcome: 'not-yours' as const };
      return atTarget('message.cancel', addressOf(target), call, here);
    },
    'message.now': (call) => {
      const { target, messageId } = call.input;
      // The far machine takes this machine's word for who asks, so it is checked here.
      if (target.machine !== m.rcPrefix) {
        const caller = parsePrincipal(call.principal);
        if (!isLocalOwner(caller) && !sentAbroadBy(m, messageId, caller))
          return { messageId, outcome: 'not-yours' as const };
      }
      return atTarget('message.now', addressOf(target), call, () => {
        const caller = scopeTarget(call.principal, target);
        return operations.messageNow(call.input, caller, call.signal);
      });
    },
    'message.operation': ({ input, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.messageOperation(input, caller);
    },
    'message.pending': (call) =>
      atTarget('message.pending', addressOf(call.input.target), call, () => {
        const caller = scopeTarget(call.principal, call.input.target);
        return operations.messagePending(call.input, caller, call.signal);
      }),
    'transcript.read': (call) =>
      atTarget('transcript.read', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.transcript(call.input, call.signal);
      }),
    'transcript.image': (call) =>
      atTarget('transcript.image', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.transcriptImage(
          call.input,
          call.signal,
          call.remainingTimeoutMs,
        );
      }),
    'history.read': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.history(input, signal);
    },
    'context.handoff': ({ input, signal, principal }) => {
      scopeTarget(principal, input.target);
      return operations.handoff(input, signal);
    },
    'context.compact': (call) =>
      atTarget('context.compact', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.compact(call.input, call.signal),
        ),
      ),
    'context.operation': ({ input, principal }) => {
      scopeTarget(principal, input.target);
      return operations.contextOperation(input);
    },
    'session.fork': (call) =>
      atTarget('session.fork', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.fork(call.input, call.signal, parsePrincipal(call.principal)),
        ),
      ),
    'turn.steer': (call) =>
      atTarget('turn.steer', addressOf(call.input.target), call, () => {
        const caller = scopeTarget(call.principal, call.input.target);
        return operations.steer(call.input, caller, call.signal);
      }),
    'turn.steering-operation': ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      return operations.steeringOperation(input, caller, signal);
    },
    'selection.read': (call) =>
      atTarget('selection.read', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.selection(call.input, call.signal);
      }),
    'selection.update': (call) =>
      atTarget('selection.update', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.select(call.input, call.signal),
        ),
      ),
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
      return grant === null
        ? snapshot
        : filterControlSnapshotForGrant(m, grant, snapshot);
    },
    'external.list': operations.external,
    'session.get': (call) =>
      atTarget('session.get', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.get(call.input);
      }),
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
    'session.archive': (call) =>
      atTarget('session.archive', addressOf(call.input.target), call, () =>
        mutate(
          call.principal,
          call.input.target,
          () => operations.archive(call.input, call.signal),
          true,
        ),
      ),
    'message.send': (call) =>
      atTarget('message.send', addressOf(call.input.target), call, () => {
        const caller = scopeTarget(call.principal, call.input.target);
        return operations.message(
          call.input,
          caller,
          call.signal,
          call.remainingTimeoutMs,
        );
      }),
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
          controlTarget(m, caller).registrationGeneration !==
            input.parent.registrationGeneration)
      )
        delegationRefused('Caller is not the delegated parent');
      authorizeApplicationMutation(m, caller, input.target, true);
      const rootAuthority = controlTarget(m, input.target, caller).delegation
        ?.applicationAuthority;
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
    'turn.interrupt': (call) =>
      atTarget('turn.interrupt', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.interrupt(call.input, call.signal),
        ),
      ),
    'native.read': (call) =>
      atTarget('native.read', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.native(call.input);
      }),
    'command.list': (call) =>
      atTarget('command.list', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.commands(call.input);
      }),
    'mcp.list': (call) =>
      atTarget('mcp.list', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.mcpServers(call.input);
      }),
    'mcp.control': (call) =>
      atTarget('mcp.control', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.mcpControl(call.input, call.signal),
        ),
      ),
    'background.stop': (call) =>
      atTarget('background.stop', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.backgroundStop(call.input, call.signal),
        ),
      ),
    'session.rewind': (call) =>
      atTarget('session.rewind', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.rewind(call.input, call.signal),
        ),
      ),
    'command.run': (call) =>
      atTarget('command.run', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.command(call.input, call.signal),
        ),
      ),
    'permission.read': (call) =>
      atTarget('permission.read', addressOf(call.input.target), call, () => {
        scopeTarget(call.principal, call.input.target);
        return operations.permissionRead(call.input);
      }),
    'permission.update': (call) =>
      atTarget('permission.update', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.permissionUpdate(call.input, call.signal),
        ),
      ),
    'permission.mode': ({ input, signal, principal }) =>
      mutate(principal, input.target, () => operations.permissionMode(input, signal)),
    'model.list': (call) => {
      const { input, signal, principal } = call;
      const { target } = input;
      if (target !== undefined) {
        return atTarget('model.list', addressOf(target), call, () => {
          scopeTarget(principal, target);
          return operations.models(input, signal);
        });
      }
      const caller = parsePrincipal(principal);
      if (caller.kind === 'app-grant') {
        const grant = requireActiveAppGrant(m, caller);
        if (grant === null) {
          throw refusals.errors.UNAUTHORIZED({
            message: 'App grant is revoked or expired',
          });
        }
        assertProfileAllowedForGrant(
          machine(),
          grant,
          input.runtime ?? 'codex',
          input.profile,
        );
      }
      return operations.models(input, signal);
    },
    'native.respond': (call) =>
      atTarget('native.respond', addressOf(call.input.target), call, () =>
        mutate(call.principal, call.input.target, () =>
          operations.respond(call.input, call.signal),
        ),
      ),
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
        peerListAnswer(machine(), input.known, await dependencies.peerRows?.()),
      ),
    identities: ({ input }) =>
      measure('control/peer-identities', () =>
        peerIdentitiesAnswer(machine(), input.known),
      ),
    'chat-log': ({ input }) =>
      measure('control/peer-chat-log', () =>
        peerChatLogAnswer(machine(), input, input.known),
      ),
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
