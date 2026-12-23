import type { TranscriptMessage, TranscriptRole } from '../../types.ts';
import { codexChanges, mergeChanges } from '../transcript/changedFiles.ts';
import { transcriptEntries } from '../transcript/lines.ts';
import { notePart } from '../transcript/messageParts.ts';
import type { MessagePart } from '../transcript/messagePartsSchema.ts';
import type { TranscriptImage } from '../transcript/messageSchema.ts';
import {
  clip,
  DEFAULT_TEXT_LIMIT,
  flattenContent,
  num,
  rec,
  str,
} from '../transcript/normalize.ts';
import { resultSummary } from '../transcript/toolSummary.ts';
import { NO_TURN, type ParseSource } from '../transcript/turns.ts';
import { codexImages } from './images.ts';
import { codexTurn, codexTurnOf } from './turns.ts';

// Codex transcript parser. Rollout JSONL (OpenAI Responses items). Entry shape:
//   { type:"response_item"|"event_msg"|"session_meta"|…, payload:{…}, timestamp }
// Real turns live in response_item.payload.type:
//   message (content[] of input_text/output_text), function_call (top-level, args is a
//   JSON string), function_call_output, reasoning (encrypted content plus an OPTIONAL published
//   summary — the summary is the only readable part, and it is often absent).
// Token usage lives in a SEPARATE event_msg of type "token_count".

const CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'local_shell_call',
  'web_search_call',
]);
const OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'local_shell_call_output',
]);

/**
 * Whether a tool result records a failure. A structured output may say so (`success: false`); the
 * code-mode host that runs custom tools does not — it writes a plain status line first, and that
 * line is the only failure signal in the rollout: `Script failed`, `aborted by user after …`,
 * `failed to spawn …` (measured over 35k real custom outputs; none carried `success`). Anything
 * else is not called an error, because nothing in the record says it is one.
 */
function toolOutputFailed(output: unknown): boolean {
  const structured = rec(output);
  if (structured?.success === false) return true;
  const first = Array.isArray(output) ? rec(output[0])?.text : output;
  return (
    typeof first === 'string' &&
    /^(Script failed\b|aborted by user after |failed to spawn )/.test(first)
  );
}

function mapRole(role: string | null): TranscriptRole {
  if (role === 'user' || role === 'assistant' || role === 'system') return role;
  if (role === 'developer') return 'system'; // Codex's system-prompt channel
  return 'unknown';
}

/** function_call args is a JSON string — pull the human-meaningful field, else raw. */
function toolText(payload: Record<string, unknown>): string {
  if (payload.type === 'custom_tool_call')
    return str(payload.input) ?? str(payload.name) ?? '';
  const argsRaw = str(payload.arguments);
  if (argsRaw) {
    try {
      const a = rec(JSON.parse(argsRaw));
      const picked =
        str(a?.cmd) ??
        str(a?.command) ??
        str(a?.description) ??
        str(a?.file_path) ??
        str(a?.query);
      if (picked) return picked;
    } catch {
      // fall through to raw args
    }
    return argsRaw;
  }
  return str(payload.name) ?? '';
}

interface Pushed {
  role: TranscriptRole;
  kind: TranscriptMessage['kind'];
  text: string | null;
  title: string | null;
  toolName: string | null;
  toolCallId: string | null;
  status: 'error' | null;
  rawType: string | null;
  parts?: MessagePart[];
  image?: TranscriptImage;
}

