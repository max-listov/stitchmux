import { type InteractionReply, JsonRpcRecordSchema } from 'stitchkit/agent-executor';
import { z } from 'zod';
import type { NativeSnapshot } from '../../../runtime/projectionSchema.ts';

/**
 * Turning a tool permission request from `stitchkit/agent-executor/claude-sdk` into StitchMux's
 * answerable pending-request snapshot and mapping operator decisions back to `InteractionReply`.
 */

export type ApprovalKind = 'command' | 'file' | 'tool';
export type Decision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';

/** What the runtime asks about, from the tool it wants to run. */
export function approvalKind(toolName: string): ApprovalKind {
  if (toolName === 'Bash' || toolName === 'BashOutput' || toolName === 'KillShell')
    return 'command';
  if (['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep'].includes(toolName))
    return 'file';
  return 'tool';
}

const SUMMARY_KEYS = ['command', 'file_path', 'path', 'url', 'pattern'] as const;

/** A short, honest description of what the tool would do, for the operator deciding about it. */
export function summarise(toolName: string, input: unknown): string {
  if (typeof input !== 'object' || input === null) return toolName;
  const entries = new Map<string, unknown>(Object.entries(input));
  const detail = SUMMARY_KEYS.reduce<string | null>((found, key) => {
    if (found !== null) return found;
    const value = entries.get(key);
    return typeof value === 'string' ? value : null;
  }, null);
  return detail === null ? toolName : `${toolName}: ${detail.slice(0, 400)}`;
}

/** Translate an operator decision into a StitchKit `InteractionReply['reply']`. */
export function toInteractionReply(
  decision: Decision,
  input: { toolName: string; updatedInput?: Record<string, unknown> },
): InteractionReply['reply'] {
  const updatedInput =
    input.updatedInput === undefined
      ? undefined
      : JsonRpcRecordSchema.parse(input.updatedInput);
  if (decision === 'accept') {
    return {
      kind: 'approve',
      scope: 'once',
      ...(updatedInput === undefined ? {} : { updatedInput }),
    };
  }
  if (decision === 'acceptForSession') {
    return {
      kind: 'approve',
      scope: 'session',
      ...(updatedInput === undefined ? {} : { updatedInput }),
    };
  }
  if (decision === 'decline') {
    return {
      kind: 'deny',
      message: `The operator declined ${input.toolName}.`,
    };
  }
  return {
    kind: 'deny',
    message: `The operator cancelled the turn at ${input.toolName}.`,
    interrupt: true,
  };
}

/**
 * Answers to a multiple-choice ask, keyed by full question text (never by position).
 */
export function questionAnswers(
  questions: readonly { question: string }[],
  answers: readonly string[],
): { questions: readonly { question: string }[]; answers: Record<string, string> } {
  if (answers.length !== questions.length)
    throw new Error('Every question must be answered exactly once');
  const keyed: Record<string, string> = {};
  for (const [index, item] of questions.entries()) {
    const answer = answers[index];
    if (answer === undefined)
      throw new Error('Every question must be answered exactly once');
    if (item.question in keyed)
      throw new Error('Questions must be distinguishable by their text');
    keyed[item.question] = answer;
  }
  return { questions, answers: keyed };
}

/** Blocking dialog kinds this host renders. Empty means no dialog kind is declared. */
export const SUPPORTED_DIALOG_KINDS = [] as const;

export function answersDialog(kind: string): boolean {
  return SUPPORTED_DIALOG_KINDS.some((supported) => supported === kind);
}

/** True when this host declares any dialog kind at all; declaring none is a supported state. */
export const declaresDialogs = (): boolean => SUPPORTED_DIALOG_KINDS.length > 0;

/** The request a person answers, carrying the arguments. */
export function approvalRequest(
  requestId: string,
  toolName: string,
  input: unknown,
  turnId: string,
): NativeSnapshot['pendingRequests'][number] {
  return {
    requestId,
    rpcId: requestId,
    kind: 'approval',
    approvalKind: approvalKind(toolName),
    turnId,
    itemId: requestId,
    reason: summarise(toolName, input),
    scope: null,
    decisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
    questions: [],
    requestedAt: new Date().toISOString(),
  };
}

/** What a wire field holds of a label; the runtime sets no bound of its own. */
const LABEL_LIMIT = 256;
const AskSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().min(1),
        header: z.string().default(''),
        multiSelect: z.boolean().default(false),
        options: z
          .array(
            z.object({ label: z.string().min(1), description: z.string().default('') }),
          )
          .max(32),
      }),
    )
    .min(1)
    .max(4),
});

/**
 * The questions of `AskUserQuestion`, which the runtime sends as a permission request like any
 * other: allowed without answers, the tool tells the model that nobody chose anything. `null` when
 * the call is not one this host can put to a person, and it stays an approval — also when two
 * questions have the same text, because the runtime looks the answers up by it.
 */
export function askRequest(
  requestId: string,
  toolName: string,
  input: unknown,
  turnId: string,
): NativeSnapshot['pendingRequests'][number] | null {
  if (toolName !== 'AskUserQuestion') return null;
  const ask = AskSchema.safeParse(input);
  if (!ask.success) return null;
  const { questions } = ask.data;
  if (new Set(questions.map((item) => item.question)).size !== questions.length)
    return null;
  return {
    requestId,
    rpcId: requestId,
    kind: 'input',
    approvalKind: null,
    turnId,
    itemId: requestId,
    reason: null,
    scope: null,
    decisions: [],
    questions: questions.map((item, index) => ({
      id: String(index),
      header: item.header.slice(0, 256),
      question: item.question.slice(0, 2_048),
      // The runtime's own dialog always offers an answer in the person's words.
      isOther: true,
      isSecret: false,
      multiple: item.multiSelect,
      options: item.options.map((option) => ({
        label: option.label.slice(0, LABEL_LIMIT),
        description: option.description.slice(0, 1_024),
      })),
    })),
    requestedAt: new Date().toISOString(),
  };
}

/** The operator's answers as the runtime takes them: its own input back, with `answers` in it. */
export function toQuestionReply(
  input: unknown,
  answers: Readonly<Record<string, readonly string[]>>,
): InteractionReply['reply'] {
  const { questions } = AskSchema.parse(input);
  const chosen = questions.map((item, index) =>
    (answers[String(index)] ?? [])
      .map(
        (answer) =>
          item.options.find((option) => option.label.slice(0, LABEL_LIMIT) === answer)
            ?.label ?? answer,
      )
      .join(', '),
  );
  return {
    kind: 'approve',
    scope: 'once',
    updatedInput: JsonRpcRecordSchema.parse({
      ...JsonRpcRecordSchema.parse(input),
      answers: questionAnswers(questions, chosen).answers,
    }),
  };
}

/** A request held by `stitchkit/agent-executor/claude-sdk` until a person answers it. */
export interface PendingApproval {
  request: NativeSnapshot['pendingRequests'][number];
  toolName: string;
  input: unknown;
}
