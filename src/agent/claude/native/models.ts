import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import type { ControlModel } from '../../../control/schema/model.ts';
import { keysOf } from '../../../util/keysOf.ts';
import { log } from '../../../util/log.ts';

/**
 * Map the runtime's answer into the catalog shape.
 *
 * `provider: 'claude'` on every row, because that is what serves them — the same word the session's
 * own provenance carries, so a chooser never has to reconcile two names for one runtime.
 */
export function claudeModels(
  models: readonly SupportedModel[],
  current: string | null,
): ControlModel[] {
  return models.slice(0, 128).map((model) => ({
    provider: 'claude',
    id: model.value,
    /**
     * The id a caller SELECTS with, not the one it resolves to.
     *
     * Turn validation matches a session's stored selection against this field, and a selection
     * carries the alias a person chose (`haiku`), not the wire id behind it
     * (`claude-haiku-4-5-…`). Publishing the resolved id here made every alias selection look like a
     * model the catalog does not offer, and the control plane refused the turn.
     */
    model: model.value,
    displayName: (model.displayName ?? model.value).slice(0, 256),
    // The resolved id is real information a chooser wants; it just is not the matching key.
    description: [
      model.description ?? '',
      model.resolvedModel ? `→ ${model.resolvedModel}` : '',
    ]
      .filter((part) => part.length > 0)
      .join(' ')
      .slice(0, 2_048),
    hidden: false,
    // The runtime reports what it would use when nobody chooses; marking that row is how a chooser
    // shows "current" without a second request.
    isDefault:
      current !== null && (model.value === current || model.resolvedModel === current),
    /**
     * Stated here rather than reported: the runtime's model list carries no modality field at all.
     * Every model this runtime offers accepts images, which is a property of the family and not a
     * guess about an unknown row — and the alternative was worse than a label, because a catalog
     * claiming text-only makes the control plane REFUSE an image the runtime would have accepted.
     */
    inputModalities: ['text', 'image'],
    serviceTiers: [],
    ...(efforts(model).length === 0 ? {} : { supportedReasoningEfforts: efforts(model) }),
  }));
}

/** What the runtime reported about a model, kept to the fields a chooser needs. */
export interface SupportedModel {
  value: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly string[];
}

/**
 * What the runtime says a model's effort levels are, in the shape a chooser reads.
 *
 * A turn carrying an effort is validated against this list, so a model that reports none accepts no
 * effort at all — which is the honest answer for a model without the parameter, and the reason this
 * is read from the runtime rather than filled in with the five names the type happens to allow.
 */
function efforts(
  model: SupportedModel,
): { reasoningEffort: string; description: string }[] {
  if (model.supportsEffort === false) return [];
  return (model.supportedEffortLevels ?? []).slice(0, 32).map((level) => ({
    reasoningEffort: level,
    description: '',
  }));
}

/** Every level the SDK takes, held complete by the compiler. */
const EFFORT_LEVELS: Readonly<Record<EffortLevel, true>> = {
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

/** A chosen effort as the SDK's own setting; a level this SDK does not know is said and left out. */
export function effortSettings(effort: string): { effortLevel?: EffortLevel } {
  const effortLevel = keysOf(EFFORT_LEVELS).find((level) => level === effort);
  if (effortLevel === undefined)
    log.warn({ msg: 'effort level unknown to the agent SDK', effort });
  return effortLevel === undefined ? {} : { effortLevel };
}
