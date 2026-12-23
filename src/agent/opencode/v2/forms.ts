import type { V2Form, V2FormField } from './wire.ts';

/**
 * OpenCode 2.x asks the user through forms; the driver's request model has questions (at most
 * three, each with labelled options and an optional free answer). A form is shown as its first
 * three visible fields; an answer is returned under each field's key, with an option label mapped
 * back to that option's value.
 */
const MAX_QUESTIONS = 3;

function shownFields(form: V2Form): V2FormField[] {
  const visible = form.fields.filter((field) => field.hidden !== true);
  return (visible.length > 0 ? visible : form.fields).slice(0, MAX_QUESTIONS);
}

const BOOLEAN_OPTIONS = [
  { label: 'Yes', description: '' },
  { label: 'No', description: '' },
];

export function classicQuestion(form: V2Form) {
  return {
    id: form.id,
    sessionID: form.sessionID,
    questions: shownFields(form).map((field) => {
      const options =
        field.type === 'boolean'
          ? BOOLEAN_OPTIONS
          : (field.options ?? []).map((option) => ({
              label: option.label,
              description: option.description ?? '',
            }));
      return {
        header: (field.title ?? field.key).slice(0, 256),
        question: (field.description ?? form.title).slice(0, 2_048),
        custom: field.custom ?? (field.type !== 'boolean' && options.length === 0),
        multiple: field.type === 'multiselect',
        options,
      };
    }),
  };
}

export function formAnswer(
  form: V2Form,
  answers: readonly (readonly string[])[],
): Record<string, string | number | boolean | string[]> {
  const answer: Record<string, string | number | boolean | string[]> = {};
  shownFields(form).forEach((field, index) => {
    const labels = answers[index] ?? [];
    const values = labels.map(
      (label) => field.options?.find((option) => option.label === label)?.value ?? label,
    );
    const first = values[0];
    if (field.type === 'multiselect') answer[field.key] = values;
    else if (first === undefined) return;
    else if (field.type === 'boolean') answer[field.key] = first === 'Yes';
    else if (field.type === 'number' || field.type === 'integer') {
      const number = Number(first);
      if (Number.isFinite(number)) answer[field.key] = number;
    } else answer[field.key] = first;
  });
  return answer;
}
