import { z } from 'zod';
import { buildToolPayload } from '../../content/toolPayload.ts';
import { observedToolName, type ToolObservation } from '../../content/toolSchema.ts';

const ExitSchema = z.object({ exitCode: z.number().int() });
export function customToolObservation(
  name: string,
  callId: string,
  outcome: ToolObservation['outcome'],
  output: unknown,
  input?: unknown,
): ToolObservation {
  const exitCode =
    name === 'run_command' ? (ExitSchema.safeParse(output).data?.exitCode ?? null) : null;
  const trimmedName = observedToolName(name.slice(0, 128));
  return {
    name: trimmedName,
    callId,
    lifecycle: outcome === 'unknown' ? 'running' : 'completed',
    outcome:
      outcome === 'succeeded' && exitCode !== null && exitCode !== 0 ? 'failed' : outcome,
    exitCode: outcome === 'unknown' ? null : exitCode,
    ...buildToolPayload({
      toolName: trimmedName ?? 'tool',
      input,
      output: outcome === 'unknown' ? undefined : output,
    }),
  };
}
