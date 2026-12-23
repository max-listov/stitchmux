import {
  ApiError,
  type ClientConfig,
  type ClientFetch,
  createClient,
  readContractIdentity,
} from 'stitchkit/http';
import { z } from 'zod';
import { RC_PREFIX_RE } from '../../chat/identitySchema.ts';
import { controlHostContract } from '../grants/hostContract.ts';
import { APP_GRANT_HEADER } from '../grants/schema.ts';
import { controlContract } from '../schema/contract.ts';
import { controlEventsContract } from '../schema/eventsContract.ts';

const DEFAULT_BASE_URL = 'http://stitchmux.local';
const DEFAULT_TIMEOUT_MS = 30_000;
const CONTRACTS = [controlContract, controlEventsContract, controlHostContract] as const;

/** Portable Fetch `HeadersInit` type that compiles without requiring the DOM `lib`. */
export type InjectedControlClientHeaderInit = NonNullable<RequestInit['headers']>;

/** Static or per-request header source accepted by injected control clients. */
export type InjectedControlClientHeaders =
  | InjectedControlClientHeaderInit
  | (() => InjectedControlClientHeaderInit | Promise<InjectedControlClientHeaderInit>);

/** Configuration for `createInjectedControlClient` and `createUnaryControlClient`. */
export interface InjectedControlClientOptions {
  readonly timeoutMs?: number;
  readonly baseUrl?: string;
  readonly grantToken?: string;
  readonly headers?: InjectedControlClientHeaders;
}

/** The node a declared-service caller is authenticated as: its machine's rc prefix. */
export const ControlTransportCallerSchema = z.string().max(128).regex(RC_PREFIX_RE);

function normalizeOptions(
  optionsOrTimeoutMs?: number | InjectedControlClientOptions,
): InjectedControlClientOptions {
  if (typeof optionsOrTimeoutMs === 'number') return { timeoutMs: optionsOrTimeoutMs };
  return optionsOrTimeoutMs ?? {};
}

function wrapInjectedFetch(
  fetch: ClientFetch,
  options: InjectedControlClientOptions,
): ClientFetch {
  if (options.headers === undefined && options.grantToken === undefined) return fetch;
  return async (input, init) => {
    const baseHeaders =
      init?.headers !== undefined
        ? init.headers
        : typeof Request !== 'undefined' && input instanceof Request
          ? input.headers
          : undefined;
    const merged = new Headers(baseHeaders);
    if (options.headers !== undefined) {
      const provided =
        typeof options.headers === 'function' ? await options.headers() : options.headers;
      for (const [key, value] of new Headers(provided)) {
        merged.set(key, value);
      }
    }
    if (options.grantToken !== undefined) {
      merged.set(APP_GRANT_HEADER, options.grantToken);
    }
    return fetch(input, {
      ...init,
      headers: Object.fromEntries(merged.entries()),
    });
  };
}

function buildClientConfig(
  fetch: ClientFetch,
  optionsOrTimeoutMs?: number | InjectedControlClientOptions,
): ClientConfig {
  const options = normalizeOptions(optionsOrTimeoutMs);
  return {
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
    fetch: wrapInjectedFetch(fetch, options),
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    retry: { limit: 0 },
  };
}

function abortedApiError(reason: unknown): ApiError {
  return new ApiError('REQUEST_ABORTED', {
    status: 0,
    message: 'Request was aborted',
    ...(reason !== undefined ? { cause: reason } : {}),
  });
}

function combineAbortSignals(
  first: AbortSignal | undefined,
  second: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (first === undefined) return { signal: second, cleanup: () => {} };
  const controller = new AbortController();
  const abortFrom = (source: AbortSignal) => () => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  if (first.aborted) {
    controller.abort(first.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (second.aborted) {
    controller.abort(second.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onFirst = abortFrom(first);
  const onSecond = abortFrom(second);
  first.addEventListener('abort', onFirst, { once: true });
  second.addEventListener('abort', onSecond, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener('abort', onFirst);
      second.removeEventListener('abort', onSecond);
    },
  };
}

function readInjectedIdentity(config: ClientConfig, signal?: AbortSignal) {
  if (signal === undefined) return readContractIdentity(CONTRACTS, config);
  if (signal.aborted) return Promise.reject(abortedApiError(signal.reason));
  const baseFetch = config.fetch;
  return readContractIdentity(CONTRACTS, {
    ...config,
    fetch: async (input, init) => {
      if (signal.aborted) throw abortedApiError(signal.reason);
      const combined = combineAbortSignals(init?.signal ?? undefined, signal);
      try {
        const deliver = baseFetch ?? globalThis.fetch;
        return await deliver(input, { ...init, signal: combined.signal });
      } catch (error) {
        if (signal.aborted) throw abortedApiError(signal.reason);
        throw error;
      } finally {
        combined.cleanup();
      }
    },
  });
}

/** Compose only the unary control contract with an injected delivery function. */
export function createUnaryControlClient(
  fetch: ClientFetch,
  optionsOrTimeoutMs?: number | InjectedControlClientOptions,
) {
  return createClient(controlContract, buildClientConfig(fetch, optionsOrTimeoutMs));
}

/** Unary-only typed client for consumers that call `controlContract` without event streams. */
export type ControlUnaryClient = ReturnType<typeof createUnaryControlClient>;

/**
 * Compose the canonical control, event-stream, and host contracts with an injected delivery
 * function (a browser `fetch`, a relay proxy, a declared-service caller, or a test double).
 */
export function createInjectedControlClient(
  fetch: ClientFetch,
  optionsOrTimeoutMs?: number | InjectedControlClientOptions,
) {
  const config = buildClientConfig(fetch, optionsOrTimeoutMs);
  return {
    ...createClient(controlContract, config),
    ...createClient(controlEventsContract, config),
    ...createClient(controlHostContract, config),
    identity: (signal?: AbortSignal) => readInjectedIdentity(config, signal),
  };
}
