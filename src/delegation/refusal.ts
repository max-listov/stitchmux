import { refusals } from '../control/schema/refusals.ts';

export function delegationRefused(message: string): never {
  throw refusals.errors.DELEGATION_REFUSED({ message });
}
