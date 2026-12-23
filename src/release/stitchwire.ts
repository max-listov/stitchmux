import { product as stitchwire } from '@stitchwire/client/product';
import {
  createLocalProductMachine,
  createProductInstaller,
  type ProductInstaller,
} from 'stitchkit/products/install';

/** The oldest StitchWire this StitchMux talks to other machines through. */
export const STITCHWIRE_VERSION = '0.65.1';

/**
 * Bring StitchWire to a machine that has none, through the installer every application uses, and
 * answer with a line for a person. An installed one is left as it is, at any version. Without it
 * StitchMux runs the sessions of this machine, so a failure is said and stops nothing.
 */
export async function ensureStitchwire(
  installer: ProductInstaller = createProductInstaller({
    machine: createLocalProductMachine(),
    products: [{ product: stitchwire, source: { kind: 'github-release' } }],
  }),
): Promise<string> {
  const products = [stitchwire.id];
  const alone = 'this machine runs its own sessions without it';
  try {
    const [state] = await installer.status({ products, checkLatest: false });
    if (state?.presence === 'installed')
      return `StitchWire ${state.version ?? ''}: installed`;
    if (state?.presence !== 'absent')
      return `StitchWire: unknown (${state?.reason ?? 'no answer'}); ${alone}`;
    const plan = await installer.plan({ products });
    const refusal = plan.products.find((one) => one.refusal !== null)?.refusal;
    if (plan.digest === null)
      return `StitchWire: not installed (${refusal?.reason}); ${alone}`;
    const { outcome, steps } = await installer.apply({ products, digest: plan.digest });
    if (outcome === 'done')
      return 'StitchWire: installed; connect this machine to your others: stitchwire enroll';
    const failed = steps.find((step) => step.outcome !== 'done');
    return `StitchWire: not installed (${failed?.reason ?? outcome}); ${alone}`;
  } catch (error) {
    return `StitchWire: not installed (${error instanceof Error ? error.message : String(error)}); ${alone}`;
  }
}
