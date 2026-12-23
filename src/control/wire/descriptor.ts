import { serviceDescriptorFromContract } from '@stitchwire/client';
import { SERVICE_MAX_RESPONSE_BYTES } from '@stitchwire/client/contracts';
import { keysOf } from '../../util/keysOf.ts';
import { VERSION } from '../../util/version.ts';
import { controlContract } from '../schema/contract.ts';

const responseBytes: Partial<Record<keyof typeof controlContract.endpoints, number>> = {};
for (const id of keysOf(controlContract.endpoints))
  responseBytes[id] = SERVICE_MAX_RESPONSE_BYTES;

/** The descriptor and the implementation are compiled from the same contract and release. */
export const wireControlDescriptor = serviceDescriptorFromContract(controlContract, {
  service: 'stitchmux.control',
  revision: VERSION,
  maxInflight: 8,
  responseBytes,
});
