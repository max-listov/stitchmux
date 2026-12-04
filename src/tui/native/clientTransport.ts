import {
  createServiceFetch,
  createWireClient,
  type StreamItem,
  type WireClient,
} from '@stitchwire/client';
import { AppError } from 'stitchkit/contract';
import type { ClientFetch } from 'stitchkit/http';
import { sameTarget } from '../../chat/identity.ts';
import { formatCursor } from '../../chat/logFeed.ts';
import { CHAT_GENERATION } from '../../chat/messageSchema.ts';
import { TERMINAL_CLIENT_APPLICATION_ID, TERMINAL_CLIENT_CHANNEL_ID } from '../../chat/origin.ts';
import type { MessageAttribution } from '../../chat/originSchema.ts';
import { chatLedgerPath, outboxPath } from '../../config/paths.ts';
import {
  type ControlNativeSnapshot,
  ControlNativeSnapshotSchema,
} from '../../control/schema/native.ts';
import {
  encodeControlNativeStreamCursor,
  NativeStreamFrameUnrepresentable,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_PROFILE,
  utf8ByteLength,
} from '../../control/schema/nativeStreamWire.ts';
import { refusals } from '../../control/schema/refusals.ts';
import {
  type ControlUnaryClient,
  createUnaryControlClient,
} from '../../control/transport/boundary.ts';
import { type ControlClientOptions, createControlClient } from '../../control/transport/client.ts';
import { controlSocket } from '../../control/transport/socketPath.ts';
import { wireControlDescriptor } from '../../control/wire/descriptor.ts';
import { isRemotePeer, remoteSocketPath } from '../../fleet/remoteTransport.ts';
import type { MachineConfig } from '../../types.ts';
import {
  abortableSleep,
  BoundedNdjsonSplitter,
  chunkLines,
  classifyRemoteStreamEnd,
  classifyRemoteStreamErrorFrame,
  classifyRemoteWireError,
  parseRemoteNativeStreamFrame,
  REMOTE_COMPLETED_BACKOFF_MS,
} from './remoteStream.ts';
import type {
  ManagedPeerTarget,
  NativeClientTransport,
  TerminalClientRemoteOrigin,
} from './types.ts';

export {
  BoundedNdjsonSplitter,
  classifyRemoteStreamEnd,
  classifyRemoteStreamErrorFrame,
  classifyRemoteWireError,
  parseRemoteNativeStreamFrame,
  REMOTE_COMPLETED_BACKOFF_MS,
} from './remoteStream.ts';

export const LOCAL_TERMINAL_ORIGIN: MessageAttribution = {
  applicationId: TERMINAL_CLIENT_APPLICATION_ID,
  channelId: TERMINAL_CLIENT_CHANNEL_ID,
  actor: 'human',
};
export const REMOTE_NATIVE_STREAM_TIMEOUT_MS = 900_000;
const MAX_STDERR_BYTES = 16 * 1024;

async function countLines(filePath: string): Promise<number> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return 0;
  let lines = 0;
  for await (const chunk of file.stream()) {
    for (let i = 0; i < chunk.byteLength; i++) if (chunk[i] === 0x0a) lines += 1;
  }
  return lines;
}

type Ep<I, O> = {
  (i: I): Promise<O>;
  withOptions?: (i: I, o: { signal?: AbortSignal }) => Promise<O>;
};

const REMOTE_ORIGIN_HINT =
  "Remote message sending requires 'terminalClient.remoteOrigin' in machine.json (matching a messageApplication on the remote host).";

