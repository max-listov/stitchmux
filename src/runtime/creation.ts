import { refusals } from '../control/schema/refusals.ts';
import type { Session } from '../types.ts';
import { type RuntimeCapabilityOptions, runtimeCapabilities } from './capabilities.ts';

/** Admission is checked before discovery and again at the provider boundary, including restart. */
export function assertInferenceFreeCreate(
  input: Pick<Session, 'agent' | 'runtime' | 'modelSelection'> & {
    initialization?: 'allow-inference' | 'no-inference' | undefined;
    delegation?: unknown;
  },
  options: RuntimeCapabilityOptions = {},
): void {
  if (input.initialization !== 'no-inference') return;
  const creation = runtimeCapabilities(
    { agent: input.agent, runtime: input.runtime },
    options,
  ).creation;
  if (!creation.noInference)
    throw refusals.errors.NO_INFERENCE_CREATE_UNSUPPORTED({
      message: `No-inference create is unsupported: ${creation.reason}`,
    });
  if (!creation.requirements?.length) return;
  if (
    input.delegation === undefined ||
    input.modelSelection?.provider !== input.agent ||
    input.modelSelection.model === 'default'
  )
    throw refusals.errors.NO_INFERENCE_CREATE_REQUIREMENTS({
      message:
        'No-inference create requires immutable delegation and an explicit provider/model',
    });
}
