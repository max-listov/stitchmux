import type { ExecutorDelta } from 'stitchkit/agent-executor';
import {
  type AcpElicitationFormField,
  AcpElicitationFormFieldSchema,
} from 'stitchkit/agent-executor/acp';
import { z } from 'zod';
import type { NativePendingRequest } from '../../runtime/projectionSchema.ts';

type RequestDelta = Extract<ExecutorDelta, { type: 'request' }>;
type Question = NativePendingRequest['questions'][number];

/** As many questions as a native pending request can carry. */
const MAX_FIELDS = 4;
const MAX_OPTIONS = 32;

const ElicitationInputSchema = z
  .object({
    mode: z.enum(['form', 'url']),
    message: z.string(),
    fields: z.array(AcpElicitationFormFieldSchema).optional(),
  })
  .loose();

/**
 * What an ACP `elicitation/create` asked, read from the `request` delta StitchKit builds for it.
 *
 * `null` is "this is not an elicitation" (a permission request or an `interaction_*` question).
 * `fields: null` is an elicitation this session cannot show: URL mode, a form StitchKit could not
 * project, or more questions than a pending request holds. Such a request is declined, not
 * stranded — the agent is blocked on it until it gets an answer.
 */
export function readAcpElicitation(
  delta: RequestDelta,
): { message: string; fields: AcpElicitationFormField[] | null } | null {
  if (delta.kind !== 'input') return null;
  const parsed = ElicitationInputSchema.safeParse(delta.input);
  if (!parsed.success) return null;
  const { mode, message, fields } = parsed.data;
  const usable =
    mode === 'form' &&
    fields !== undefined &&
    fields.length > 0 &&
    fields.length <= MAX_FIELDS &&
    fields.every((field) => (field.options?.length ?? 0) <= MAX_OPTIONS);
  return { message, fields: usable ? fields : null };
}

function fieldQuestion(field: AcpElicitationFormField, message: string): Question {
  const header = (field.title ?? field.id).slice(0, 256);
  const question = (field.description ?? field.title ?? message).slice(0, 2_048);
  const base = { id: field.id, header, question, isSecret: false };
  switch (field.kind) {
    case 'choice':
    case 'multi-choice':
      return {
        ...base,
        isOther: field.otherFieldId !== undefined,
        multiple: field.kind === 'multi-choice',
        options: (field.options ?? []).map((option) => ({
          label: option.label.slice(0, 256),
          description: (option.description ?? '').slice(0, 1_024),
          value: option.value,
        })),
      };
    case 'boolean':
      return {
        ...base,
        isOther: false,
        multiple: false,
        options: [
          { label: 'Yes', description: '', value: 'true' },
          { label: 'No', description: '', value: 'false' },
        ],
      };
    default:
      return { ...base, isOther: true, multiple: false, options: null };
  }
}

/** The pending input request an operator answers for a projectable elicitation form. */
export function buildElicitationPendingRequest(
  delta: RequestDelta,
  message: string,
  fields: readonly AcpElicitationFormField[],
): NativePendingRequest {
  return {
    requestId: delta.interactionId,
    rpcId: delta.interactionId,
    kind: 'input',
    approvalKind: null,
    turnId: delta.turnId,
    itemId: (delta.callId ?? delta.itemId).slice(0, 256),
    reason: message.slice(0, 2_048),
    scope: null,
    decisions: [],
    questions: fields.map((field) => fieldQuestion(field, message)),
    requestedAt: new Date().toISOString(),
  };
}

function choiceValue(field: AcpElicitationFormField, answer: string): string | undefined {
  return field.options?.find(
    (option) => option.value === answer || option.label === answer,
  )?.value;
}

/**
 * Turn an operator's answers into the ACP `accept` reply. An answer outside a choice's options
 * goes to the field's folded `_other` companion, which is the only place a free answer is legal.
 * Throws on an answer the field cannot hold, before anything is sent to the agent.
 */
export function elicitationAnswer(
  fields: readonly AcpElicitationFormField[],
  answers: Readonly<Record<string, readonly string[]>>,
): { action: 'accept'; content: Record<string, string | number | boolean | string[]> } {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const given = answers[field.id] ?? [];
    const first = given[0];
    if (first === undefined)
      throw new Error(`Elicitation field ${field.id} has no answer`);
    switch (field.kind) {
      case 'choice': {
        const value = choiceValue(field, first);
        if (value !== undefined) content[field.id] = value;
        else if (field.otherFieldId !== undefined) content[field.otherFieldId] = first;
        else throw new Error(`Elicitation field ${field.id} has no option ${first}`);
        break;
      }
      case 'multi-choice': {
        const chosen: string[] = [];
        const other: string[] = [];
        for (const answer of given) {
          const value = choiceValue(field, answer);
          if (value !== undefined) chosen.push(value);
          else other.push(answer);
        }
        if (other.length > 0 && field.otherFieldId === undefined) {
          throw new Error(`Elicitation field ${field.id} has no option ${other[0]}`);
        }
        if (chosen.length > 0 || field.required) content[field.id] = chosen;
        if (other.length > 0 && field.otherFieldId !== undefined) {
          content[field.otherFieldId] = other.join('\n');
        }
        break;
      }
      case 'boolean': {
        const value = /^(true|yes)$/i.test(first)
          ? true
          : /^(false|no)$/i.test(first)
            ? false
            : null;
        if (value === null)
          throw new Error(`Elicitation field ${field.id} needs yes or no`);
        content[field.id] = value;
        break;
      }
      case 'number':
      case 'integer': {
        const value = Number(first.trim());
        const valid =
          first.trim() !== '' &&
          Number.isFinite(value) &&
          (field.kind === 'number' || Number.isInteger(value));
        if (!valid)
          throw new Error(`Elicitation field ${field.id} needs a ${field.kind}`);
        content[field.id] = value;
        break;
      }
      default:
        content[field.id] = first;
    }
  }
  return { action: 'accept', content };
}