function failApp(c: string, s: number, r: boolean, m: string, cause?: unknown): never {
  throw new AppError(c, {
    status: s,
    retryable: r,
    message: m,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function throwWire(error: unknown): never {
  if (error instanceof AppError) throw error;
  const v = classifyRemoteWireError(error);
  failApp(v.code, v.status, v.retryable, v.message, error);
}

function buildUnaryOps(
  u: ControlUnaryClient,
  target: ManagedPeerTarget,
  isRemote: boolean,
  remoteOrigin: TerminalClientRemoteOrigin | null,
  wrapError?: (e: unknown) => never,
): Omit<NativeClientTransport, 'isRemote' | 'target' | 'watchNative' | 'watchChatLog' | 'close'> {
  const inv = async <I, O>(ep: Ep<I, O>, input: I, s?: AbortSignal): Promise<O> => {
    try {
      return await (s && ep.withOptions ? ep.withOptions(input, { signal: s }) : ep(input));
    } catch (e) {
      if (wrapError) wrapError(e);
      throw e;
    }
  };
  const wt =
    <I extends Record<string, unknown>, O>(ep: Ep<I & { target: ManagedPeerTarget }, O>) =>
    (i: I, s?: AbortSignal) =>
      inv(ep, { target, ...i }, s);
  const byReg =
    <O>(ep: Ep<{ target: ManagedPeerTarget; registrationGeneration: string }, O>) =>
    (registrationGeneration: string, s?: AbortSignal) =>
      inv(ep, { target, registrationGeneration }, s);
  const originFor = (): MessageAttribution => {
    if (!isRemote) return LOCAL_TERMINAL_ORIGIN;
    const appId = remoteOrigin?.applicationId.trim();
    const channelId = remoteOrigin?.channelId.trim();
    if (!appId || !channelId) failApp('ORIGIN_REFUSED', 403, false, REMOTE_ORIGIN_HINT);
    return { applicationId: appId, channelId, actor: 'human' };
  };
  return {
    readNative: (cursor, s) =>
      inv(u['native.read'], { target, cursor }, s).then((r) =>
        ControlNativeSnapshotSchema.parse(r),
      ),
    readTranscript: (i, s) => {
      const clean: Record<string, unknown> = { target };
      for (const [k, v] of Object.entries(i)) if (v !== undefined) clean[k] = v;
      return inv(u['transcript.read'], clean as Parameters<(typeof u)['transcript.read']>[0], s);
    },
    sendMessage: async (i, s) =>
      inv(
        u['message.send'],
        {
          target,
          communicationAuthorization: null,
          messageId: i.messageId,
          origin: originFor(),
          body: i.body,
          defer: i.defer ?? true,
          ...(i.registrationGeneration ? { registrationGeneration: i.registrationGeneration } : {}),
        },
        s,
      ),
    respondPending: (i, s) => inv(u['native.respond'], i, s),
    interruptTurn: (i, s) => inv(u['turn.interrupt'], { target, ...i }, s).then(() => {}),
    readSelection: byReg(u['selection.read']),
    updateSelection: wt(u['selection.update']),
    listModels: (s) => inv(u['model.list'], { target }, s),
    readPermission: byReg(u['permission.read']),
    updatePermission: wt(u['permission.update']),
    compactContext: wt(u['context.compact']),
    checkIdle: byReg(u['session.idle']),
    sleepSession: wt(u['session.sleep']),
    wakeSession: wt(u['session.wake']),
    setChatEnabled: (enabled, s) => inv(u['session.chat'], { target, enabled }, s),
    listCommands: (s) => inv(u['command.list'], { target }, s).then((c) => c.data),
    runCommand: (i, s) =>
      inv(
        u['command.run'],
        {
          target,
          command: i.command,
          operationId: i.operationId,
          ...(i.args ? { args: i.args } : {}),
        },
        s,
      ),
    getSession: (s) => inv(u['session.get'], { target }, s),
  };
}

/** Local Unix-socket transport using `createControlClient`. */
export function createLocalNativeTransport(o: {
  readonly m: MachineConfig;
  readonly target: ManagedPeerTarget;
  readonly clientOptions?: ControlClientOptions;
}): NativeClientTransport {
  const sock = controlSocket(o.m);
  const client = createControlClient(o.clientOptions ?? { socket: sock });
  const localState = !o.clientOptions?.socket || o.clientOptions.socket === sock;
  return {
    isRemote: false,
    target: o.target,
    ...buildUnaryOps(client, o.target, false, null),
    async *watchNative(cursor, signal) {
      const stream = await client.watchNative.withOptions({ target: o.target, cursor }, { signal });
      for await (const frame of stream) yield ControlNativeSnapshotSchema.parse(frame);
    },
    async *watchChatLog(signal) {
      const [ledger, outbox] = localState
        ? await Promise.all([countLines(chatLedgerPath(o.m)), countLines(outboxPath(o.m))])
        : [0, 0];
      const since = localState ? formatCursor({ gen: CHAT_GENERATION, ledger, outbox }) : null;
      const baselineMs = Date.now() - 1_000;
      const stream = await client.watchChatLog.withOptions({ since }, { signal });
      for await (const f of stream) {
        if (f.kind !== 'row' || !f.row.target || !sameTarget(f.row.target, o.target)) continue;
        if (since === null && Date.parse(f.row.ts) < baselineMs) continue;
        yield f.row;
      }
    },
    close: () => client.close(),
  };
}

async function* watchRemoteStream(
  wire: Pick<WireClient, 'stream'>,
  target: ManagedPeerTarget,
  initialCursor: { generation: string; sequence: number } | null,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = abortableSleep,
): AsyncIterable<ControlNativeSnapshot> {
  let cur = initialCursor ? encodeControlNativeStreamCursor(target, initialCursor) : null;
  let completedAttempts = 0;
  while (!signal.aborted) {
    const splitter = new BoundedNdjsonSplitter(STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES);
    const stderrDec = new TextDecoder('utf-8');
    let stderr = '';
    let reconnect = false;
    let endReason: string | null = null;
    try {
      const feed = wire.stream(
        {
          to: target.machine,
          profile: STITCHMUX_NATIVE_STREAM_PROFILE,
          stdin: JSON.stringify({ target, cursor: cur }),
          cursor: cur,
          timeoutMs: REMOTE_NATIVE_STREAM_TIMEOUT_MS,
        },
        { signal },
      );
      for await (const item of feed as AsyncIterable<StreamItem>) {
        if (item.kind === 'chunk' && item.frame.channel === 'stderr') {
          if (utf8ByteLength(stderr) < MAX_STDERR_BYTES)
            stderr += stderrDec.decode(item.data, { stream: true });
          continue;
        }
        if (item.kind === 'error') {
          const v = classifyRemoteStreamErrorFrame(item.frame);
          failApp(v.code, v.status, v.retryable, v.message);
        }
        const lines = item.kind === 'chunk' ? chunkLines(splitter, item) : splitter.flush();
        for (const line of lines) {
          const f = parseRemoteNativeStreamFrame(line, item.frame.cursor);
          cur = f.cursor;
          completedAttempts = 0;
          yield f.snapshot;
        }
        if (item.kind === 'end') {
          stderr += stderrDec.decode();
          if (item.frame.cursor !== null) cur = item.frame.cursor;
          const v = classifyRemoteStreamEnd(item.frame, stderr);
          if (v.reconnect) {
            reconnect = true;
            endReason = item.frame.reason;
            break;
          }
          failApp(v.code ?? 'STREAM_UNAVAILABLE', v.status, v.retryable, v.message);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof NativeStreamFrameUnrepresentable)
        failApp('FRAME_UNREPRESENTABLE', 413, false, error.message, error);
      throwWire(error);
    }
    if (!reconnect) return;
    if (endReason === 'completed') {
      const delay =
        REMOTE_COMPLETED_BACKOFF_MS[
          Math.min(completedAttempts, REMOTE_COMPLETED_BACKOFF_MS.length - 1)
        ] ?? 5_000;
      completedAttempts += 1;
      await sleep(delay, signal);
    } else {
      completedAttempts = 0;
    }
  }
}

/** Remote StitchWire transport (`<machine>:<name>`). */
export function createRemoteNativeTransport(o: {
  readonly m: MachineConfig;
  readonly target: ManagedPeerTarget;
  readonly remoteOrigin: TerminalClientRemoteOrigin | null;
  readonly wireClient?: Pick<WireClient, 'invokeService' | 'stream' | 'close'>;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): NativeClientTransport {
  if (!o.wireClient && !isRemotePeer(o.m, o.target.machine)) {
    throw refusals.errors.UNAVAILABLE({
      message: `Remote peer '${o.target.machine}' is not configured in remoteTransport.peers`,
    });
  }
  const wire = o.wireClient ?? createWireClient({ socketPath: remoteSocketPath(o.m) });
  const unary = createUnaryControlClient(
    createServiceFetch(wire, {
      to: o.target.machine,
      baseUrl: 'http://stitchmux.local',
      descriptor: wireControlDescriptor,
    }) as unknown as ClientFetch,
    { timeoutMs: 30_000 },
  );
  return {
    isRemote: true,
    target: o.target,
    ...buildUnaryOps(unary, o.target, true, o.remoteOrigin, throwWire),
    watchChatLog: undefined,
    watchNative: (cursor, signal) => watchRemoteStream(wire, o.target, cursor, signal, o.sleep),
    close: async () => wire.close(),
  };
}

export function createNativeClientTransport(o: {
  readonly m: MachineConfig;
  readonly target: ManagedPeerTarget;
  readonly isRemote?: boolean;
  readonly remoteOrigin?: TerminalClientRemoteOrigin | null;
  readonly clientOptions?: ControlClientOptions;
}): NativeClientTransport {
  const { m, target, remoteOrigin = null, clientOptions } = o;
  return (o.isRemote ?? target.machine !== m.rcPrefix)
    ? createRemoteNativeTransport({ m, target, remoteOrigin })
    : createLocalNativeTransport({ m, target, ...(clientOptions ? { clientOptions } : {}) });
}
