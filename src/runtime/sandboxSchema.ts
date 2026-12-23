import { z } from 'zod';

/**
 * OS process isolation profile for a managed native runtime.
 *
 * - `workspace-strict`: read/write confined to the session's workspace, provider profile dir and
 *   private tmp; hides sibling workspaces, host secrets and StitchMux's own control socket.
 * - `workspace-readonly`: read-only workspace mount + zero workspace writes (used by delegated
 *   read-only runtimes such as Antigravity managed-child).
 */
export const SandboxPolicySchema = z.enum(['workspace-strict', 'workspace-readonly']);
export type SandboxPolicy = z.infer<typeof SandboxPolicySchema>;

const SafeAbsolutePathSchema = z
  .string()
  .startsWith('/')
  .max(4_096)
  .refine((value) => !/[\0\r\n]/.test(value) && !value.split('/').includes('..'), {
    message:
      'Path must be a normalized absolute path without control characters or traversal',
  });

/** Explicit host Unix socket exposed inside an OS-sandboxed provider process (e.g. per-space MCP). */
export const SandboxUnixSocketSchema = z
  .object({
    hostPath: SafeAbsolutePathSchema,
    mountPath: SafeAbsolutePathSchema.optional(),
  })
  .strict();
export type SandboxUnixSocket = z.infer<typeof SandboxUnixSocketSchema>;

const sessionResourceLimitsFields = {
  memoryMaxMb: z.number().int().min(64).max(262_144).optional(),
  memorySwapMaxMb: z.number().int().min(0).max(262_144).optional(),
  cpuQuotaPercent: z.number().int().min(1).max(12_800).optional(),
  cpuWeight: z.number().int().min(1).max(10_000).optional(),
  runtimeMaxSeconds: z.number().int().min(1).max(31_536_000).optional(),
};
/**
 * Cgroup resource limits applied outside `_run` via `stitchkit/service-host/work`
 * (`WorkScopeLimits`). Strict for inputs and disk config; `SessionResourceLimitsOutputSchema`
 * strips unknown additive keys in wire outputs.
 */
export const SessionResourceLimitsSchema = z.object(sessionResourceLimitsFields).strict();
export const SessionResourceLimitsOutputSchema = z.object(sessionResourceLimitsFields);
export type SessionResourceLimits = z.infer<typeof SessionResourceLimitsSchema>;

/** Combine two resource limit policies, always keeping the stricter (smaller) bound per field. */
export function mergeStricterResourceLimits(
  a?: SessionResourceLimits,
  b?: SessionResourceLimits,
): SessionResourceLimits | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const pickMin = (x: number | undefined, y: number | undefined): number | undefined =>
    x === undefined ? y : y === undefined ? x : Math.min(x, y);
  const merged: SessionResourceLimits = {
    ...(pickMin(a.memoryMaxMb, b.memoryMaxMb) === undefined
      ? {}
      : { memoryMaxMb: pickMin(a.memoryMaxMb, b.memoryMaxMb) }),
    ...(pickMin(a.memorySwapMaxMb, b.memorySwapMaxMb) === undefined
      ? {}
      : { memorySwapMaxMb: pickMin(a.memorySwapMaxMb, b.memorySwapMaxMb) }),
    ...(pickMin(a.cpuQuotaPercent, b.cpuQuotaPercent) === undefined
      ? {}
      : { cpuQuotaPercent: pickMin(a.cpuQuotaPercent, b.cpuQuotaPercent) }),
    ...(pickMin(a.cpuWeight, b.cpuWeight) === undefined
      ? {}
      : { cpuWeight: pickMin(a.cpuWeight, b.cpuWeight) }),
    ...(pickMin(a.runtimeMaxSeconds, b.runtimeMaxSeconds) === undefined
      ? {}
      : { runtimeMaxSeconds: pickMin(a.runtimeMaxSeconds, b.runtimeMaxSeconds) }),
  };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** Combine two sandbox policies, always keeping the stricter isolation level. */
export function mergeStricterSandboxPolicy(
  a?: SandboxPolicy,
  b?: SandboxPolicy,
): SandboxPolicy | undefined {
  if (a === 'workspace-readonly' || b === 'workspace-readonly')
    return 'workspace-readonly';
  if (a === 'workspace-strict' || b === 'workspace-strict') return 'workspace-strict';
  return undefined;
}
