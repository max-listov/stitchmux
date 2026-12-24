import { ApiError, AppError } from 'stitchkit';
import { z } from 'zod';
import type { ChatPrincipal } from '../chat/identitySchema.ts';
import type { Route } from '../fleet/address.ts';
import { type RemoteResult, runPeer } from '../fleet/transport.ts';
import type { MachineConfig } from '../types.ts';
import { isOneOf } from '../util/oneOf.ts';
import type { RemainingBudget } from './operations/refusal.ts';
import { controlContract } from './schema/contract.ts';
import { refusals } from './schema/refusals.ts';

/**
 * A control operation whose target is a session on another machine, answered by that machine's
 * daemon.
 *
 * The daemon that is asked does not act on another machine's session itself, and it does not
 * refuse either: it hands the same call — the operation's name and its validated input — to the
 * target machine, which runs `stitchmux _peer-operation <name>` with the input on stdin. That program
 * asks its own daemon over the local socket and prints one line, the answer or the refusal, which
 * comes back here as this operation's answer. The transport is the one every fleet read uses
 * (`fleet/transport.ts`): the remote route where it is configured, ssh where it is not.
 *
 * Authority is decided where the session is. The far daemon sees the call as its own machine's
 * command line, exactly as `stitchmux stop <machine>:<name>` has always arrived there, so a delegated
 * session refuses it unless that machine's own rules let its command line act. One caller is not
 * forwarded at all: a caller authenticated by this machine's declared service. Its reach is the
 * machine whose service authenticated it; forwarded, it would act on another machine with that
 * machine's command-line authority, which no service on that machine granted.
 */
export const FORWARDED_OPERATIONS = [
  'session.idle',
  'session.sleep',
  'session.wake',
  'session.pin',
  'session.chat',
  'session.start',
  'session.stop',
  'session.restart',
  'session.remove',
  'session.rename',
  'session.keys',
  'message.read',
  'project.picture',
  'session.get',
  'session.archive',
  'session.fork',
  'session.rewind',
  'transcript.read',
  'transcript.image',
  'message.send',
  'message.pending',
  'message.now',
  'message.cancel',
  'turn.steer',
  'turn.interrupt',
  'native.read',
  'native.respond',
  'terminal.prompt',
  'terminal.respond',
  'terminal.model',
  'terminal.interrupt',
  'selection.read',
  'selection.update',
  'permission.read',
  'permission.update',
  'model.list',
  'command.list',
  'command.run',
  'context.compact',
  'mcp.list',
  'mcp.control',
  'background.stop',
] as const satisfies readonly (keyof typeof controlContract.endpoints)[];
export type ForwardedOperation = (typeof FORWARDED_OPERATIONS)[number];

type Endpoints = typeof controlContract.endpoints;
export type ForwardedInput<K extends ForwardedOperation> = z.output<
  Endpoints[K]['input']
>;
export type ForwardedOutput<K extends ForwardedOperation> = z.output<
  Endpoints[K]['output']
>;

const answersOf: {
  [K in ForwardedOperation]: { output: z.ZodType<ForwardedOutput<K>> };
} = controlContract.endpoints;

const isForwardedOperation = (key: string): key is ForwardedOperation =>
  isOneOf(FORWARDED_OPERATIONS, key);

/** The one line `_peer-operation` prints: the operation's answer, or the refusal it met. */
export const PeerOperationAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.string().min(1).max(64),
      status: z.int().min(400).max(599),
      message: z.string().max(4096),
    })
    .strict(),
]);
export type PeerOperationAnswer = z.infer<typeof PeerOperationAnswerSchema>;

/** The stdin envelope sent to `stitchmux _peer-operation <name>`: validated input plus remaining budget. */
export const PeerOperationEnvelopeSchema = z
  .object({
    input: z.unknown(),
    timeoutMs: z.number().int().min(1).max(65_000).optional(),
  })
  .strict();
export type PeerOperationEnvelope = z.infer<typeof PeerOperationEnvelopeSchema>;

const DEFAULT_ENDPOINT_TIMEOUT_MS = 30_000;
const PEER_HOP_MAX_RESERVE_MS = 2_000;
const MIN_PEER_BUDGET_MS = 50;

/**
 * Split the caller's remaining call budget between the remote peer and the hop wrapping it.
 *
 * The peer receives `peerBudgetMs`, strictly smaller than `hopTimeoutMs`, which is strictly
 * smaller than the caller's own deadline: when the peer cannot admit or finish the work in time,
 * it answers with a definite refusal before the hop drops into an `unknown` delivery verdict.
 */
export function computePeerBudgets(remainingMs: number): {
  hopTimeoutMs: number;
  peerBudgetMs: number;
} | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  const total = Math.floor(remainingMs);
  const returnReserveMs = Math.min(
    PEER_HOP_MAX_RESERVE_MS,
    Math.max(MIN_PEER_BUDGET_MS, Math.floor(total * 0.2)),
  );
  const peerBudgetMs = total - returnReserveMs;
  if (peerBudgetMs < MIN_PEER_BUDGET_MS) return null;
  const hopTimeoutMs = Math.max(
    peerBudgetMs + 1,
    total - Math.floor(returnReserveMs / 3),
  );
  return { hopTimeoutMs, peerBudgetMs };
}

/** Only an unrestricted local caller is forwarded; declared-service and App Grants stay local. */
export function forwardable(principal: ChatPrincipal): boolean {
  if (principal.kind === 'app-grant') return false;
  return !(principal.kind === 'service' && principal.transport === 'declared-service');
}

const refusal = (code: string, status: number, message: string) =>
  new AppError(code, { message, status });

