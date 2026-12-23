import { AppError } from 'stitchkit';
import { localSource } from '../context/conversationSource.ts';
import { type FollowedSource, followTranscript } from '../context/followTranscript.ts';
import type { TranscriptEvent } from '../context/transcriptEventSchema.ts';
import { ConversationUnavailable } from '../conversation/reader.ts';
import { type Route, routeFor } from '../fleet/address.ts';
import type { ChatPrincipal, MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';
import type { ControlOperationDependencies } from './operations/context.ts';
import { forwardable, forwardOperation } from './peerOperation.ts';
import type { ControlTranscriptWatch } from './schema/native.ts';
import { controlTarget } from './target.ts';

/** A file is watched; this asks its stamp for what the watch missed. */
const FILE_BACKSTOP_MS = 2_000;
/** A runtime that keeps no file is asked for the conversation itself. */
const NO_FILE_MS = 2_000;
/** Another machine is asked over the network: soon after it said something, seldom when it is quiet. */
const REMOTE_MS = { first: 1_500, growth: 1.5, most: 10_000 } as const;
/** What another machine answers when it cannot be read now and may be later. */
const PASSING = new Set(['UNAVAILABLE', 'TIMEOUT', 'BUSY']);

export function followControlTranscript(
  m: MachineConfig,
  input: ControlTranscriptWatch,
  caller: ChatPrincipal,
  signal: AbortSignal,
  dependencies: Pick<ControlOperationDependencies, 'runPeer'> = {},
): AsyncIterable<TranscriptEvent> {
  const { machine, session } = input.target;
  const route = routeFor(`${machine}:${session}`, m);
  if (route.kind === 'remote' && forwardable(caller))
    return followTranscript(
      remoteSource(m, route, input, caller, dependencies.runPeer),
      signal,
    );
  // Asked at once, so that a wrong target is refused and not a stream that ends.
  controlTarget(m, input.target);
  return logged(
    followTranscript(followedFile(m, input), signal),
    `${machine}:${session}`,
    signal,
  );
}

/** The reader is told that the stream failed and not why: the reason is this machine's to keep. */
async function* logged<Item>(
  stream: AsyncIterable<Item>,
  session: string,
  signal: AbortSignal,
): AsyncGenerator<Item> {
  try {
    yield* stream;
  } catch (error) {
    if (!(error instanceof AppError) && !signal.aborted)
      log.error({
        msg: 'a followed conversation could not be read',
        session,
        err: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    throw error;
  }
}

function followedFile(m: MachineConfig, input: ControlTranscriptWatch): FollowedSource {
  const source = localSource(m, () => controlTarget(m, input.target), {
    pageLines: input.tail,
    ...(input.textLimit === null ? {} : { textLimit: input.textLimit }),
    ...(input.agent === null ? {} : { agent: input.agent }),
  });
  let known: string | null = null;
  return {
    ...source,
    conversation: conversationOf(input),
    changed(history) {
      const now = source.stamp();
      const isKnown = now !== null && now === known && history !== null;
      known = now;
      return !isKnown;
    },
    pauseMs: () => (known === null ? NO_FILE_MS : FILE_BACKSTOP_MS),
  };
}

const conversationOf = ({ target, agent }: ControlTranscriptWatch): string =>
  agent === null ? target.threadId : `${target.threadId}/${agent}`;

function remoteSource(
  m: MachineConfig,
  route: Extract<Route, { kind: 'remote' }>,
  { target, tail, textLimit, agent }: ControlTranscriptWatch,
  caller: ChatPrincipal,
  runPeer: ControlOperationDependencies['runPeer'],
): FollowedSource {
  const read: FollowedSource['read'] = async (window, signal) => {
    try {
      return await forwardOperation(
        m,
        route,
        'transcript.read',
        {
          target,
          tail,
          textLimit,
          agent,
          cursor: null,
          before: null,
          limit: null,
          ...window,
        },
        caller,
        signal,
        runPeer,
      );
    } catch (error) {
      if (error instanceof AppError && PASSING.has(error.code))
        throw new ConversationUnavailable(error.message);
      throw error;
    }
  };
  return {
    pageLines: tail,
    conversation: conversationOf({ target, tail, textLimit, agent }),
    read,
    watch: () => null,
    async changed(history, signal) {
      // Asking what comes after the last line costs a line; reading the recent part, all of it. A
      // runtime without a file rewrites its last message in place, and its lines say nothing.
      if (history === null || target.agent === 'opencode' || target.agent === 'custom')
        return true;
      const { window } = await read({ cursor: history.lastLine }, signal);
      return window.lastLine !== history.lastLine;
    },
    pauseMs: (quiet) =>
      Math.min(REMOTE_MS.most, REMOTE_MS.first * REMOTE_MS.growth ** Math.min(quiet, 10)),
  };
}