/** One response_item payload → 0..N messages (message → per content item; else single). */
function fromPayload(payload: Record<string, unknown>, textLimit: number): Pushed[] {
  const ptype = str(payload.type) ?? '';
  const cut = (s: string): string | null => (s === '' ? null : clip(s, textLimit));
  switch (ptype) {
    case 'message': {
      const role = mapRole(str(payload.role));
      const content = Array.isArray(payload.content) ? payload.content : [];
      const images = codexImages(payload);
      return content.flatMap((itemRaw, index): Pushed[] => {
        const item = rec(itemRaw);
        const image = images.get(index);
        if (image !== undefined)
          return [
            {
              role,
              kind: 'image',
              text: null,
              title: null,
              toolName: null,
              toolCallId: null,
              status: null,
              rawType: 'input_image',
              image,
            },
          ];
        const text = cut(str(item?.text) ?? '');
        if (text === null) return [];
        return [
          {
            role,
            kind: 'message',
            text,
            title: null,
            toolName: null,
            toolCallId: null,
            status: null,
            rawType: str(item?.type),
            // What Codex is told besides the conversation: permissions, modes, rules.
            ...(role === 'system'
              ? {
                  parts: [
                    notePart({ kind: 'instructions', text }),
                  ] satisfies MessagePart[],
                }
              : {}),
          },
        ];
      });
    }
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call':
    case 'web_search_call': {
      const name =
        str(payload.name) ?? (ptype === 'web_search_call' ? 'web_search' : 'tool');
      return [
        {
          role: 'assistant',
          kind: 'tool_call',
          text: cut(
            ptype === 'web_search_call'
              ? (str(payload.query) ?? name)
              : toolText(payload),
          ),
          title: name,
          toolName: name,
          toolCallId: str(payload.call_id) ?? str(payload.id),
          status: null,
          rawType: ptype,
        },
      ];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'local_shell_call_output': {
      const out = rec(payload.output);
      const text = cut(flattenContent(out?.content ?? payload.output) ?? '');
      return [
        {
          role: 'tool',
          kind: 'tool_result',
          text,
          title: 'tool result',
          toolName: null,
          toolCallId: str(payload.call_id),
          status: toolOutputFailed(payload.output) ? 'error' : null,
          rawType: ptype,
        },
      ];
    }
    case 'reasoning': {
      // Codex publishes a reasoning summary only sometimes; the rest stays encrypted and is never
      // extracted. The record is kept either way — that the model thought here is itself the fact —
      // but with no summary its text is NULL rather than a stand-in string. A literal marker makes
      // every consumer recognize a placeholder by matching its text, and that reading is wrong in
      // both directions: a real summary that happens to read the same is swallowed, and the day the
      // wording changes every placeholder silently becomes content. `rawType` already says which
      // kind of record this is, so the absence belongs in the field that carries the text.
      const summary = Array.isArray(payload.summary) ? payload.summary : [];
      const published = summary
        .map((entry) => str(rec(entry)?.text) ?? str(entry) ?? '')
        .filter((part) => part !== '')
        .join('\n\n');
      return [
        {
          role: 'assistant',
          kind: 'thinking',
          text: cut(published),
          title: null,
          toolName: null,
          toolCallId: null,
          status: null,
          rawType: ptype,
        },
      ];
    }
    default:
      return [];
  }
}

export function parseCodexTranscript(
  lines: string[],
  startLine: number,
  textLimit: number = DEFAULT_TEXT_LIMIT,
  endLine?: number,
  baseLine = 1,
  source?: ParseSource,
): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  const callArgs = new Map<string, Record<string, unknown> | null>();
  const callName = new Map<string, string>();
  const results = new Map<string, RawResult>();
  const isOpenCall = (m: TranscriptMessage): boolean =>
    m.kind === 'tool_call' && m.toolCallId !== null && !results.has(m.toolCallId);
  let turn = source?.turn ?? NO_TURN;
  for (const { seq, entry } of transcriptEntries(lines, startLine, endLine, baseLine)) {
    turn = { ...turn, ...codexTurn(entry) };
    const payload = rec(entry.payload);
    if (!payload) continue;
    if (str(entry.type) !== 'response_item') {
      // A change of files is reported beside the calls, between the one that made it and its output.
      const changes = payload.type === 'item_completed' ? codexChanges(payload.item) : [];
      const call = changes.length > 0 ? out.findLast(isOpenCall) : undefined;
      if (call) call.changes = mergeChanges(call.changes ?? [], changes);
      continue;
    }
    const createdAt = str(entry.timestamp);
    // Stash raw call args + outputs by call-id so the fold can summarize each result.
    const ptype = str(payload.type) ?? '';
    const callId = str(payload.call_id) ?? str(payload.id);
    if (CALL_TYPES.has(ptype) && callId) {
      callName.set(callId, str(payload.name) ?? 'tool');
      callArgs.set(callId, parseArgs(payload));
    }
    if (OUTPUT_TYPES.has(ptype) && callId) {
      const o = rec(payload.output);
      results.set(callId, {
        content: flattenContent(o?.content ?? payload.output) ?? '',
        isError: toolOutputFailed(payload.output),
        at: createdAt,
        images: [...codexImages(payload).values()],
      });
    }
    const turnId = codexTurnOf(payload) ?? turn.turnId;
    // Before its own settings are written, a new turn has those of nobody.
    const model = turnId === turn.turnId ? turn.model : null;
    fromPayload(payload, textLimit).forEach((p, key) => {
      const args =
        p.kind === 'tool_call' && p.toolCallId
          ? (callArgs.get(p.toolCallId) ?? null)
          : null;
      out.push({
        id: `${p.toolCallId ?? String(seq)}:${key}`,
        seq,
        createdAt,
        role: p.role,
        kind: p.kind,
        turnId,
        ...(p.role === 'assistant' && model !== null ? { model } : {}),
        text: p.text,
        title: p.title,
        toolName: p.toolName,
        toolCallId: p.toolCallId,
        status: p.status,
        rawType: p.rawType,
        ...(p.parts === undefined ? {} : { parts: p.parts }),
        done: false,
        result: null,
        // Full tool input for the expanded card; result output filled in by foldResults.
        input:
          p.kind === 'tool_call' && ptype === 'custom_tool_call'
            ? clip(str(payload.input) ?? '', textLimit)
            : args
              ? clip(JSON.stringify(args, null, 2), textLimit)
              : null,
        resultText: null,
        image: p.image ?? null,
        // The records carry no per-answer usage: "not reported here" is not "zero".
        usage: null,
        doneAt: null,
        agent: null,
      });
    });
  }
  return foldResults(out, callArgs, callName, results, textLimit);
}

