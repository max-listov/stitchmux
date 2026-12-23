import { z } from 'zod';

/**
 * Why a session row reports `model: null`. Always `null` whenever `model` is populated.
 *
 * Kept in its own pure-Zod leaf so browser-safe schemas (`src/inventory/listSchema.ts`,
 * `@stitchmux/client`) can share the single canonical enum without pulling in server-only
 * monitoring modules (`src/session/boundary.ts`).
 *
 * - `stopped`: session is not running (including archived/sleeping sessions).
 * - `blocked`: session is blocked by a lifecycle block or unavailable native status.
 * - `metrics-unavailable`: running interactive Claude session with no assistant turn yet and
 *   missing, unreadable, or pre-restart (stale) status-line metrics.
 * - `no-assistant-turn`: running session with no assistant turn / model selection reported yet
 *   (a non-status-line runtime, or fresh status-line metrics carrying no model).
 */
export const ModelReasonSchema = z.enum([
  'stopped',
  'blocked',
  'no-assistant-turn',
  'metrics-unavailable',
]);
export type ModelReason = z.infer<typeof ModelReasonSchema>;
