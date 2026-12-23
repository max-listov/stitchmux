import type { MachineConfig } from '../types.ts';
import { keysOf } from '../util/keysOf.ts';
import { runtimeAvailability } from './availability.ts';
import { RuntimeCatalogSchema, runtimeCapabilities } from './capabilities.ts';
import { runtimeModes } from './modes.ts';
import { probeHostProcessSandbox } from './processSandbox.ts';

/** Configuration availability is not native readiness. Version evidence arrives from the admitted driver. */
export async function readRuntimeCatalog(m: MachineConfig) {
  // One row per mode an agent actually has, walked from the table rather than written out: a
  // hand-kept list is how a mode came to be described in two places that could disagree. The
  // native mode is reported whether or not this host enabled it, with the difference stated — a
  // caller that cannot see the row cannot tell "this build has no such mode" from "this host chose
  // not to enable it", and those call for different actions.
  const entries = keysOf(runtimeModes).flatMap((runtime) =>
    runtimeModes[runtime].creatable.map((mode) => ({ runtime, mode })),
  );
  const [sandboxProbe, available] = await Promise.all([
    probeHostProcessSandbox(m),
    Promise.all(
      entries.map(async ({ runtime, mode }) => ({
        runtime,
        mode,
        availability: await runtimeAvailability(m, runtime, mode),
      })),
    ),
  ]);
  const rows = available.map(({ runtime, mode, availability }) => ({
    runtime,
    mode,
    ...availability,
    capabilities: runtimeCapabilities(
      { agent: runtime, runtime: mode },
      { processSandboxAvailable: sandboxProbe.available },
    ),
  }));
  return RuntimeCatalogSchema.parse({ runtimes: rows });
}
