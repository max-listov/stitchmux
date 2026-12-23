import { messageParts, pastedParts } from '../agent/transcript/messageParts.ts';
import type { MessagePart } from '../agent/transcript/messagePartsSchema.ts';
import { DEFAULT_TEXT_LIMIT } from '../agent/transcript/normalize.ts';
import { namedChange, stepOf } from '../agent/transcript/step.ts';
import { parseTranscriptMessageEnvelope } from '../chat/envelope.ts';
import { letterReader, storedCall } from '../chat/transcriptLetters.ts';
import type { MachineConfig, TranscriptMessage } from '../types.ts';
import { senderJudge } from './messageSender.ts';

/**
 * What a stored message means, added to it once by the owner of the conversation: who sent it, what
 * of it a runtime wrote, what a call does, which files it changed and which letters it sent. Without
 * it every reader keeps its own list of tags, tool names and command forms, and the lists drift.
 */
export type Describe = (message: TranscriptMessage) => TranscriptMessage;

const isPlain = (parts: readonly MessagePart[]): boolean =>
  parts.length === 0 || (parts.length === 1 && parts[0]?.type === 'text');

/** `session` is '' for a conversation no pane belongs to: a spawned agent's own. */
export function messageDescriber(
  m: MachineConfig,
  session: string,
  textLimit: number = DEFAULT_TEXT_LIMIT,
): Describe {
  const judge = senderJudge(m, session, textLimit);
  const lettersOf = letterReader(m, session);
  return (message) => {
    if (message.kind === 'tool_call') {
      const step = stepOf(message.toolName ?? '', message.input, message.text);
      const endedWell = message.done && message.status !== 'error';
      const changes =
        message.changes ??
        (endedWell ? namedChange(step, message.result, message.resultText) : []);
      const letters = step.kind === 'command' ? lettersOf(storedCall(message)) : [];
      return {
        ...message,
        step,
        ...(changes.length === 0 ? {} : { changes }),
        ...(letters.length === 0 ? {} : { letters }),
      };
    }
    if (message.role !== 'user' || message.kind !== 'message' || message.text === null)
      return message;
    const sender = judge(message);
    const envelope = parseTranscriptMessageEnvelope(message.text);
    // A letter that quotes a runtime's record is still the letter; only a paste is marked in it.
    const parts =
      envelope === null ? messageParts(message.text) : pastedParts(envelope.body);
    return {
      ...message,
      ...(sender === null ? {} : { sender }),
      ...(envelope === null ? {} : { envelope }),
      ...(isPlain(parts) ? {} : { parts }),
    };
  };
}
