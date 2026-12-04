import { statSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from 'stitchkit';
import { z } from 'zod';
import type { ClaudeProfileBinding } from '../../../config/claudeProfileSchema.ts';
import type { ModelSelection } from '../../../config/modelSelectionFlags.ts';
import { pageModelCatalog } from '../../../control/modelPage.ts';
import type {
  ControlModel,
  ControlModelCatalog,
  ControlModelsRead,
} from '../../../control/schema/model.ts';
import { refusals } from '../../../control/schema/refusals.ts';
import { effortAccepted } from '../../../control/selection.ts';
import { requireLiveNativeRuntime } from '../../../runtime/inactiveRefusal.ts';
import { hasNativeRuntime } from '../../../runtime/modes.ts';
import { modelSelectionLabel } from '../../../runtime/selectionSchema.ts';
import { managedRuntimeRoot, readManagedRuntimeStatus } from '../../../runtime/status.ts';
import { privateRuntimeDirectory, readPrivateJson } from '../../../runtime/store.ts';
import { loadSessions } from '../../../session/registry.ts';
import type { MachineConfig, Session } from '../../../types.ts';
import { atomicWrite } from '../../../util/atomic.ts';
import { log } from '../../../util/log.ts';
import { selectClaudeProfile } from '../namedProfiles.ts';
import { claudeProfile } from '../profileRoot.ts';
import { probeClaudeModels } from './hostProbe.ts';
import { resolveAgentSdk } from './resolve.ts';

/**
 * The models this host's runtime actually offers, published by the writer that can ask.
 *
 * The catalog read runs in a different process from the session, and only the session holds a live
 * connection — so the owner asks once at startup and leaves the answer beside its status file, the
 * way the other native runtimes already do. A read that invented a list instead would be answering
 * about a runtime it never spoke to.
 */

const ModelSchema = z
  .object({
    provider: z.string().min(1).max(128),
    id: z.string().min(1).max(256),
    model: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256),
    description: z.string().max(2_048),
    hidden: z.boolean(),
    isDefault: z.boolean(),
    inputModalities: z.array(z.string().min(1).max(64)).max(16),
    serviceTiers: z
      .array(z.object({ id: z.string(), name: z.string(), description: z.string() }))
      .max(8),
    supportedReasoningEfforts: z
      .array(z.object({ reasoningEffort: z.string(), description: z.string() }).strict())
      .max(32)
      .optional(),
  })
  .strict();
const PreparedSchema = z
  .object({
    registrationGeneration: z.uuid(),
    /**
     * When the owner asked the runtime for this list.
     *
     * Optional because catalogs written before this field existed are still the best answer this
     * host has; a read falls back to the file's own timestamp rather than discarding them.
     */
    observedAt: z.string().max(64).optional(),
    models: z.array(ModelSchema).max(128),
  })
  .strict();
const MAX_BYTES = 512 * 1024;
const path = (m: MachineConfig, s: Session) => join(managedRuntimeRoot(m, s), 'models.json');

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
function efforts(model: SupportedModel): { reasoningEffort: string; description: string }[] {
  if (model.supportsEffort === false) return [];
  return (model.supportedEffortLevels ?? []).slice(0, 32).map((level) => ({
    reasoningEffort: level,
    description: '',
  }));
}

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
    description: [model.description ?? '', model.resolvedModel ? `→ ${model.resolvedModel}` : '']
      .filter((part) => part.length > 0)
      .join(' ')
      .slice(0, 2_048),
    hidden: false,
    // The runtime reports what it would use when nobody chooses; marking that row is how a chooser
    // shows "current" without a second request.
    isDefault: current !== null && (model.value === current || model.resolvedModel === current),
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

export async function writeClaudeCatalog(
  m: MachineConfig,
  s: Session,
  models: readonly ControlModel[],
): Promise<void> {
  const bytes = JSON.stringify(
    PreparedSchema.parse({
      registrationGeneration: s.registrationGeneration,
      observedAt: new Date().toISOString(),
      models,
    }),
  );
  if (Buffer.byteLength(bytes) > MAX_BYTES)
    throw new Error('Native Claude catalog exceeds its bounded projection');
  // The write would create the runtime root itself, at whatever the umask allows, and every later
  // private write into it then refuses the directory. Ordering happens to save this today; stating
  // the requirement here is what keeps it true when the order changes.
  privateRuntimeDirectory(managedRuntimeRoot(m, s));
  await atomicWrite(path(m, s), bytes, 0o600);
}

