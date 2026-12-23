import { z } from 'zod';
import {
  type BackgroundWork,
  BackgroundWorkSchema,
  cutCommand,
} from '../../session/ongoingSchema.ts';
import { isRecord } from '../../util/record.ts';
import { rec, str } from '../transcript/normalize.ts';

/**
 * What Claude Code left running behind a turn: commands and agents in the background, watches and
 * workflows. Its conversation is the only place that says so — the call that started one, the
 * result that names it, a notice when it ended — so it is followed line by line
 * (`backgroundFile.ts`), each line once.
 */
export const ClaudeBackgroundSchema = z.object({
  /** Calls without a result yet, by the id of the call. The result says whether one went to the background. */
  calls: z.record(z.string(), BackgroundWorkSchema.omit({ id: true })),
  running: z.record(
    z.string(),
    // A watch ends by itself, and one that saw nothing is not always said to have.
    BackgroundWorkSchema.omit({ id: true }).extend({ until: z.number().optional() }),
  ),
});
export type ClaudeBackground = z.infer<typeof ClaudeBackgroundSchema>;
export const noClaudeBackground = (): ClaudeBackground => ({ calls: {}, running: {} });

/** More than an agent has at once; what is older has lost its end somewhere. */
const MOST = 64;
const KINDS = new Map<string, BackgroundWork['kind']>([
  ['Bash', 'command'],
  ['PowerShell', 'command'],
  ['Monitor', 'watch'],
  ['Agent', 'agent'],
  ['Task', 'agent'],
  ['Workflow', 'workflow'],
]);
const NOTICE = /<task-notification>[\s\S]*?<\/task-notification>/g;

/** Take the next entry of the conversation into account. */
export function followClaudeBackground(
  state: ClaudeBackground,
  entry: Readonly<Record<string, unknown>>,
): void {
  if (entry.isSidechain === true) return;
  if (entry.type === 'assistant') called(state, entry);
  else if (
    entry.type === 'user' &&
    blocks(entry).some((item) => item.type === 'tool_result')
  )
    // A call that failed or was refused has words in place of a result.
    answered(state, entry, rec(entry.toolUseResult) ?? {});
  else ended(state, entry);
}

/** What still runs. A process takes its background work with it, so nothing older than it does. */
export function claudeBackgroundWork(
  state: ClaudeBackground,
  since: number,
  now = Date.now(),
): BackgroundWork[] {
  return Object.entries(state.running)
    .filter(
      ([, { startedAt, until }]) =>
        Date.parse(startedAt) >= since && !(until && until < now),
    )
    .map(([id, { until: _, ...work }]) => ({ id, ...work }));
}

function called(state: ClaudeBackground, entry: Readonly<Record<string, unknown>>): void {
  const startedAt = str(entry.timestamp);
  if (startedAt === null) return;
  for (const item of blocks(entry)) {
    const [id, name] = [str(item.id), str(item.name)];
    const kind = name === null ? undefined : KINDS.get(name);
    if (item.type !== 'tool_use' || id === null || name === null || kind === undefined)
      continue;
    const input = rec(item.input) ?? {};
    const command = str(input.command)?.trim() || null;
    const title = [input.description, input.name, command, name]
      .map(str)
      .find((text) => text?.trim());
    state.calls[id] = {
      kind,
      title: (title ?? name).trim().slice(0, 200),
      command: command === null ? null : cutCommand(command),
      startedAt,
    };
  }
  trim(state.calls);
}

function answered(
  state: ClaudeBackground,
  entry: Readonly<Record<string, unknown>>,
  result: Readonly<Record<string, unknown>>,
): void {
  const stopped = str(result.task_id);
  if (stopped !== null) delete state.running[stopped];
  // Asking for the output of one that has ended is told so instead of being notified.
  const asked = rec(result.task);
  const askedId = str(asked?.task_id);
  if (askedId !== null && asked?.status !== 'running') delete state.running[askedId];
  for (const item of blocks(entry)) {
    const id = str(item.tool_use_id);
    const call = id === null ? undefined : state.calls[id];
    if (id === null || call === undefined) continue;
    delete state.calls[id];
    const task =
      str(result.backgroundTaskId) ??
      str(result.taskId) ??
      (result.isAsync === true ? str(result.agentId) : null);
    if (task === null) continue;
    const last =
      result.persistent !== true &&
      typeof result.timeoutMs === 'number' &&
      result.timeoutMs > 0
        ? { until: Date.parse(call.startedAt) + result.timeoutMs }
        : {};
    state.running[task] = { ...call, ...last };
    trim(state.running);
  }
}

/** A notice comes as somebody's message, as one waiting in the queue, or as an attachment. */
function ended(state: ClaudeBackground, entry: Readonly<Record<string, unknown>>): void {
  if (Object.keys(state.running).length === 0) return;
  const texts = [
    entry.content,
    rec(entry.attachment)?.prompt,
    rec(entry.message)?.content,
  ];
  for (const block of blocks(entry)) texts.push(block.text);
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const [notice] of text.matchAll(NOTICE)) {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(notice)?.[1];
      // Without a status it is an event of a watch that goes on.
      if (id !== undefined && notice.includes('<status>')) delete state.running[id];
    }
  }
}

function blocks(entry: Readonly<Record<string, unknown>>): Record<string, unknown>[] {
  const content = rec(entry.message)?.content;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function trim(table: Record<string, unknown>): void {
  const ids = Object.keys(table);
  for (const id of ids.slice(0, Math.max(0, ids.length - MOST))) delete table[id];
}
