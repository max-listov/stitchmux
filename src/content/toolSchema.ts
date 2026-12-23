import { z } from 'zod';
import { ChangedFileSchema } from '../agent/transcript/changedFiles.ts';
import { StepSchema } from '../agent/transcript/step.ts';
import { TranscriptLetterSchema } from '../chat/transcriptLetterSchema.ts';
import { utf8ByteLength } from '../util/redactText.ts';

export const TOOL_PAYLOAD_LIMITS = {
  titleMaxChars: 256,
  summaryMaxChars: 512,
  kindMaxChars: 64,
  locationPathMaxChars: 1024,
  maxLocations: 16,
  locationsTotalMaxBytes: 1536,
  inputMaxBytes: 2048,
  promptInputMaxBytes: 12 * 1024,
  outputMaxBytes: 2048,
} as const;

export const ToolNameSchema = z.string().min(1).max(128);
export const ToolLifecycleSchema = z.enum(['pending', 'running', 'completed', 'unknown']);
export const ToolOutcomeSchema = z.enum([
  'unknown',
  'succeeded',
  'failed',
  'interrupted',
  'declined',
]);
export const ToolLocationSchema = z.object({
  path: z.string().min(1).max(TOOL_PAYLOAD_LIMITS.locationPathMaxChars),
  line: z.number().int().positive().nullable().optional(),
});
export type ToolLocation = z.infer<typeof ToolLocationSchema>;

export const ToolObservationSchema = z
  .object({
    callId: z.string().min(1).max(256).nullable(),
    name: ToolNameSchema.nullable(),
    lifecycle: ToolLifecycleSchema,
    outcome: ToolOutcomeSchema,
    exitCode: z.number().int().nullable(),
    title: z.string().max(TOOL_PAYLOAD_LIMITS.titleMaxChars).nullable().optional(),
    summary: z.string().max(TOOL_PAYLOAD_LIMITS.summaryMaxChars).nullable().optional(),
    kind: z.string().min(1).max(TOOL_PAYLOAD_LIMITS.kindMaxChars).nullable().optional(),
    locations: z
      .array(ToolLocationSchema)
      .max(TOOL_PAYLOAD_LIMITS.maxLocations)
      .optional(),
    input: z
      .string()
      .max(TOOL_PAYLOAD_LIMITS.promptInputMaxBytes)
      .refine(
        (v) => utf8ByteLength(v) <= TOOL_PAYLOAD_LIMITS.promptInputMaxBytes,
        'Tool input exceeds byte budget',
      )
      .nullable()
      .optional(),
    inputTruncated: z.boolean().optional(),
    output: z
      .string()
      .max(TOOL_PAYLOAD_LIMITS.outputMaxBytes)
      .refine(
        (v) => utf8ByteLength(v) <= TOOL_PAYLOAD_LIMITS.outputMaxBytes,
        'Tool output exceeds byte budget',
      )
      .nullable()
      .optional(),
    outputTruncated: z.boolean().optional(),
    /** What the call does, as `step` of a stored message says it. */
    step: StepSchema.optional(),
    /** The file an edit that ended well was asked for; the stored message has the diff. */
    changes: z.array(ChangedFileSchema).optional(),
    /** The letters this call sends, as `letters` of a stored message says them. */
    letters: z.array(TranscriptLetterSchema).optional(),
  })
  .refine(
    (tool) =>
      tool.lifecycle === 'completed' ||
      (tool.outcome === 'unknown' && tool.exitCode === null),
    'Nonterminal tool observation cannot claim an outcome',
  );
export type ToolObservation = z.infer<typeof ToolObservationSchema>;

export function observedToolName(name: string | undefined): string | null {
  const parsed = ToolNameSchema.safeParse(name);
  return parsed.success ? parsed.data : null;
}

export function toolHistoryStatus(
  tool: ToolObservation,
): 'inProgress' | 'completed' | 'unknown' {
  return tool.lifecycle === 'pending' || tool.lifecycle === 'running'
    ? 'inProgress'
    : tool.lifecycle;
}
