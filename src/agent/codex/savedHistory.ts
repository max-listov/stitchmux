import {
  baseSavedRecord,
  createSavedHistoryCollector,
} from '../../content/savedHistoryCollector.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord } from '../../util/record.ts';
import { rec, str } from '../transcript/normalize.ts';
import { codexProfile } from './profileRoot.ts';
import { visitSavedItems } from './toolImage.ts';
import { CodexToolFieldsSchema, codexToolObservation } from './toolObservation.ts';

function nonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

// The live content cursor belongs to one process. Replay the provider's completed items
// separately, by their durable identities, without advancing that cursor or reading raw reasoning.
export function codexSavedHistory() {
  const collector = createSavedHistoryCollector();
  let first: string | undefined;
  let initialization: string | undefined;
  let currentTurnId: string | null = null;
  let pendingModel: { model: string; provider?: string } | null = null;
  let sessionProvider: string | undefined;

  function recordModel(turnId: string, model: string, provider?: string) {
    if (turnId === initialization) return;
    collector.recordTurnModel(turnId, model, provider ?? sessionProvider);
  }

  function visit(row: unknown) {
    if (!isRecord(row) || !isRecord(row.payload) || typeof row.timestamp !== 'string')
      return null;
    if (!Number.isFinite(Date.parse(row.timestamp))) return null;
    const at = new Date(row.timestamp).toISOString();
    const p = row.payload;

    if (row.type === 'session_meta') {
      const provider = str(p.model_provider);
      if (provider) sessionProvider = provider;
      const model = str(p.model);
      if (model) pendingModel = { model, ...(provider ? { provider } : {}) };
      return null;
    }

    if (row.type === 'turn_context') {
      const model = str(p.model);
      const provider = str(p.model_provider) ?? sessionProvider;
      if (provider) sessionProvider = provider;
      if (model) {
        const turnId = str(p.turn_id);
        if (turnId && turnId.length <= 128) recordModel(turnId, model, provider);
        else if (currentTurnId !== null) recordModel(currentTurnId, model, provider);
        else pendingModel = { model, ...(provider ? { provider } : {}) };
      }
      return null;
    }

    if (row.type !== 'event_msg') return null;

    if (p.type === 'token_count') {
      const turnId = str(p.turn_id) ?? currentTurnId;
      if (!turnId || turnId.length > 128 || turnId === initialization) return null;
      const info = rec(p.info);
      const total = rec(info?.total_token_usage);
      const last = rec(info?.last_token_usage);
      const source = total ?? last;
      if (!source) return null;
      const inputTokens = nonNegInt(source.input_tokens);
      const outputTokens = nonNegInt(source.output_tokens);
      if (inputTokens === null || outputTokens === null) return null;
      const cachedInputTokens = nonNegInt(source.cached_input_tokens);
      const reasoningOutputTokens = nonNegInt(source.reasoning_output_tokens);
      const totalTokens = nonNegInt(source.total_tokens) ?? inputTokens + outputTokens;
      const text = JSON.stringify({
        scope: total ? 'session' : 'turn',
        totalTokens,
        inputTokens,
        outputTokens,
        ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
        ...(reasoningOutputTokens !== null ? { reasoningOutputTokens } : {}),
      });
      collector.push({
        ...baseSavedRecord(turnId, `${turnId}:usage`, at),
        kind: 'usage',
        operation: 'lifecycle',
        status: 'updated',
        text,
        totalBytes: Buffer.byteLength(text),
      });
      return null;
    }

    const turnId = p.turn_id;
    if (typeof turnId !== 'string' || !turnId || turnId.length > 128) return null;
    if (p.type === 'task_started') {
      first ??= turnId;
      currentTurnId = turnId;
      if (pendingModel !== null) {
        recordModel(turnId, pendingModel.model, pendingModel.provider);
      }
    }
    if (p.type === 'item_completed' && isRecord(p.item)) {
      const item = p.item;
      if (
        typeof item.id !== 'string' ||
        !item.id ||
        item.id.length > 256 ||
        typeof item.type !== 'string'
      )
        return null;
      const itemId = item.id;
      const content = Array.isArray(item.content)
        ? item.content
            .flatMap((block) =>
              isRecord(block) && typeof block.text === 'string' ? [block.text] : [],
            )
            .join('')
        : '';
      // The old, unframed first bootstrap request is distinguishable from an application
      // message. Never match the assistant's words, including a person's genuine READY reply.
      if (
        item.type === 'UserMessage' &&
        turnId === first &&
        content ===
          'Initialize this managed session. Reply READY briefly, without using tools or contacting other sessions.'
      )
        initialization = turnId;
      if (turnId === initialization) return null;
      currentTurnId = turnId;
      if (
        item.type === 'UserMessage' &&
        typeof item.client_id === 'string' &&
        item.client_id.length > 0 &&
        item.client_id.length <= 128
      ) {
        collector.bind(item.client_id, turnId);
      }
      if (item.type === 'AgentMessage' && content) {
        const text = content.slice(0, 16000);
        const totalBytes = Buffer.byteLength(content);
        collector.push({
          ...baseSavedRecord(turnId, itemId, at),
          kind: 'assistant',
          operation: 'replace',
          text,
          totalBytes,
          omittedBytes: totalBytes - Buffer.byteLength(text),
          complete: text === content,
        });
      } else {
        const type = item.type.slice(0, 1).toLowerCase() + item.type.slice(1);
        const parsed = CodexToolFieldsSchema.safeParse({
          type,
          status: item.status,
          exitCode: item.exit_code,
          tool: item.tool,
          path: item.path,
          command: item.command,
          cwd: item.cwd,
          query: item.query,
          success: item.success,
          changes: isRecord(item.changes)
            ? Object.keys(item.changes).map((path) => ({ path }))
            : undefined,
        });
        const tool = parsed.success
          ? codexToolObservation({ ...parsed.data, id: itemId }, 'completed')
          : null;
        if (tool) {
          collector.push({
            ...baseSavedRecord(turnId, itemId, at),
            kind: 'tool',
            operation: 'lifecycle',
            tool,
          });
        }
      }
    } else if (
      turnId !== initialization &&
      (p.type === 'task_complete' || p.type === 'turn_aborted')
    ) {
      collector.push({
        ...baseSavedRecord(turnId, `terminal:${turnId}`, at),
        kind: 'terminal',
        operation: 'lifecycle',
        status: p.type === 'task_complete' ? 'completed' : 'interrupted',
      });
    }
    return null;
  }
  return {
    visit,
    read: () => collector.read(),
  };
}

export async function readSavedHistory(
  m: MachineConfig,
  session: Session,
  signal?: AbortSignal,
) {
  const saved = codexSavedHistory();
  await visitSavedItems(
    codexProfile(session, m).sessionsDir,
    session.uuid,
    saved.visit,
    signal,
  );
  return saved.read();
}
