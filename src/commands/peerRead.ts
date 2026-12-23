import { existsSync, readFileSync } from 'node:fs';
import { createClient, createHttpClient } from 'stitchkit';
import { createUnixClientTransport, UnixClientTransportError } from 'stitchkit/server';
import { machineConfigPath, resolveMonitoringLocation } from '../config/location.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { controlSocket } from '../control/transport/socketPath.ts';
import { parseKnown } from '../fleet/peerDelta.ts';
import { peerReadContract } from '../fleet/peerReadContract.ts';
import { loadOnDemand } from '../util/loadOnDemand.ts';
import { writeOut } from '../util/stdout.ts';

const USAGE =
  'usage: stitchmux _peer-read list [--known <digests>] | identities [--known <digests>] | chat-log -n <N> [--until <time>] [--between <address>]… [--known <digests>]';

type Request =
  | { kind: 'list' | 'identities'; known: string[] }
  | {
      kind: 'chat-log';
      limit: number;
      until: string | null;
      between: string[];
      known: string[];
    };

function parse(args: readonly string[]): Request | null {
  const [kind, ...rest] = args;
  let known: string[] = [];
  let limit: number | null = null;
  let until: string | null = null;
  const between: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (value === undefined) return null;
    if (rest[i] === '--known') known = [...parseKnown(value)];
    else if (rest[i] === '-n' && /^\d+$/.test(value)) limit = Number(value);
    else if (rest[i] === '--until') until = value;
    else if (rest[i] === '--between') between.push(value);
    else return null;
  }
  if ((kind === 'list' || kind === 'identities') && limit === null)
    return { kind, known };
  if (kind === 'chat-log' && limit !== null)
    return { kind, limit, until, between, known };
  return null;
}

/**
 * The request never reached a daemon: nothing listens on the socket. A daemon that died leaves its
 * socket file behind, so the file existing proves nothing; the client reports the refused connect
 * wrapped in its own error, with the transport's verdict as the cause.
 */
function neverDispatched(error: unknown): boolean {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 8; depth++) {
    if (cause instanceof UnixClientTransportError)
      return cause.delivery === 'not-dispatched';
    cause = cause.cause;
  }
  return false;
}

/**
 * `stitchmux _peer-read` — what a fleet reader on another machine runs here. It relays: the daemon
 * builds the answer with its caches warm (`fleet/peerRead.ts`), and this process only asks over the
 * local control socket and prints. Nothing heavier than that client is loaded.
 *
 * A daemon that is not running is not a machine with nothing on it: then, and only when the request
 * never reached the daemon, the same answer is built here, cold, by the same functions.
 */
export async function cmdPeerRead(args: string[]): Promise<number> {
  const request = parse(args);
  if (request === null) {
    console.error(USAGE);
    return 2;
  }
  const path = machineConfigPath();
  const location = resolveMonitoringLocation(
    existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {},
  );
  const socket = controlSocket(location);
  let answer: Record<string, unknown> | null = null;
  if (existsSync(socket)) {
    const transport = createUnixClientTransport({
      socketPath: socket,
      maxConnections: 1,
      maxRequestBytes: 128 * 1024,
      maxResponseBytes: 16 * 1024 * 1024,
      maxHeaderBytes: 16 * 1024,
      headersTimeoutMs: 20_000,
      maxRedirects: 0,
    });
    const client = createClient(
      peerReadContract,
      createHttpClient({
        baseUrl: 'http://stitchmux.local',
        fetch: transport.fetch,
        timeout: 20_000,
        retry: { limit: 0 },
      }),
    );
    try {
      answer =
        request.kind === 'chat-log'
          ? await client['chat-log']({
              limit: request.limit,
              until: request.until,
              between: request.between,
              known: request.known,
            })
          : await client[request.kind]({ known: request.known });
    } catch (error) {
      if (!neverDispatched(error)) throw error;
    } finally {
      await transport.close();
    }
  }
  if (answer === null) {
    // load-on-demand: the whole inventory costs 100 ms, and a daemon that answers makes it needless.
    const { peerChatLogAnswer, peerIdentitiesAnswer, peerListAnswer } =
      await loadOnDemand(() => import('../fleet/peerRead.ts'));
    const m = loadMachineConfig();
    answer =
      request.kind === 'chat-log'
        ? peerChatLogAnswer(m, request, request.known)
        : request.kind === 'identities'
          ? await peerIdentitiesAnswer(m, request.known)
          : await peerListAnswer(m, request.known);
  }
  await writeOut(`${JSON.stringify(answer)}\n`);
  return 0;
}
