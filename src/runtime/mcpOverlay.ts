import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { JsonRpcValue } from 'stitchkit/agent-executor';
import type { AcpMcpServer } from 'stitchkit/agent-executor/acp';
import { z } from 'zod';
import { stableJson } from '../agent/launch/launchInputs.ts';
import { refusals } from '../control/schema/refusals.ts';
import type { MachineConfig, Session } from '../types.ts';
import { atomicWrite } from '../util/atomic.ts';
import { isJsonObject } from '../util/record.ts';
import {
  isRemoteMcpServer,
  type SessionMcpServer,
  type SessionMcpServers,
  type SessionMcpServersInput,
  SessionMcpServersSchema,
} from './mcpOverlaySchema.ts';
import { managedRuntimeRoot } from './status.ts';
import {
  privateRuntimeDirectory,
  readPrivateJournal,
  readPrivateJson,
  readPrivateJsonGeneration,
  removePrivateJsonIf,
} from './store.ts';

/**
 * Private per-session MCP overlay store (`<managedRuntimeRoot>/mcp-overlay.json`, mode `0o600`).
 *
 * Tokens, headers, URLs and env values live exclusively in this private per-session file and in
 * the child runtime's own process environment/protocol handshake — never in `sessions.jsonl`,
 * `create-requests.json`, `LaunchStamp`, `ControlCreateReceipt`, `monitoring-status.json`, argv
 * or logs.
 */

const MCP_OVERLAY_MAX_BYTES = 256 * 1024;
const BEARER_HEADER_RE = /^Bearer\s+(\S.*)$/i;

const McpOverlayFileSchema = z
  .object({
    version: z.literal(1),
    registrationGeneration: z.uuid().optional(),
    servers: SessionMcpServersSchema,
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type McpOverlayTarget = Pick<Session, 'name' | 'uuid'> &
  Partial<Pick<Session, 'registrationGeneration'>>;

export function mcpOverlayPath(
  m: Pick<MachineConfig, 'stateDir'>,
  session: Pick<Session, 'name' | 'uuid'>,
): string {
  return join(managedRuntimeRoot(m, session), 'mcp-overlay.json');
}

/** Deterministic SHA-256 digest of a normalized MCP overlay for idempotency checks without storing secrets. */
export function mcpOverlayFingerprint(servers: SessionMcpServersInput): string {
  const normalized = SessionMcpServersSchema.parse(servers);
  return createHash('sha256').update(stableJson(normalized)).digest('hex');
}

/** Atomically write `mcp-overlay.json` (`0o600`) inside the session's private runtime directory. */
export async function writeMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: McpOverlayTarget,
  servers: SessionMcpServersInput,
): Promise<SessionMcpServers> {
  const parsed = SessionMcpServersSchema.parse(servers);
  const root = managedRuntimeRoot(m, session);
  privateRuntimeDirectory(root);
  const payload = McpOverlayFileSchema.parse({
    version: 1,
    ...(session.registrationGeneration === undefined
      ? {}
      : { registrationGeneration: session.registrationGeneration }),
    servers: parsed,
    updatedAt: new Date().toISOString(),
  });
  await atomicWrite(mcpOverlayPath(m, session), JSON.stringify(payload), 0o600);
  return parsed;
}

/**
 * Strictly read `mcp-overlay.json` with `lstat`/uid/`0o077`/size enforcement.
 * Returns `null` when absent; throws `CORRUPT_STATE` on symlink/permission/parse failure and
 * `IDENTITY_MISMATCH` if the recorded `registrationGeneration` disagrees.
 */
export function readMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: McpOverlayTarget,
): SessionMcpServers | null {
  const file = mcpOverlayPath(m, session);
  const row = readPrivateJournal(file, McpOverlayFileSchema, MCP_OVERLAY_MAX_BYTES);
  if (row === null) return null;
  if (
    session.registrationGeneration !== undefined &&
    row.registrationGeneration !== undefined &&
    row.registrationGeneration !== session.registrationGeneration
  ) {
    throw refusals.errors.IDENTITY_MISMATCH({
      message: 'Session MCP overlay belongs to another registration',
    });
  }
  return row.servers;
}

