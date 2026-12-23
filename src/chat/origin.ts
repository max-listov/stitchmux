import { createHash } from 'node:crypto';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { findActiveAppGrantById } from '../control/grants/store.ts';
import { refusals } from '../control/schema/refusals.ts';
import type { ChatMessage, ChatPrincipal, MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';
import {
  grantOriginRevision,
  type MessageAttribution,
  type MessageOrigin,
  type NotificationAudience,
  TERMINAL_CLIENT_APPLICATION_ID,
  TERMINAL_CLIENT_CHANNEL_ID,
} from './originSchema.ts';

function refuseOrigin(reason: string): never {
  log.warn({ msg: 'message origin admission refused', reason });
  throw refusals.errors.ORIGIN_REFUSED({
    message: 'Message origin or audience is not authorized',
  });
}

export function principalOrigin(principal: ChatPrincipal): MessageOrigin {
  const runtime = principal.kind === 'managed' || principal.kind === 'codex-app';
  return {
    ingress:
      principal.kind === 'service'
        ? principal.transport === 'local'
          ? 'local-control'
          : 'service'
        : principal.kind === 'app-grant'
          ? 'local-control'
          : principal.kind,
    actor: runtime ? 'agent' : 'unknown',
    assurance: runtime ? 'runtime-identity' : 'unknown',
    application: null,
  };
}

function builtinTerminalBinding(
  machine: MachineConfig,
): MachineConfig['messageApplications'][string] {
  return {
    revision: 'builtin',
    callers: [machine.rcPrefix],
    channels: [TERMINAL_CLIENT_CHANNEL_ID],
    actors: ['human'],
    ownerNotifications: false,
  };
}

export function admitMessageOrigin(
  machine: MachineConfig,
  principal: ChatPrincipal,
  attribution: MessageAttribution | undefined,
  notification: NotificationAudience,
): MessageOrigin {
  const origin = principalOrigin(principal);
  if (attribution === undefined) {
    if (notification === 'owner') refuseOrigin('missing-application-binding');
    return origin;
  }
  if (principal.kind !== 'service' && principal.kind !== 'app-grant')
    refuseOrigin('unsupported-ingress');
  let binding: MachineConfig['messageApplications'][string] | undefined;
  if (principal.kind === 'app-grant') {
    if (attribution.applicationId !== principal.appId) refuseOrigin('app-grant-mismatch');
    const activeGrant = findActiveAppGrantById(machine, principal.grantId);
    if (activeGrant === null) refuseOrigin('grant-inactive');
    if (activeGrant.appId !== principal.appId) refuseOrigin('app-grant-mismatch');
    if (activeGrant.messageOrigin !== undefined) {
      if (activeGrant.appId === TERMINAL_CLIENT_APPLICATION_ID)
        refuseOrigin('reserved-application-id');
      if (activeGrant.messageOrigin.revision !== grantOriginRevision(activeGrant.grantId))
        refuseOrigin('invalid-grant-binding');
      binding = {
        revision: activeGrant.messageOrigin.revision,
        callers: [machine.rcPrefix],
        channels: activeGrant.messageOrigin.channels,
        actors: activeGrant.messageOrigin.actors,
        ownerNotifications: false,
      };
    } else {
      binding = machine.messageApplications[attribution.applicationId];
    }
  } else {
    const configured = machine.messageApplications[attribution.applicationId];
    binding =
      configured ??
      (principal.transport === 'local' &&
      attribution.applicationId === TERMINAL_CLIENT_APPLICATION_ID
        ? builtinTerminalBinding(machine)
        : undefined);
  }
  if (!binding) refuseOrigin('unknown-application');
  if (!binding.callers.includes(principal.machine)) refuseOrigin('caller-not-bound');
  if (!binding.channels.includes(attribution.channelId))
    refuseOrigin('channel-not-bound');
  if (!binding.actors.includes(attribution.actor)) refuseOrigin('actor-not-allowed');
  if (notification === 'owner' && !binding.ownerNotifications)
    refuseOrigin('owner-notifications-not-allowed');
  return {
    ...origin,
    actor: attribution.actor,
    assurance: 'application-attested',
    application: {
      ...attribution,
      revision: binding.revision,
      digest: createHash('sha256').update(stableJson(binding)).digest('hex'),
    },
  };
}

/**
 * Whether a host-configured `messageApplications` binding explicitly opts this human UI message
 * into clean prompt delivery without the `[application input via ...]` wrapper.
 *
 * Fail-closed: requires `from.kind === 'service'`, `task === null`, `onBehalfOf === null`,
 * `application-attested` `actor === 'human'`, and a matching host `messageApplications` binding
 * with `rawHumanPrompt: true`. Peer mail, unknown ingress, App Grants, agent/application actors,
 * and task-tagged messages always retain their framing tags.
 */
export function allowsRawHumanPrompt(
  machine: Pick<MachineConfig, 'messageApplications'>,
  msg: Pick<ChatMessage, 'from' | 'origin' | 'task' | 'onBehalfOf'>,
): boolean {
  if (msg.from.kind !== 'service') return false;
  if (msg.task !== null || msg.onBehalfOf !== null) return false;
  const origin = msg.origin;
  if (
    origin?.assurance !== 'application-attested' ||
    origin.actor !== 'human' ||
    origin.application === null
  ) {
    return false;
  }
  const binding = machine.messageApplications[origin.application.applicationId];
  if (binding?.rawHumanPrompt !== true) return false;
  return (
    binding.revision === origin.application.revision &&
    binding.callers.includes(msg.from.machine) &&
    binding.channels.includes(origin.application.channelId) &&
    binding.actors.includes('human')
  );
}
