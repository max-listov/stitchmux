import { connect } from 'node:net';
import { processEnv } from '../env.ts';
import { readEnvOverlayRecord } from '../runtime/envOverlay.ts';
import type { MachineConfig, Session } from '../types.ts';

/** Cloud endpoint `agy acp` queries during cold startup to populate its model catalog. */
export const ANTIGRAVITY_MODEL_CATALOG_HOST = 'daily-cloudcode-pa.googleapis.com';
export const ANTIGRAVITY_MODEL_CATALOG_PORT = 443;
const DEFAULT_HANDOVER_READINESS_TIMEOUT_MS = 2_000;

export interface ProbeEndpoint {
  readonly host: string;
  readonly port: number;
}

export type ProviderHandoverReadinessProbe = (
  m: MachineConfig,
  s: Session,
) => Promise<boolean>;

function isBypassedByNoProxy(
  targetHost: string,
  noProxyRaw: string | undefined,
): boolean {
  if (!noProxyRaw) return false;
  const host = targetHost.toLowerCase();
  for (const entry of noProxyRaw.split(',')) {
    const token = entry.trim().toLowerCase().replace(/:\d+$/, '');
    if (token.length === 0) continue;
    if (token === '*') return true;
    const normalized = token.startsWith('.') ? token.slice(1) : token;
    if (host === normalized || host.endsWith(`.${normalized}`)) return true;
  }
  return false;
}

function defaultPortForProtocol(protocol: string): number {
  switch (protocol) {
    case 'https:':
      return 443;
    case 'socks5:':
    case 'socks5h:':
    case 'socks4:':
    case 'socks:':
      return 1080;
    default:
      return 8080;
  }
}

/**
 * What must be reachable for a program to reach `direct`: the configured HTTPS/ALL proxy (unless
 * bypassed by `NO_PROXY`), or the endpoint itself.
 */
export function resolveProbeEndpoint(
  direct: ProbeEndpoint,
  env: Readonly<Record<string, string | undefined>> = processEnv,
): ProbeEndpoint {
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (isBypassedByNoProxy(direct.host, noProxy)) return direct;
  const proxyRaw = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
  if (!proxyRaw || proxyRaw.trim().length === 0) return direct;
  try {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(proxyRaw.trim())
      ? proxyRaw.trim()
      : `http://${proxyRaw.trim()}`;
    const url = new URL(normalized);
    if (!url.hostname) return direct;
    const parsedPort = url.port
      ? Number.parseInt(url.port, 10)
      : defaultPortForProtocol(url.protocol);
    if (!Number.isFinite(parsedPort) || parsedPort <= 0 || parsedPort > 65_535)
      return direct;
    return { host: url.hostname, port: parsedPort };
  } catch {
    return direct;
  }
}

/** What a cold Antigravity ACP restart must reach to load its model catalog. */
export const resolveAntigravityProbeEndpoint = (
  env: Readonly<Record<string, string | undefined>> = processEnv,
): ProbeEndpoint =>
  resolveProbeEndpoint(
    { host: ANTIGRAVITY_MODEL_CATALOG_HOST, port: ANTIGRAVITY_MODEL_CATALOG_PORT },
    env,
  );

/** Bounded TCP connectivity probe (DNS + connect, no TLS/HTTP payload) to verify upstream reachability. */
export function probeTcpEndpoint(
  endpoint: ProbeEndpoint,
  timeoutMs = DEFAULT_HANDOVER_READINESS_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = connect({ host: endpoint.host, port: endpoint.port });
    const timer = setTimeout(() => finish(false), Math.max(100, timeoutMs));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/**
 * Verify that a native runtime whose cold startup requires upstream network metadata can reach its
 * endpoint before opportunistic bundle handover stops the already-running healthy process.
 */
export async function probeProviderHandoverReadiness(
  m: MachineConfig,
  s: Session,
  options: {
    readonly timeoutMs?: number;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly probe?: (endpoint: ProbeEndpoint, timeoutMs: number) => Promise<boolean>;
  } = {},
): Promise<boolean> {
  if (s.agent !== 'antigravity') return true;
  const overlay = s.delegation === undefined ? readEnvOverlayRecord(m, s) : null;
  const env: Record<string, string | undefined> = {
    ...(options.env ?? processEnv),
    ...(overlay ?? {}),
  };
  const endpoint = resolveAntigravityProbeEndpoint(env);
  const runProbe = options.probe ?? probeTcpEndpoint;
  return runProbe(
    endpoint,
    options.timeoutMs ?? DEFAULT_HANDOVER_READINESS_TIMEOUT_MS,
  ).catch(() => false);
}
