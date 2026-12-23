import { createServiceFetch, createWireClient } from '@stitchwire/client';
import type { z } from 'zod';
import { managedPeer } from '../chat/identity.ts';
import { loadMachineConfig } from '../config/machine.ts';
import type { ControlSnapshotSchema } from '../control/schema/core.ts';
import { createUnaryControlClient } from '../control/transport/boundary.ts';
import { wireControlDescriptor } from '../control/wire/descriptor.ts';
import { routeFor } from '../fleet/address.ts';
import { forwardIfRemote } from '../fleet/forward.ts';
import { isRemotePeer, remoteSocketPath } from '../fleet/remoteTransport.ts';
import { hasNativeRuntime, hasNoComposer } from '../runtime/modes.ts';
import { tmuxAttachRefusal } from '../session/host.ts';
import { hasTmuxHost } from '../session/hostKind.ts';
import { findSession, loadSessions, setSessionPinned } from '../session/registry.ts';
import { sleepSessionByName } from '../session/sleep/operations.ts';
import { wakeBeforeAttach, wakeSessionByName } from '../session/sleep/wake.ts';
import { WAKE_COMMAND_TIMEOUT_MS } from '../session/sleep/wakeBudget.ts';
import { attachTmux, cleanTerminalForAttach } from '../tmux/attach.ts';
import { hasTmuxSession } from '../tmux/tmux.ts';
import { runNativeClient } from '../tui/native/run.tsx';
import type { DetailMode } from '../tui/native/types.ts';
import type { MachineConfig } from '../types.ts';
import { parseFlags } from './flags.ts';
import { refusesSelf } from './guard.ts';

