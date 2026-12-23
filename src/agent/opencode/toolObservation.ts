import { z } from 'zod';
import { buildToolPayload } from '../../content/toolPayload.ts';
import { observedToolName, type ToolObservation } from '../../content/toolSchema.ts';

export const OpenCodeToolFieldsSchema = z.object({
  tool: z.string().optional(),
  callID: z.string().min(1).max(256).optional(),
  state: z
    .object({
      status: z.enum(['pending', 'running', 'completed', 'error']),
      title: z.string().optional(),
      input: z.record(z.string(), z.unknown()).optional(),
      output: z.string().optional(),
      metadata: z
        .object({
          exit: z.number().int().nullable().optional(),
          interrupted: z.boolean().optional(),
          timeout: z.boolean().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
});

/** Classic tool state metadata supplies exit/interruption evidence without inferring outcome from output text. */
export function openCodeToolObservation(
  part: z.infer<typeof OpenCodeToolFieldsSchema>,
): ToolObservation {
  const state = part.state;
  const lifecycle =
    state?.status === 'error' ? 'completed' : (state?.status ?? 'unknown');
  const terminal = lifecycle === 'completed';
  // OpenCode 1.x names its shell tool `bash`, 2.x `shell`; both report the exit status in metadata.
  const shell = part.tool === 'bash' || part.tool === 'shell';
  const exitCode = terminal && shell ? (state?.metadata?.exit ?? null) : null;
  let outcome: ToolObservation['outcome'] = 'unknown';
  if (terminal) {
    if (state?.metadata?.interrupted === true) outcome = 'interrupted';
    else if (state?.status === 'error' || (shell && state?.metadata?.timeout === true))
      outcome = 'failed';
    else if (exitCode !== null) outcome = exitCode === 0 ? 'succeeded' : 'failed';
  }
  const name = observedToolName(part.tool);
  return {
    callId: part.callID ?? null,
    name,
    lifecycle,
    outcome,
    exitCode,
    ...buildToolPayload({
      toolName: name,
      title: state?.title,
      input: state?.input,
      output: terminal ? state?.output : undefined,
    }),
  };
}
