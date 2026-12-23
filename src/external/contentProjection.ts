import { z } from 'zod';
import { parseAntigravityTranscript } from '../agent/antigravity/transcript.ts';
import {
  EXTERNAL_CONTENT_LIMITS,
  type ExternalContentEntry,
  type ExternalContentTarget,
} from './contentSchema.ts';

const TextSchema = z.object({
  type: z.enum(['text', 'input_text', 'output_text']),
  text: z.string(),
});
const MessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.union([z.string(), z.array(z.unknown())]),
});
const CodexMessageSchema = MessageSchema.extend({ type: z.literal('message') });
const RecordSchema = z.object({
  type: z.string().optional(),
  sessionId: z.string().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  payload: z.unknown().optional(),
  message: z.unknown().optional(),
});

export function projectContent(
  raw: string,
  target: ExternalContentTarget,
  offset: number,
): ExternalContentEntry | null {
  if (target.provider === 'antigravity') {
    const messages = parseAntigravityTranscript(
      [raw],
      1,
      EXTERNAL_CONTENT_LIMITS.textCharacters + 1,
    );
    const authored = messages.find(
      (item) =>
        item.kind === 'message' && (item.role === 'user' || item.role === 'assistant'),
    );
    if (!authored?.text) return null;
    return {
      id: String(offset),
      role: authored.role === 'user' ? 'user' : 'assistant',
      // Own bounded text storage rather than retaining a substring of a large native record.
      text: Buffer.from(
        authored.text.slice(0, EXTERNAL_CONTENT_LIMITS.textCharacters),
        'utf16le',
      ).toString('utf16le'),
      truncated: authored.text.length > EXTERNAL_CONTENT_LIMITS.textCharacters,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = RecordSchema.safeParse(value);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (record.isMeta || record.isCompactSummary) return null;
  if (target.provider === 'claude' && record.sessionId !== target.threadId) return null;
  if (target.provider === 'codex' && record.type !== 'response_item') return null;
  const message =
    target.provider === 'codex'
      ? CodexMessageSchema.safeParse(record.payload)
      : MessageSchema.safeParse(record.message);
  if (!message.success) return null;
  const text =
    typeof message.data.content === 'string'
      ? message.data.content
      : message.data.content
          .flatMap((part) => {
            const item = TextSchema.safeParse(part);
            return item.success ? [item.data.text] : [];
          })
          .join('\n');
  if (!text) return null;
  return {
    id: String(offset),
    role: message.data.role,
    // Own bounded text storage rather than retaining a substring of a large native record.
    text: Buffer.from(
      text.slice(0, EXTERNAL_CONTENT_LIMITS.textCharacters),
      'utf16le',
    ).toString('utf16le'),
    truncated: text.length > EXTERNAL_CONTENT_LIMITS.textCharacters,
  };
}