/** Non-throwing read for auxiliary inspection paths (e.g. declared stdio MCP process allowlisting). */
export function readMcpOverlaySafe(
  m: Pick<MachineConfig, 'stateDir'>,
  session: McpOverlayTarget,
): SessionMcpServers {
  const row = readPrivateJson(
    mcpOverlayPath(m, session),
    McpOverlayFileSchema,
    MCP_OVERLAY_MAX_BYTES,
  );
  if (row === null) return [];
  if (
    session.registrationGeneration !== undefined &&
    row.registrationGeneration !== undefined &&
    row.registrationGeneration !== session.registrationGeneration
  ) {
    return [];
  }
  return row.servers;
}

/** Remove a provisional or abandoned `mcp-overlay.json` best-effort. */
export function removeMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: Pick<Session, 'name' | 'uuid'>,
): void {
  rmSync(mcpOverlayPath(m, session), { force: true });
}

export function hasStaleMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: McpOverlayTarget,
): boolean {
  if (session.registrationGeneration === undefined) return false;
  const state = readPrivateJsonGeneration(
    mcpOverlayPath(m, session),
    McpOverlayFileSchema,
    MCP_OVERLAY_MAX_BYTES,
    (row) => row.registrationGeneration,
  );
  return (
    state.status === 'value' &&
    state.generation !== null &&
    state.generation !== session.registrationGeneration
  );
}

/** Remove `mcp-overlay.json` only when it parses as valid state belonging to another registration. */
export function clearStaleMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  session: McpOverlayTarget,
): boolean {
  const currentGeneration = session.registrationGeneration;
  if (currentGeneration === undefined || !hasStaleMcpOverlay(m, session)) return false;
  return removePrivateJsonIf(
    mcpOverlayPath(m, session),
    McpOverlayFileSchema,
    MCP_OVERLAY_MAX_BYTES,
    (row) =>
      row.registrationGeneration !== undefined &&
      row.registrationGeneration !== currentGeneration,
  ).removed;
}

/**
 * Move a provisional bootstrap `mcp-overlay.json` onto a promoted session identity when the
 * provider assigns a new `uuid` during admission (Codex app-server).
 */
export async function migrateMcpOverlay(
  m: Pick<MachineConfig, 'stateDir'>,
  from: McpOverlayTarget,
  to: McpOverlayTarget,
): Promise<boolean> {
  if (from.name === to.name && from.uuid === to.uuid) return false;
  const sourcePath = mcpOverlayPath(m, from);
  if (!existsSync(sourcePath)) return false;
  const servers = readMcpOverlay(m, from);
  if (servers === null) return false;
  await writeMcpOverlay(m, to, servers);
  removeMcpOverlay(m, from);
  return true;
}

/** Normalize host defaults + session overlay by `name`; overlay entries win on conflict. */
export function mergeMcpServers(
  hostDefaults: readonly (SessionMcpServer | AcpMcpServer)[] | undefined,
  overlay: readonly SessionMcpServer[] | undefined,
): SessionMcpServer[] {
  const ordered: SessionMcpServer[] = [];
  const indexByName = new Map<string, number>();

  const upsert = (raw: SessionMcpServer | AcpMcpServer) => {
    const normalized: SessionMcpServer =
      'url' in raw
        ? {
            type: raw.type,
            name: raw.name,
            url: raw.url,
            headers: raw.headers.map((h) => ({ name: h.name, value: h.value })),
          }
        : {
            name: raw.name,
            command: raw.command,
            args: [...raw.args],
            env: raw.env.map((e) => ({ name: e.name, value: e.value })),
          };
    const existing = indexByName.get(normalized.name);
    if (existing !== undefined) {
      ordered[existing] = normalized;
    } else {
      indexByName.set(normalized.name, ordered.length);
      ordered.push(normalized);
    }
  };

  for (const server of hostDefaults ?? []) upsert(server);
  for (const server of overlay ?? []) upsert(server);
  return ordered;
}

