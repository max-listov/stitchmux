import { createHash } from 'node:crypto';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { refusals } from '../control/schema/refusals.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';
import type { MessageAttribution, MessageOrigin, NotificationAudience } from './originSchema.ts';

function refuseOrigin(reason: string): never {
  log.warn({ msg: 'message origin admission refused', reason });
  throw refusals.errors.ORIGIN_REFUSED({ message: 'Message origin or audience is not authorized' });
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

/** Built-in local terminal client application identity and channel for `stitchmux attach`. */
export const TERMINAL_CLIENT_APPLICATION_ID = 'stitchmux-terminal';
export const TERMINAL_CLIENT_CHANNEL_ID = 'attach';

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
  const configured = machine.messageApplications[attribution.applicationId];
  const binding =
    configured ??
    (principal.kind === 'service' &&
    principal.transport === 'local' &&
    attribution.applicationId === TERMINAL_CLIENT_APPLICATION_ID
      ? builtinTerminalBinding(machine)
      : undefined);
  if (principal.kind !== 'service' && principal.kind !== 'app-grant')
    refuseOrigin('unsupported-ingress');
  if (principal.kind === 'app-grant' && attribution.applicationId !== principal.appId)
    refuseOrigin('app-grant-mismatch');
  if (!binding) refuseOrigin('unknown-application');
  if (!binding.callers.includes(principal.machine)) refuseOrigin('caller-not-bound');
  if (!binding.channels.includes(attribution.channelId)) refuseOrigin('channel-not-bound');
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
