import { z } from 'zod';
import {
  LaunchRecipeMetadataSchema,
  ModelSelectionSchema,
} from '../../config/launchSchema.ts';
import { ApplicationPolicyMetadataSchema } from '../../policy/reference.ts';

/**
 * What a session was LAUNCHED with — so "does this one still need a restart?" is a fact you can
 * read, not something the operator has to remember.
 *
 * Everything that shapes an agent's behaviour is injected at launch: the system prompt (chat block,
 * prompt modules, its own fleet address), `--settings` (the chat Stop hook, statusline, RC), the
 * permission mode, and the supervisor code itself. So a change to any of them lands only on the next
 * restart. stitchmux already SAYS this at the moment you act ("applies on: stitchmux restart …"), but a line
 * that scrolls away is not a state you can check an hour later.
 *
 * The question is deliberately NOT "is the version older". That measure lies in both directions: a
 * release that didn't touch the prompt would flag every session for nothing, while `stitchmux chat on`
 * doesn't move the version at all yet absolutely requires a restart. The honest question is
 * **"would relaunching now give it something different?"** — which is directly computable.
 */
export const LaunchStampSchema = z.object({
  version: z.string(),
  hash: z.string(), // normalized launch argv
  permissionMode: z.string(),
  chatEnabled: z.boolean(),
  promptModules: z.array(z.string()).default([]),
  /** The stitchmux-controlled env var NAMES this launch injected — never their values. `null` means the
   *  stamp predates this field: unknown, never reported as stale (same doctrine as a missing stamp). */
  envKeys: z.array(z.string()).nullable().default(null),
  /**
   * Digests of what the launch read OUTSIDE argv, keyed by the reason each one would print: the
   * agent's global rule set, its MCP configuration, the env files the supervisor's runtime mixes in.
   * A `null` value inside the map is a stable "this input does not exist here"; the whole field being
   * `null` means the stamp predates it — unknown, and never reported as stale, the same doctrine that
   * governs a missing stamp.
   */
  inputs: z.record(z.string(), z.string().nullable()).nullable().default(null),
  /** Safe immutable host recipe identity. Older stamps omit it and therefore remain unknown rather
   * than stale; recipe definitions and environment values never enter the stamp. */
  launchRecipe: LaunchRecipeMetadataSchema.optional(),
  modelSelection: ModelSelectionSchema.optional(),
  applicationPolicy: ApplicationPolicyMetadataSchema.optional(),
  /**
   * The directory this launch ran in.
   *
   * Not derivable from argv: the cwd is given to tmux, not to the agent, so a session whose declared
   * directory changed would otherwise look identical to one that never moved. `null` is a stamp
   * written before this field — unknown, never stale, the same doctrine as the rest.
   */
  dir: z.string().nullable().default(null),
  /**
   * Short SHA-256 digest of the `stitchmux.js` bundle this resident native owner was launched
   * from. `null` for interactive TUI sessions (whose hooks resolve the binary on each run), dev
   * TypeScript runs, or legacy stamps written before this field existed.
   */
  runtimeBundle: z.string().nullable().optional(),
  ts: z.number(),
});

export type LaunchStamp = z.infer<typeof LaunchStampSchema>;