/** Convert normalized per-session MCP servers to strict ACP v1 `AcpMcpServer[]`. */
export function toAcpMcpServers(servers: readonly SessionMcpServer[]): AcpMcpServer[] {
  return servers.map((server) =>
    isRemoteMcpServer(server)
      ? {
          type: server.type,
          name: server.name,
          url: server.url,
          headers: server.headers.map((h) => ({ name: h.name, value: h.value })),
        }
      : {
          name: server.name,
          command: server.command,
          args: [...server.args],
          env: server.env.map((e) => ({ name: e.name, value: e.value })),
        },
  );
}

/** Convert per-session MCP servers to Claude Agent SDK `Options['mcpServers']`. */
export function toClaudeSdkMcpServers(
  servers: readonly SessionMcpServer[],
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const server of servers) {
    if (isRemoteMcpServer(server)) {
      const headers =
        server.headers.length === 0
          ? undefined
          : Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
      out[server.name] =
        server.type === 'sse'
          ? {
              type: 'sse',
              url: server.url,
              ...(headers === undefined ? {} : { headers }),
            }
          : {
              type: 'http',
              url: server.url,
              ...(headers === undefined ? {} : { headers }),
            };
    } else {
      const env =
        server.env.length === 0
          ? undefined
          : Object.fromEntries(server.env.map((e) => [e.name, e.value]));
      out[server.name] = {
        type: 'stdio',
        command: server.command,
        ...(server.args.length === 0 ? {} : { args: [...server.args] }),
        ...(env === undefined ? {} : { env }),
      };
    }
  }
  return out;
}

/**
 * Convert per-session MCP servers to Codex App Server `config.mcp_servers` + child-process env.
 *
 * HTTP/SSE bearer tokens and custom header values use `bearer_token_env_var` / `env_http_headers`,
 * and non-colliding stdio env entries use `env_vars` injected into the child `codex app-server`
 * process environment so raw credentials stay out of `config.mcp_servers` JSON, argv, and rollout
 * files. Inline `env` is used only when two stdio servers in the same session declare the same env
 * key with different values.
 */
export function buildCodexMcpOverlay(servers: readonly SessionMcpServer[]): {
  env: Record<string, string>;
  mcpServers: Record<string, JsonRpcValue>;
} {
  const env: Record<string, string> = {};
  const mcpServers: Record<string, JsonRpcValue> = {};

  // Detect any stdio env key assigned conflicting values across multiple servers in one session.
  const stdioKeyValues = new Map<string, string>();
  const collidingStdioKeys = new Set<string>();
  for (const server of servers) {
    if (isRemoteMcpServer(server)) continue;
    for (const entry of server.env) {
      const prev = stdioKeyValues.get(entry.name);
      if (prev === undefined) stdioKeyValues.set(entry.name, entry.value);
      else if (prev !== entry.value) collidingStdioKeys.add(entry.name);
    }
  }

  for (let i = 0; i < servers.length; i++) {
    const server = servers[i];
    if (server === undefined) continue;
    if (!isRemoteMcpServer(server)) {
      const inheritedEnvVars: string[] = [];
      const inlineEnv: Record<string, string> = {};
      for (const entry of server.env) {
        if (!collidingStdioKeys.has(entry.name) && !(entry.name in env)) {
          env[entry.name] = entry.value;
          inheritedEnvVars.push(entry.name);
        } else if (
          !collidingStdioKeys.has(entry.name) &&
          env[entry.name] === entry.value
        ) {
          inheritedEnvVars.push(entry.name);
        } else {
          inlineEnv[entry.name] = entry.value;
        }
      }
      mcpServers[server.name] = {
        command: server.command,
        ...(server.args.length === 0 ? {} : { args: [...server.args] }),
        ...(inheritedEnvVars.length === 0 ? {} : { env_vars: inheritedEnvVars }),
        ...(Object.keys(inlineEnv).length === 0 ? {} : { env: inlineEnv }),
        enabled: true,
      };
      continue;
    }

    let bearerTokenEnvVar: string | undefined;
    const envHttpHeaders: Record<string, string> = {};
    for (let j = 0; j < server.headers.length; j++) {
      const header = server.headers[j];
      if (header === undefined) continue;
      if (
        header.name.toLowerCase() === 'authorization' &&
        bearerTokenEnvVar === undefined
      ) {
        const bearerMatch = BEARER_HEADER_RE.exec(header.value.trim());
        if (bearerMatch?.[1] !== undefined) {
          const varName = `STITCHMUX_MCP_BEARER_${i}`;
          env[varName] = bearerMatch[1];
          bearerTokenEnvVar = varName;
          continue;
        }
      }
      const varName = `STITCHMUX_MCP_HEADER_${i}_${j}`;
      env[varName] = header.value;
      envHttpHeaders[header.name] = varName;
    }

    mcpServers[server.name] = {
      url: server.url,
      enabled: true,
      ...(bearerTokenEnvVar === undefined
        ? {}
        : { bearer_token_env_var: bearerTokenEnvVar }),
      ...(Object.keys(envHttpHeaders).length === 0
        ? {}
        : { env_http_headers: envHttpHeaders }),
    };
  }

  return { env, mcpServers };
}

