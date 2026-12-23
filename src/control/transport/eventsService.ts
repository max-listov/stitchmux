import { implement } from 'stitchkit/server';
import type { ChatPrincipal } from '../../chat/identitySchema.ts';
import type { ExternalStatusPublisher } from '../../external/residentPublisher.ts';
import type { MachineConfig, ManagedPeer } from '../../types.ts';
import type { GrantStreamRegistry } from '../grants/streams.ts';
import type { AccountPublisher } from '../host/accountPublisher.ts';
import { subscribeControlNative } from '../nativeFeed.ts';
import type { ControlOperations } from '../operations.ts';
import type { ControlPublisher } from '../publisher.ts';
import { controlEventsContract } from '../schema/eventsContract.ts';
import { refusals } from '../schema/refusals.ts';

export interface ControlEventsServiceDependencies {
  m: MachineConfig;
  publisher: ControlPublisher;
  external: ExternalStatusPublisher;
  accounts: AccountPublisher;
  grantStreams: GrantStreamRegistry;
  operations: ControlOperations;
  parsePrincipal: (principal: unknown) => ChatPrincipal;
  scopeTarget: (principal: unknown, target: ManagedPeer) => ChatPrincipal;
}

export function createControlEventsService({
  m,
  publisher,
  external,
  accounts,
  grantStreams,
  operations,
  parsePrincipal,
  scopeTarget,
}: ControlEventsServiceDependencies) {
  return implement(controlEventsContract, {
    watch: ({ signal, principal }) => {
      const caller = parsePrincipal(principal);
      if (caller.kind !== 'app-grant') return publisher.subscribe(signal);
      const tracked = grantStreams.track(caller.grantId, signal);
      const stream = publisher.subscribeForGrant(m, caller.grantId, tracked.signal);
      return (async function* () {
        try {
          for await (const snapshot of stream) yield snapshot;
        } finally {
          tracked.release();
        }
      })();
    },
    watchAccounts: ({ signal, principal }) => {
      const caller = parsePrincipal(principal);
      if (caller.kind === 'service' && caller.transport === 'local') {
        return accounts.subscribe(signal);
      }
      if (caller.kind !== 'app-grant') {
        throw refusals.errors.FORBIDDEN({
          message: 'Account subscriptions require local owner IPC or an App Grant',
        });
      }
      const tracked = grantStreams.track(caller.grantId, signal);
      const stream = accounts.subscribeForGrant(m, caller.grantId, tracked.signal);
      return (async function* () {
        try {
          for await (const snapshot of stream) yield snapshot;
        } finally {
          tracked.release();
        }
      })();
    },
    watchExternal: ({ signal }) => external.subscribe(signal),
    watchNative: ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      if (caller.kind !== 'app-grant') {
        return subscribeControlNative(m, input.target, input.cursor, signal);
      }
      const tracked = grantStreams.track(caller.grantId, signal);
      const stream = subscribeControlNative(
        m,
        input.target,
        input.cursor,
        tracked.signal,
      );
      return (async function* () {
        try {
          for await (const frame of stream) yield frame;
        } finally {
          tracked.release();
        }
      })();
    },
    watchTranscript: ({ input, signal, principal }) => {
      const caller = scopeTarget(principal, input.target);
      if (caller.kind !== 'app-grant')
        return operations.followTranscript(input, caller, signal);
      const tracked = grantStreams.track(caller.grantId, signal);
      const stream = operations.followTranscript(input, caller, tracked.signal);
      return (async function* () {
        try {
          yield* stream;
        } finally {
          tracked.release();
        }
      })();
    },
    watchIdentities: ({ input, signal }) => operations.followIdentities(input, signal),
    watchChatLog: ({ input, signal }) => operations.followChatLog(input, signal),
    search: (call) => operations.search(call, call.principal),
  });
}