interface RawResult {
  content: string;
  isError: boolean;
  /** When the output line was written: the call's end. */
  at: string | null;
  /** What the call looked at. */
  images: TranscriptImage[];
}

/** function_call.arguments is a JSON string — parse it to a record for the result summarizer. */
function parseArgs(payload: Record<string, unknown>): Record<string, unknown> | null {
  const argsRaw = str(payload.arguments);
  if (!argsRaw) return null;
  try {
    return rec(JSON.parse(argsRaw));
  } catch {
    return null;
  }
}

/** Same fold as the Claude adapter: merge each result into its call, drop the standalone result. */
function foldResults(
  msgs: TranscriptMessage[],
  callArgs: Map<string, Record<string, unknown> | null>,
  callName: Map<string, string>,
  results: Map<string, RawResult>,
  textLimit: number,
): TranscriptMessage[] {
  const folded = new Set<string>();
  for (const m of msgs) {
    if (m.kind !== 'tool_call' || !m.toolCallId) continue;
    const r = results.get(m.toolCallId);
    if (!r) continue;
    m.done = true;
    m.doneAt = r.at;
    m.status = r.isError ? 'error' : null;
    m.result = resultSummary(
      callName.get(m.toolCallId) ?? m.toolName ?? 'tool',
      callArgs.get(m.toolCallId) ?? null,
      r.content,
      r.isError,
    );
    m.resultText = clip(r.content, textLimit); // full output for the expanded card
    if (r.images.length > 0) m.resultImages = r.images;
    folded.add(m.toolCallId);
  }
  return msgs.filter(
    (m) =>
      !(m.kind === 'tool_result' && m.toolCallId !== null && folded.has(m.toolCallId)),
  );
}

/** The rollout's CURRENT model — the most recent `turn_context.payload.model` (each turn stamps it;
 *  `session_meta` carries the initial one). Read from jsonl, not the pane. */
export function codexLastModel(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.includes('"model"')) continue;
    try {
      const entry = rec(JSON.parse(line));
      const model = str(rec(entry?.payload)?.model);
      if (model) return model;
    } catch {
      // skip malformed line
    }
  }
  return null;
}

/** Context tokens used — the most recent token_count event's prompt size. */
export function codexUsedTokens(lines: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.includes('"token_count"')) continue;
    try {
      const entry = rec(JSON.parse(line));
      if (str(entry?.type) !== 'event_msg') continue;
      const payload = rec(entry?.payload);
      if (str(payload?.type) !== 'token_count') continue;
      const info = rec(payload?.info);
      const usage = rec(info?.last_token_usage) ?? rec(info?.total_token_usage);
      const n = num(usage?.input_tokens);
      return n > 0 ? n : null;
    } catch {
      // skip malformed line
    }
  }
  return null;
}