type OpenCodeMcpEntry =
  | {
      type: 'local';
      command: string[];
      environment?: Record<string, string>;
      enabled: boolean;
    }
  | {
      type: 'remote';
      url: string;
      headers?: Record<string, string>;
      oauth: false;
      enabled: boolean;
    };

/** Convert per-session MCP servers to OpenCode `mcp` configuration map (`OPENCODE_CONFIG_CONTENT`). */
function toOpenCodeMcpConfig(
  servers: readonly SessionMcpServer[],
): Record<string, OpenCodeMcpEntry> {
  const out: Record<string, OpenCodeMcpEntry> = {};
  for (const server of servers) {
    if (isRemoteMcpServer(server)) {
      const headers =
        server.headers.length === 0
          ? undefined
          : Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
      out[server.name] = {
        type: 'remote',
        url: server.url,
        ...(headers === undefined ? {} : { headers }),
        oauth: false,
        enabled: true,
      };
    } else {
      const environment =
        server.env.length === 0
          ? undefined
          : Object.fromEntries(server.env.map((e) => [e.name, e.value]));
      out[server.name] = {
        type: 'local',
        command: [server.command, ...server.args],
        ...(environment === undefined ? {} : { environment }),
        enabled: true,
      };
    }
  }
  return out;
}

/** Merge per-session MCP servers into `OPENCODE_CONFIG_CONTENT` inside an OpenCode child env. */
export function applyOpenCodeMcpOverlayEnv(
  env: Record<string, string>,
  servers: readonly SessionMcpServer[],
): void {
  if (servers.length === 0) return;
  let base: Record<string, unknown> = {};
  if (
    env.OPENCODE_CONFIG_CONTENT !== undefined &&
    env.OPENCODE_CONFIG_CONTENT.trim() !== ''
  ) {
    const parsed: unknown = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    if (!isJsonObject(parsed)) {
      throw new Error('OPENCODE_CONFIG_CONTENT must be a JSON object');
    }
    base = { ...parsed };
  }
  const existingMcp = isJsonObject(base.mcp) ? base.mcp : {};
  base.mcp = { ...existingMcp, ...toOpenCodeMcpConfig(servers) };
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(base);
}

/** Extract command + args only (never env/headers secrets) from declared stdio MCP definitions. */
export function extractDeclaredStdioMcpSpecs(
  servers: readonly (SessionMcpServer | AcpMcpServer)[] | undefined,
): Array<{
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}> {
  const specs: Array<{
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
  }> = [];
  for (const server of servers ?? []) {
    if ('command' in server && server.command.trim() !== '') {
      specs.push({
        name: server.name,
        command: server.command.trim(),
        args: [...server.args],
      });
    }
  }
  return specs;
}