/**
 * A caller can choose a model before creating a conversation. Reuse a catalog published by an
 * owner on the same host, in the same Claude configuration and pinned account.
 *
 * So the answer is the newest catalog any owner left behind, said to be exactly that: with when it
 * was observed, and whether the session that published it is still running. A list from a session
 * that has since stopped is still the best answer this host has; calling it current would be the
 * lie, and refusing to give it at all is what sent callers off to hardcode model names.
 */
function hostCatalog(
  m: MachineConfig,
  profile?: ClaudeProfileBinding,
): { models: readonly ControlModel[]; observedAt: string | null; live: boolean } | null {
  let best: { models: readonly ControlModel[]; observedAt: string | null; live: boolean } | null =
    null;
  for (const candidate of loadSessions(m)) {
    if (candidate.agent !== 'claude' || !hasNativeRuntime(candidate)) continue;
    const effective = claudeProfile(candidate, m);
    if (
      effective.ownCredentials ||
      effective.configDir !== (profile?.configDir ?? null) ||
      candidate.profile?.accountDigest !== profile?.accountDigest
    )
      continue;
    const file = path(m, candidate);
    const prepared = readPrivateJson(file, PreparedSchema, MAX_BYTES);
    if (
      prepared === null ||
      prepared.registrationGeneration !== candidate.registrationGeneration ||
      prepared.models.length === 0
    )
      continue;
    // A catalog written before the field existed still counts; its file says when it was written.
    let observedAt = prepared.observedAt ?? null;
    if (observedAt === null) {
      try {
        observedAt = statSync(file).mtime.toISOString();
      } catch {
        observedAt = null;
      }
    }
    const live = !candidate.archived && readManagedRuntimeStatus(m, candidate).status === 'live';
    // Newest wins, and a live publisher outranks a stopped one at the same instant: both describe
    // the same installation, and the live one can still be asked again.
    const better =
      best === null ||
      (live && !best.live) ||
      (live === best.live && (observedAt ?? '') > (best.observedAt ?? ''));
    if (better) best = { models: prepared.models, observedAt, live };
  }
  return best;
}

/**
 * Refuse a create whose model this host's catalog does not offer.
 *
 * Uses the same authority order as `readClaudeHostModels`: a live session's catalog, then a
 * bounded host probe, falling back to a stopped session's stale catalog when the probe fails.
 * A host with neither a published catalog nor a reachable probe cannot judge the selection, so
 * the runtime itself refuses an unknown key at admission.
 */
export async function validateClaudeSelection(
  m: MachineConfig,
  selection: ModelSelection,
  signal: AbortSignal,
  profile?: ClaudeProfileBinding,
): Promise<void> {
  signal.throwIfAborted();
  if (selection.provider !== 'claude')
    throw refusals.errors.MODEL_UNAVAILABLE({
      message: `Model ${modelSelectionLabel(selection)} is absent from this host's catalog`,
    });
  const best = hostCatalog(m, profile);
  let models: readonly ControlModel[] | null = null;
  if (best?.live) {
    models = best.models;
  } else if ('path' in resolveAgentSdk(m)) {
    try {
      models = (await probeClaudeModels(m, signal, profile)).models;
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted();
      if (error instanceof AppError && error.code === 'UNSUPPORTED') throw error;
      log.debug({
        msg: 'claude host model probe failed during selection validation',
        err: String(error),
      });
      models = best?.models ?? null;
    }
  } else {
    models = best?.models ?? null;
  }
  if (models === null) return;
  const row = models.find((item) => (item.model ?? item.id) === selection.model);
  if (row === undefined)
    throw refusals.errors.MODEL_UNAVAILABLE({
      message: `Model ${modelSelectionLabel(selection)} is absent from this host's catalog`,
    });
  if (!effortAccepted(row, selection.effort))
    throw refusals.errors.UNSUPPORTED({
      message: `Model ${modelSelectionLabel(selection)} does not offer the requested effort`,
    });
}