function endpointTimeoutMs(key: ForwardedOperation): number {
  const endpoint = controlContract.endpoints[key];
  return 'timeout' in endpoint && typeof endpoint.timeout === 'number'
    ? endpoint.timeout
    : DEFAULT_ENDPOINT_TIMEOUT_MS;
}

/**
 * Hands one call to the target machine and returns its answer as this operation's own: parsed by
 * the operation's output schema, or thrown as the refusal the far daemon gave, under its code.
 */
export async function forwardOperation<K extends ForwardedOperation>(
  m: MachineConfig,
  route: Extract<Route, { kind: 'remote' }>,
  key: K,
  input: ForwardedInput<K>,
  principal: ChatPrincipal,
  signal?: AbortSignal,
  run: typeof runPeer = runPeer,
  remainingTimeoutMs?: RemainingBudget,
): Promise<ForwardedOutput<K>> {
  if (!forwardable(principal))
    throw refusal(
      'FORBIDDEN',
      403,
      `A caller of this machine's service reaches ${route.machine} through that machine's own service`,
    );
  const rawRemaining = remainingTimeoutMs?.() ?? endpointTimeoutMs(key);
  const callerRemaining = Math.min(rawRemaining, endpointTimeoutMs(key), 65_000);
  const budgets = computePeerBudgets(callerRemaining);
  if (budgets === null) {
    throw refusals.errors.TIMEOUT({
      message: `${route.machine} was not asked for ${key}: remaining call budget expired before forwarding`,
    });
  }
  const envelope: PeerOperationEnvelope = { input, timeoutMs: budgets.peerBudgetMs };
  const result = await run(
    m,
    route.machine,
    route.alias,
    ['stitchmux', '_peer-operation', key],
    {
      stdin: JSON.stringify(envelope),
      timeoutMs: budgets.hopTimeoutMs,
      signal,
    },
  );
  const answer = readAnswer(result);
  if (answer === null) throw unanswered(route.machine, key, result);
  if (!answer.ok) {
    if (answer.status === 408) {
      throw refusals.errors.TIMEOUT({ message: answer.message });
    }
    throw refusal(answer.code, answer.status, answer.message);
  }
  return answersOf[key].output.parse(answer.result);
}

function readAnswer(result: RemoteResult): PeerOperationAnswer | null {
  if (result.transportFailed) return null;
  const line = result.stdout.trim().split('\n').at(-1) ?? '';
  try {
    const parsed = PeerOperationAnswerSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The far side did not answer the call: the hop failed, or what answered is not a program that
 * takes forwarded operations. Each is its own sentence, because each sends the reader somewhere
 * else — a network, a release, a policy.
 */
function unanswered(machine: string, key: string, result: RemoteResult): AppError {
  if (result.transportFailed) {
    const cause = result.failureDetail ?? 'not reachable right now';
    const certainty =
      result.delivery === 'not-sent'
        ? 'nothing was sent'
        : result.delivery === 'unknown'
          ? 'whether it ran there is unknown; read the session before repeating it'
          : 'the call reached it';
    if (result.permanent)
      return refusal(
        'FORBIDDEN',
        403,
        `${machine} refuses ${key}: ${cause}; ${certainty}`,
      );
    return refusal(
      'UNAVAILABLE',
      503,
      `${machine} did not answer ${key}: ${cause}; ${certainty}`,
    );
  }
  // A release older than forwarding answers an unknown verb with its help text and exit 1.
  return refusal(
    'UNKNOWN_OPERATION',
    501,
    `${machine} does not take a forwarded ${key}: its stitchmux answered with exit ${result.code} and no operation answer; update it`,
  );
}

/**
 * The target machine's side: one call read from stdin, asked of this machine's daemon, answered
 * as one line. A refusal is an answer, not a failure of this program, so it exits 0 either way.
 */
export async function answerPeerOperation(
  key: string,
  raw: string,
  call: (key: ForwardedOperation, input: unknown, timeoutMs?: number) => Promise<unknown>,
): Promise<PeerOperationAnswer> {
  if (!isForwardedOperation(key))
    return {
      ok: false,
      code: 'UNKNOWN_OPERATION',
      status: 501,
      message: `${key} is not an operation this machine takes from another`,
    };
  let input: unknown;
  let timeoutMs: number | undefined;
  try {
    const envelope = PeerOperationEnvelopeSchema.parse(JSON.parse(raw));
    timeoutMs = envelope.timeoutMs;
    input = controlContract.endpoints[key].input.parse(envelope.input);
  } catch (error) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      status: 400,
      message: `${key}: ${error instanceof Error ? error.message.slice(0, 1024) : String(error)}`,
    };
  }
  try {
    return { ok: true, result: await call(key, input, timeoutMs) };
  } catch (error) {
    if (error instanceof ApiError || error instanceof AppError) {
      // Server-side 408 means the peer daemon rejected the call on deadline before starting it.
      if (error.status === 408) {
        return {
          ok: false,
          code: 'TIMEOUT',
          status: 504,
          message: error.message.slice(0, 4096),
        };
      }
      // Client-side REQUEST_TIMEOUT (status 0) means the local socket call timed out after send:
      // whether the peer daemon already ran it is unknown, so never report a definite TIMEOUT.
      if (error.code === 'REQUEST_TIMEOUT' && error.status === 0) {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          status: 503,
          message: `${key} timed out waiting for the local daemon; whether it ran there is unknown; read the session before repeating it`,
        };
      }
      return {
        ok: false,
        code: error.code,
        // Status 0: the call never reached this machine's daemon — it is not running.
        status: error.status >= 400 && error.status <= 599 ? error.status : 503,
        message: error.message.slice(0, 4096),
      };
    }
    throw error;
  }
}