export async function cmdSleep(args: string[]): Promise<number> {
  const flags = parseFlags('sleep', args, [1, 1]);
  const target = flags.required(0);
  const force = flags.bool('force');
  const fwd = await forwardIfRemote(target, 'sleep', force ? ['--force'] : [], {
    timeoutMs: 60_000,
  });
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  if (refusesSelf('sleep', name, force)) return 1;
  try {
    const receipt = await sleepSessionByName(m, name, { forcePolicy: force });
    if (receipt.release === 'unsupported') {
      console.error(`cannot sleep ${name}: provider does not support sleep`);
      return 1;
    }
    console.log(receipt.duplicate ? `${name} is already sleeping` : `sleeping ${name}`);
    return 0;
  } catch (error) {
    console.error(
      `cannot sleep ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

export async function cmdWake(args: string[]): Promise<number> {
  const flags = parseFlags('wake', args, [1, 1]);
  const target = flags.required(0);
  const fwd = await forwardIfRemote(target, 'wake', [], {
    timeoutMs: WAKE_COMMAND_TIMEOUT_MS,
  });
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  try {
    const { woke } = await wakeSessionByName(m, name);
    console.log(woke ? `woke ${name}` : `${name} is already awake`);
    return 0;
  } catch (error) {
    console.error(
      `cannot wake ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

export async function cmdPin(args: string[], pinned: boolean): Promise<number> {
  const verb = pinned ? 'pin' : 'unpin';
  const flags = parseFlags(verb, args, [1, 1]);
  const target = flags.required(0);
  const fwd = await forwardIfRemote(target, verb, [], { timeoutMs: 30_000 });
  if (fwd.done) return fwd.code;
  const { session: name, m } = fwd;
  const session = findSession(loadSessions(m), name);
  if (!session) {
    console.error(`unknown session: ${name}`);
    return 1;
  }
  if (session.archived) {
    console.error(`cannot ${verb} ${name}: session is archived`);
    return 1;
  }
  await setSessionPinned(m, name, pinned);
  console.log(pinned ? `pinned ${name}` : `unpinned ${name}`);
  return 0;
}

export interface AttachDeps {
  readonly isTTY?: () => boolean;
  readonly runNative?: typeof runNativeClient;
  readonly listRemote?: (
    m: MachineConfig,
    machine: string,
  ) => Promise<z.output<typeof ControlSnapshotSchema>>;
}

async function fetchRemoteSnapshot(
  m: MachineConfig,
  machine: string,
): Promise<z.output<typeof ControlSnapshotSchema>> {
  const wire = createWireClient({ socketPath: remoteSocketPath(m) });
  try {
    const client = createUnaryControlClient(
      createServiceFetch(wire, {
        to: machine,
        baseUrl: 'http://stitchmux.local',
        descriptor: wireControlDescriptor,
      }),
      { timeoutMs: 15_000 },
    );
    return await client['session.list']();
  } finally {
    wire.close();
  }
}

async function attachRemoteNative(
  m: MachineConfig,
  machine: string,
  sessionName: string,
  targetLabel: string,
  autoWake: boolean,
  detail: DetailMode,
  deps: AttachDeps,
): Promise<number> {
  if (!isRemotePeer(m, machine)) {
    console.error(
      `cannot attach to remote session '${targetLabel}': machine '${machine}' is not configured in remoteTransport.peers`,
    );
    return 1;
  }
  const isInteractive = deps.isTTY
    ? deps.isTTY()
    : Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isInteractive) {
    console.error(
      `cannot attach ${targetLabel}: interactive terminal (TTY) is required for native client`,
    );
    return 1;
  }
  let snapshot: z.output<typeof ControlSnapshotSchema>;
  try {
    snapshot = await (deps.listRemote ?? fetchRemoteSnapshot)(m, machine);
  } catch (error) {
    console.error(
      `cannot reach remote machine '${machine}': ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  if (snapshot.status !== 'live') {
    console.error(
      `cannot attach ${targetLabel}: remote daemon status is '${snapshot.status}'${snapshot.reason ? ` (${snapshot.reason})` : ''}`,
    );
    return 1;
  }
  const row = snapshot.sessions.find((item) => item.identity.session === sessionName);
  if (!row) {
    const omittedHint =
      snapshot.omitted > 0
        ? ` (${snapshot.omitted} sessions omitted by remote snapshot)`
        : '';
    console.error(`unknown session: ${targetLabel}${omittedHint}`);
    return 1;
  }
  if (!row.capabilities.start) {
    console.error(`cannot attach ${targetLabel}: session is archived`);
    return 1;
  }
  if (row.runtime === 'cli') {
    console.error(
      `cannot attach to remote CLI session '${targetLabel}': remote tmux panes require SSH`,
    );
    return 1;
  }
  return (deps.runNative ?? runNativeClient)({
    m,
    target: row.identity,
    isRemote: true,
    autoWake,
    detail,
  });
}

export async function cmdAttach(args: string[], deps: AttachDeps = {}): Promise<number> {
  const flags = parseFlags('attach', args, [1, 1]);
  const target = flags.required(0);
  const noWake = flags.bool('no-wake');
  const verbose = flags.bool('verbose');
  const compact = flags.bool('compact');
  if (verbose && compact) {
    console.error('cannot pass both --verbose and --compact');
    return 1;
  }
  const m = loadMachineConfig();
  const autoWake = noWake ? false : m.terminalClient.autoWake;
  const detail: DetailMode = verbose
    ? 'verbose'
    : compact
      ? 'compact'
      : m.terminalClient.detail;
  const route = routeFor(target, m);
  if (route.kind === 'error') {
    console.error(route.message);
    return 1;
  }
  if (route.kind === 'remote') {
    return attachRemoteNative(
      m,
      route.machine,
      route.session,
      target,
      autoWake,
      detail,
      deps,
    );
  }
  const name = route.session;
  const session = findSession(loadSessions(m), name);
  if (!session) {
    console.error(`unknown session: ${name}`);
    return 1;
  }
  if (session.archived) {
    console.error(`cannot attach ${name}: session is archived`);
    return 1;
  }
  // Headless native sessions (antigravity, claude native, opencode, custom) always open the
  // interactive native terminal client, even when a pre-upgrade legacy tmux pane exists.
  if (hasNoComposer(session) && hasNativeRuntime(session)) {
    const isInteractive = deps.isTTY
      ? deps.isTTY()
      : Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!isInteractive) {
      console.error(
        `cannot attach ${name}: interactive terminal (TTY) is required for native client`,
      );
      return 1;
    }
    return (deps.runNative ?? runNativeClient)({
      m,
      target: managedPeer(m.rcPrefix, session),
      isRemote: false,
      autoWake,
      detail,
    });
  }
  const attachRefusal = await tmuxAttachRefusal(m, session);
  if (attachRefusal !== null) {
    console.error(attachRefusal);
    return 1;
  }
  if (autoWake) {
    try {
      await wakeBeforeAttach(m, session, (line) => process.stderr.write(line));
    } catch (error) {
      console.error(
        `cannot wake ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
  }
  if (!hasTmuxHost(m) || !(await hasTmuxSession(m, name))) {
    console.error(`${name} has no live tmux session`);
    return 1;
  }
  cleanTerminalForAttach();
  return attachTmux(m, name);
}
