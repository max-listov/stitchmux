import { createContractFactory } from 'stitchkit/contract';
import { z } from 'zod';

/**
 * The one `defineContract` of this project. Every contract here is served on this machine to its own
 * user, and must say so: a contract without a scope would be a public one. An operation is served over
 * HTTP alone until it names the other surfaces it is offered on.
 */
export const { defineContract } = createContractFactory<'local'>().configure({
  toolExposure: { default: ['HTTP'] },
});

/** The input of an operation that takes none. */
export const EmptyInputSchema = z.object({}).strict();
