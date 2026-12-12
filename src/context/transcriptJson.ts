import { DEFAULT_TEXT_LIMIT } from '../agent/transcript/normalize.ts';
import type { TranscriptRead } from '../agent/transcript/transcriptRead.ts';
import { parseTranscriptMessageEnvelope } from '../chat/envelope.ts';
import { rcName } from '../config/machine.ts';
import type { MachineConfig, Session, TranscriptJson } from '../types.ts';
import { VERSION } from '../util/version.ts';
import { senderJudge } from './messageSender.ts';
import { readTranscriptWindow, type TranscriptWindowOptions } from './transcriptWindow.ts';

/**
 * One session's transcript window as the published answer.
 *
 * Built here for both the command and the control service, because two builders of the same answer
 * drift — and this one carries the cursor a consumer hands back, so a drift between them would be a
 * consumer paging through a slightly different conversation depending on how it asked.
 */
export async function transcriptJson(
  m: MachineConfig,
  s: Session,
  window: TranscriptWindowOptions,
  signal?: AbortSignal,
): Promise<TranscriptJson> {
  const read = await readTranscriptWindow(m, s, window, signal);
  // Who sent each user message, said by the owner of the conversation and of the records that
  // tell a letter and typed keys from a person's own message. A spawned subagent has no pane of
  // its own, so pass '' rather than the parent session name when reading `window.agent`.
  const judge = senderJudge(
    m,
    window.agent !== undefined ? '' : s.name,
    window.textLimit ?? DEFAULT_TEXT_LIMIT,
  );
  const messages = read.messages.map((message) => {
    const sender = judge(message);
    const envelope =
      message.role === 'user' && message.kind === 'message' && message.text !== null
        ? parseTranscriptMessageEnvelope(message.text)
        : null;
    if (sender === null && envelope === null) return message;
    return {
      ...message,
      ...(sender === null ? {} : { sender }),
      ...(envelope === null ? {} : { envelope }),
    };
  });
  return transcriptReadJson(m, s, { ...read, messages });
}

export function transcriptReadJson(
  m: MachineConfig,
  s: Pick<Session, 'name' | 'uuid' | 'dir'>,
  read: TranscriptRead,
  rc = rcName(m, s.name),
): TranscriptJson {
  return {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    session: { name: s.name, uuid: s.uuid, rc, dir: s.dir, machine: m.rcPrefix },
    source: {
      kind: read.available
        ? read.source === 'native'
          ? `${read.agent}-native`
          : `${read.agent}-jsonl`
        : 'unavailable',
      path: read.path,
      available: read.available,
      error: read.error,
    },
    cursor: {
      opaque: read.available ? String(read.totalLines) : null,
      line: read.available ? read.totalLines : null,
      byteOffset: null,
      mtimeMs: read.mtimeMs,
    },
    window: {
      firstLine: read.firstLine,
      lastLine: read.totalLines,
      reachedStart: read.reachedStart,
      earlierFiles: read.earlierFiles ?? 0,
    },
    stats: read.stats,
    messages: read.messages,
  };
}
