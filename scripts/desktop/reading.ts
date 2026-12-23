/**
 * The daemon of this Mac, for reading only: the app in front of it shows the real sessions and can
 * change nothing in them. Every call that is not a reading by its own contract is refused here,
 * before the daemon hears of it, and remembered: an app that is only looked at makes none.
 */
import { loadMachineConfig } from '../../src/config/machine.ts';
import { controlHostContract } from '../../src/control/grants/hostContract.ts';
import { controlContract } from '../../src/control/schema/contract.ts';
import { controlEventsContract } from '../../src/control/schema/eventsContract.ts';
import { controlSocket } from '../../src/control/transport/socketPath.ts';

/** The host contract does not say what its operations do, so its readings are named. */
const HOST_READINGS = [
  'grant.list',
  'grant.request.list',
  'host.doctor',
  'profile.list',
] as const;

/** The commands of the app that only read. */
export const READING_COMMANDS = ['transcript', 'logs'] as const;

/** `POST /control/session/list` and the like, each a call that leaves everything as it is. */
export function readings(): Set<string> {
  const calls = new Set<string>();
  const add = (prefix: string, endpoint: { method: string; path: string }) =>
    calls.add(`${endpoint.method} ${`/${prefix}${endpoint.path}`.replace(/\/$/, '')}`);
  for (const endpoint of Object.values(controlContract.endpoints))
    if (endpoint.effect === 'read') add(controlContract.meta.prefix, endpoint);
  // Subscriptions: there is nothing in this contract that writes.
  for (const endpoint of Object.values(controlEventsContract.endpoints))
    add(controlEventsContract.meta.prefix, endpoint);
  for (const name of HOST_READINGS)
    add(controlHostContract.meta.prefix, controlHostContract.endpoints[name]);
  return calls;
}

export function serveReadings(
  socket: string,
  daemon = controlSocket(loadMachineConfig()),
) {
  const allowed = readings();
  const refused = new Set<string>();
  const server = Bun.serve({
    unix: socket,
    // A summary of ninety days takes longer than the usual ten seconds.
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      const call = `${request.method} ${url.pathname.replace(/\/$/, '')}`;
      if (!allowed.has(call)) {
        refused.add(call);
        return Response.json(
          { code: 'FORBIDDEN', message: 'Only readings pass here', retryable: false },
          { status: 403 },
        );
      }
      return fetch(`http://localhost${url.pathname}${url.search}`, {
        unix: daemon,
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: request.signal,
      });
    },
  });
  return { refused, stop: () => server.stop(true) };
}
