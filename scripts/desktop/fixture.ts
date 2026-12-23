/**
 * A StitchMux daemon that is not there: the real control contract, served over a Unix socket with
 * invented sessions. The native app's checks, pictures and development run against it, so none of
 * them can touch a live session, and every answer passes the schemas the daemon answers with.
 *
 *   bun scripts/desktop/fixture.ts <socket path>
 */

import { createServer, type Handlers, implement } from 'stitchkit/server';
import { controlHostContract } from '../../src/control/grants/hostContract.ts';
import { controlContract } from '../../src/control/schema/contract.ts';
import { controlEventsContract } from '../../src/control/schema/eventsContract.ts';
import { refusals } from '../../src/control/schema/refusals.ts';
import { keysOf } from '../../src/util/keysOf.ts';
import { control } from './control.ts';
import { events } from './events.ts';
import { host } from './host.ts';

const socket = process.argv[2];
if (!socket) throw new Error('Usage: fixture.ts <socket path>');

type Endpoints = Parameters<typeof implement>[0]['endpoints'];

/** What the invented daemon answers, and a refusal by name for everything else the contract has. */
function answered<C extends Endpoints>(
  { endpoints }: { endpoints: C },
  handlers: Partial<Handlers<C>>,
): Handlers<C> {
  const all: Partial<Record<string, unknown>> = { ...handlers };
  for (const key of keysOf(endpoints))
    all[key] ??= () => {
      throw refusals.errors.UNSUPPORTED({
        message: `The invented daemon does not answer ${key}`,
      });
    };
  if (!isWhole(endpoints, all)) throw new Error('A contract is left without answers');
  return all;
}

const isWhole = <C extends Endpoints>(
  endpoints: C,
  handlers: object,
): handlers is Handlers<C> => keysOf(endpoints).every((key) => key in handlers);

createServer({
  unix: { path: socket, mode: 0o600 },
  services: [
    implement(controlContract, answered(controlContract, control)),
    implement(controlHostContract, answered(controlHostContract, host)),
    implement(controlEventsContract, answered(controlEventsContract, events)),
  ],
  maxJsonBodyBytes: 512 * 1024,
  logging: false,
});
console.log('ready');