/**
 * Answer without a session, or say precisely why this host cannot.
 *
 * Prefers a catalog published by a live native session in the same profile; when none is running,
 * probes the installed runtime directly for a fresh `live` catalog, falling back to the newest
 * stopped session's catalog marked `stale` only if the probe fails.
 */
async function readClaudeHostModels(
  m: MachineConfig,
  input: ControlModelsRead,
  signal: AbortSignal,
): Promise<ControlModelCatalog> {
  signal.throwIfAborted();
  if (input.launchRecipe !== undefined)
    throw refusals.errors.UNSUPPORTED({
      message: 'This runtime does not accept a Codex launch recipe',
    });
  if (!('path' in resolveAgentSdk(m)))
    throw refusals.errors.UNSUPPORTED({
      message: 'This host does not publish a catalog for this runtime',
    });
  const profile =
    input.profile === undefined ? undefined : selectClaudeProfile(m, 'claude', input.profile);
  const best = hostCatalog(m, profile);
  if (best?.live)
    return pageModelCatalog(best.models, input, {
      kind: 'host',
      ...(profile ? { profile: profile.name } : {}),
      machine: m.rcPrefix,
      runtime: 'claude',
      provider: 'claude',
      providerLabel: null,
      observedAt: best.observedAt,
      freshness: 'live',
    });
  let probed: Awaited<ReturnType<typeof probeClaudeModels>>;
  try {
    probed = await probeClaudeModels(m, signal, profile);
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof AppError && error.code === 'UNSUPPORTED') throw error;
    if (best !== null) {
      log.debug({
        msg: 'claude host model probe failed; returning stale catalog',
        err: String(error),
      });
      return pageModelCatalog(best.models, input, {
        kind: 'host',
        ...(profile ? { profile: profile.name } : {}),
        machine: m.rcPrefix,
        runtime: 'claude',
        provider: 'claude',
        providerLabel: null,
        observedAt: best.observedAt,
        freshness: 'stale',
      });
    }
    if (error instanceof AppError) throw error;
    throw refusals.errors.UNAVAILABLE({
      message: `No session on this host has published its catalog and the runtime could not be asked directly (${error instanceof Error ? error.message : String(error)}); start one session on this host to publish it: stitchmux new <name> <dir> --agent claude --runtime native`,
    });
  }
  return pageModelCatalog(probed.models, input, {
    kind: 'host',
    ...(profile ? { profile: profile.name } : {}),
    machine: m.rcPrefix,
    runtime: 'claude',
    provider: 'claude',
    providerLabel: null,
    observedAt: probed.observedAt,
    // Asked of this installation just now, with no session between the answer and the runtime.
    freshness: 'live',
  });
}

export async function readClaudeModels(
  m: MachineConfig,
  input: ControlModelsRead,
  session: Session | undefined,
  signal: AbortSignal,
): Promise<ControlModelCatalog> {
  if (session === undefined) return await readClaudeHostModels(m, input, signal);
  if (!hasNativeRuntime(session))
    // The interactive mode has no catalog to read, and answering with the native mode's
    // unavailability would describe a runtime this session is not running. Dispatch keys on the
    // agent alone, so this is where the two modes part.
    throw refusals.errors.UNSUPPORTED({ message: 'This runtime does not expose a model catalog' });
  if (input.launchRecipe !== undefined)
    throw refusals.errors.UNSUPPORTED({
      message: 'This runtime does not accept a Codex launch recipe',
    });
  requireLiveNativeRuntime(m, session, () =>
    refusals.errors.UNAVAILABLE({ message: 'Native runtime catalog is unavailable' }),
  );
  const prepared = readPrivateJson(path(m, session), PreparedSchema, MAX_BYTES);
  if (prepared === null || prepared.registrationGeneration !== session.registrationGeneration)
    throw refusals.errors.UNAVAILABLE({ message: 'Native runtime catalog is unavailable' });
  return pageModelCatalog(
    prepared.models,
    input,
    {
      kind: 'session',
      ...(session.profile ? { profile: session.profile.name } : {}),
      machine: m.rcPrefix,
      runtime: 'claude',
      provider: 'claude',
      providerLabel: null,
      observedAt: prepared.observedAt ?? null,
      // Read from the session that holds the runtime right now, so it is current by construction.
      freshness: 'live',
    },
    input.target,
  );
}
