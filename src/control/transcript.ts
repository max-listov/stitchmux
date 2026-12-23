import type { z } from 'zod';
import { readAntigravitySavedHistory } from '../agent/antigravity/savedHistory.ts';
import { resolveAntigravitySubagentTranscript } from '../agent/antigravity/subagents.ts';
import { readClaudeSavedHistory } from '../agent/claude/savedHistory.ts';
import { readSavedHistory } from '../agent/codex/savedHistory.ts';
import { readToolImage } from '../agent/codex/toolImage.ts';
import { readOpenCodeSavedHistory } from '../agent/opencode/savedHistory.ts';
import { pictureDigest, readTranscriptImage } from '../context/transcriptImage.ts';
import { transcriptJson } from '../context/transcriptJson.ts';
import type { TranscriptWindowOptions } from '../context/transcriptWindow.ts';
import type { MachineConfig } from '../types.ts';
import type {
  ControlTranscriptReadSchema,
  TranscriptImageReadSchema,
  TranscriptImageResult,
} from './schema/native.ts';
import { refusals } from './schema/refusals.ts';
import { controlTarget } from './target.ts';

/** One picture of a conversation, by the address its message gives. */
export async function readControlTranscriptImage(
  m: MachineConfig,
  { target, address, agent }: z.output<typeof TranscriptImageReadSchema>,
  signal?: AbortSignal,
): Promise<TranscriptImageResult> {
  const picture = await readTranscriptImage(m, controlTarget(m, target), address, {
    ...(agent === null ? {} : { agent }),
    ...(signal ? { signal } : {}),
  });
  if ('base64' in picture)
    return { address, ...picture, digest: pictureDigest(picture.base64) };
  switch (picture.unavailable) {
    case 'not-found':
      throw refusals.errors.NOT_FOUND({
        message: 'The conversation has no picture at this address',
      });
    case 'too-large':
      throw refusals.errors.TOO_LARGE({ message: 'The picture exceeds its byte budget' });
    default:
      throw refusals.errors.UNSUPPORTED({
        message: `The picture cannot be read: ${picture.unavailable}`,
      });
  }
}

/**
 * One session's transcript window, answered without a process start.
 *
 * A consumer watching eight conversations asked by spawning `stitchmux transcript` eight times, and
 * paid a runtime launch for every question. The read itself is now cheap; the launch is what is
 * left, and it is the one cost a resident service removes. Same answer, same cursor, same builder
 * as the command — the window is not a second view of the conversation.
 */
export async function readControlTranscript(
  m: MachineConfig,
  input: z.output<typeof ControlTranscriptReadSchema>,
  signal?: AbortSignal,
) {
  const session = controlTarget(m, input.target);
  if (session.agent === 'antigravity' && input.agent !== null) {
    const resolved = resolveAntigravitySubagentTranscript(m, session, input.agent);
    if (!resolved.ok) {
      if (resolved.reason === 'invalid-id')
        throw refusals.errors.INVALID_TARGET({ message: resolved.message });
      if (resolved.reason === 'parent-absent')
        throw refusals.errors.NOT_FOUND({ message: resolved.message });
      throw refusals.errors.FORBIDDEN({ message: resolved.message });
    }
  }
  const window: TranscriptWindowOptions = { tail: input.tail };
  if (input.cursor !== null) window.cursor = input.cursor;
  if (input.before !== null) window.before = input.before;
  if (input.limit !== null) window.limit = input.limit;
  if (input.textLimit !== null) window.textLimit = input.textLimit;
  if (input.agent !== null) window.agent = input.agent;
  const answer = await transcriptJson(m, session, window, signal);
  // A runtime that keeps no transcript on disk is not an error to retry: it is an answer, and it
  // says which runtime it is. Refusing here instead would send a caller looking for a fault.
  if (!answer.source.available && answer.source.error === null)
    throw refusals.errors.UNSUPPORTED({
      message: 'This runtime keeps no transcript file',
    });
  if (input.nativeHistory) {
    if (input.agent !== null || input.toolImage)
      throw refusals.errors.UNSUPPORTED({ message: 'Unsupported native history source' });
    const nativeHistory =
      session.agent === 'codex'
        ? await readSavedHistory(m, session, signal)
        : session.agent === 'antigravity'
          ? await readAntigravitySavedHistory(m, session, signal)
          : session.agent === 'claude'
            ? await readClaudeSavedHistory(m, session, signal)
            : session.agent === 'opencode'
              ? await readOpenCodeSavedHistory(m, session, signal)
              : null;
    if (nativeHistory === null)
      throw refusals.errors.UNSUPPORTED({ message: 'Unsupported native history source' });
    return { ...answer, target: input.target, nativeHistory };
  }
  if (input.toolImage) {
    if (session.agent !== 'codex' || input.agent !== null)
      throw refusals.errors.UNSUPPORTED({ message: 'Unsupported tool image source' });
    const toolImage = await readToolImage(m, session, input.toolImage, signal);
    if (!toolImage)
      throw refusals.errors.NOT_FOUND({
        message: 'No matching saved image for this tool call',
      });
    return { ...answer, target: input.target, toolImage };
  }
  return { ...answer, target: input.target };
}
