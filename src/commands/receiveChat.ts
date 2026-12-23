import { supportsManagedInput } from '../agent/index.ts';
import { hasAuthenticatedRemoteAncestor } from '../chat/auth.ts';
import { resolveCodexAppPeer } from '../chat/codexApp.ts';
import {
  COMMUNICATION_AUTHORIZATION_HELP,
  requireCommunicationAuthorization,
} from '../chat/communicationAuthorization.ts';
import { managedPeer, principalLabel, targetLabel } from '../chat/identity.ts';
import { appendMessageOnce } from '../chat/ledger.ts';
import { assertExpected } from '../chat/letterParties.ts';
import { ChatMessageSchema } from '../chat/messageSchema.ts';
import { principalOrigin } from '../chat/origin.ts';
import {
  acceptedDespiteNote,
  exhaustedRefusal,
  localPlans,
  planStanding,
  refusesAtPlanLimit,
  unknownPlanNote,
} from '../chat/planStanding.ts';
import { chatEnabledFor } from '../config/chat.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { processEnv } from '../env.ts';
import { RECEIVE_REFUSED_EXIT } from '../fleet/flush.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import type { ChatMessage } from '../types.ts';

/** Transport-only v2 receiver. Old binaries reject the unknown verb before appending anything. */
export async function cmdReceiveChat(
  transportAuthenticated?: boolean,
  rawInput?: string,
): Promise<number> {
  const machine = loadMachineConfig();
  if (processEnv.STITCHMUX_SESSION !== undefined) {
    console.error('chat receive is transport-only');
    return 1;
  }
  if (!(transportAuthenticated ?? hasAuthenticatedRemoteAncestor(machine))) {
    console.error('chat receive is only admitted from an authenticated remote transport');
    return 1;
  }
  let message: ChatMessage;
  try {
    message = ChatMessageSchema.parse(JSON.parse(rawInput ?? (await Bun.stdin.text())));
  } catch {
    console.error('chat receive: invalid v2 envelope');
    return 1;
  }
  if (message.to.kind !== 'managed' && message.to.kind !== 'codex-app') {
    console.error('chat receive: remote owner target is not allowed');
    return 1;
  }
  try {
    // Raw envelopes cannot attest a human application channel; that exception is admitted only
    // by the control service against its local application bindings.
    requireCommunicationAuthorization(
      message.from,
      principalOrigin(message.from),
      message.communicationAuthorization,
    );
    if (
      message.communicationAuthorization?.basis !== 'user-instruction' &&
      message.communicationReceipt === undefined
    )
      throw new Error('Referenced authorization requires the originating host receipt');
  } catch {
    console.error(
      `chat receive: communicationAuthorization is required; referenced bases also require the originating host receipt. ${COMMUNICATION_AUTHORIZATION_HELP}`,
    );
    return 1;
  }
  if (message.to.machine !== machine.rcPrefix) {
    console.error(
      `chat receive: target machine mismatch (${message.to.machine} != ${machine.rcPrefix})`,
    );
    return 1;
  }
  let planNote: string | null = null;
  let targetGeneration: string | undefined;
  if (message.to.kind === 'managed') {
    const sessions = loadSessions(machine);
    const session = findSession(sessions, message.to.session);
    if (!session) {
      console.error(
        `chat receive: target session '${message.to.session}' no longer exists`,
      );
      return 1;
    }
    const current = managedPeer(machine.rcPrefix, session);
    const mismatch = assertExpected(current, message.to.agent, message.to.threadId);
    if (mismatch !== null) {
      console.error(`chat receive: ${mismatch}`);
      return 1;
    }
    if (
      message.registrationGeneration !== undefined &&
      message.registrationGeneration !== session.registrationGeneration
    ) {
      console.error('chat receive: target registration generation mismatch');
      return 1;
    }
    targetGeneration = session.registrationGeneration;
    if (!chatEnabledFor(session, machine) || !supportsManagedInput(session)) {
      console.error(`chat receive: target '${session.name}' cannot receive chat`);
      return 1;
    }
    const plans = localPlans(machine, sessions);
    const standing = planStanding(
      plans.accountOf(session.name),
      message.notBefore === null ? null : Date.parse(message.notBefore),
    );
    if (
      standing.kind === 'exhausted' &&
      refusesAtPlanLimit(machine, message.despitePlanLimit === true)
    ) {
      // `--after` is local-only, so a timed resend is not offered to a sender on another machine.
      const refusal = await exhaustedRefusal(
        machine,
        sessions,
        session,
        standing,
        plans,
        {
          timedHint: false,
        },
      );
      console.error(`chat receive: ${refusal}`);
      return RECEIVE_REFUSED_EXIT;
    }
    planNote =
      standing.kind === 'exhausted'
        ? acceptedDespiteNote(session.name, standing)
        : unknownPlanNote(session.name, standing);
  } else {
    try {
      const current = await resolveCodexAppPeer(machine, message.to.threadId);
      const mismatch = assertExpected(current, message.to.agent, message.to.threadId);
      if (mismatch !== null) {
        console.error(`chat receive: ${mismatch}`);
        return 1;
      }
    } catch (error) {
      console.error(
        `chat receive: App thread unavailable (${error instanceof Error ? error.message : String(error)})`,
      );
      return 1;
    }
  }
  const admitted: ChatMessage =
    message.registrationGeneration === undefined && targetGeneration !== undefined
      ? { ...message, registrationGeneration: targetGeneration }
      : message;
  if (!(await appendMessageOnce(machine, admitted))) {
    console.log(`already delivered (${message.id}) — retry ignored`);
    return 0;
  }
  console.log(`accepted ${principalLabel(message.from)} → ${targetLabel(message.to)}`);
  if (planNote !== null) console.log(`note — ${planNote}`);
  return 0;
}
