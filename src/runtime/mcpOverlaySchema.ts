import { z } from 'zod';

/**
 * Browser-safe schemas for per-session MCP server overlays.
 *
 * Kept strictly pure-Zod with zero Node/Bun imports because `ControlCreateSchema` and
 * `WakeRequestSchema` are re-exported from `@stitchmux/client` (`src/client.ts`).
 */

export const MCP_OVERLAY_LIMITS = {
  servers: 32,
  name: 128,
  command: 4_096,
  url: 4_096,
  args: 64,
  arg: 4_096,
  entries: 64,
  entryName: 256,
  entryValue: 8_192,
} as const;

export const McpNameValueSchema = z
  .object({
    name: z.string().min(1).max(MCP_OVERLAY_LIMITS.entryName),
    value: z.string().max(MCP_OVERLAY_LIMITS.entryValue),
  })
  .strict();
export type McpNameValue = z.infer<typeof McpNameValueSchema>;

export const SessionMcpStdioServerSchema = z
  .object({
    type: z.literal('stdio').optional(),
    name: z.string().min(1).max(MCP_OVERLAY_LIMITS.name),
    command: z.string().min(1).max(MCP_OVERLAY_LIMITS.command),
    args: z
      .array(z.string().max(MCP_OVERLAY_LIMITS.arg))
      .max(MCP_OVERLAY_LIMITS.args)
      .default([]),
    env: z.array(McpNameValueSchema).max(MCP_OVERLAY_LIMITS.entries).default([]),
  })
  .strict();
export type SessionMcpStdioServer = z.output<typeof SessionMcpStdioServerSchema>;

export const SessionMcpRemoteServerSchema = z
  .object({
    type: z.enum(['http', 'sse']),
    name: z.string().min(1).max(MCP_OVERLAY_LIMITS.name),
    url: z.url({ protocol: /^https?$/ }).max(MCP_OVERLAY_LIMITS.url),
    headers: z.array(McpNameValueSchema).max(MCP_OVERLAY_LIMITS.entries).default([]),
  })
  .strict();
export type SessionMcpRemoteServer = z.output<typeof SessionMcpRemoteServerSchema>;

export const SessionMcpServerSchema = z.union([
  SessionMcpStdioServerSchema,
  SessionMcpRemoteServerSchema,
]);
export type SessionMcpServer = z.output<typeof SessionMcpServerSchema>;
export type SessionMcpServerInput = z.input<typeof SessionMcpServerSchema>;

export const SessionMcpServersSchema = z
  .array(SessionMcpServerSchema)
  .max(MCP_OVERLAY_LIMITS.servers)
  .superRefine((servers, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < servers.length; i++) {
      const server = servers[i];
      if (server === undefined) continue;
      if (seen.has(server.name)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'name'],
          message: `Duplicate MCP server name: ${server.name}`,
        });
      }
      seen.add(server.name);
    }
  });
export type SessionMcpServers = z.output<typeof SessionMcpServersSchema>;
export type SessionMcpServersInput = z.input<typeof SessionMcpServersSchema>;

/** Narrow a per-session MCP descriptor to its remote (`http` | `sse`) variant. */
export function isRemoteMcpServer(
  server: SessionMcpServer | SessionMcpServerInput,
): server is SessionMcpRemoteServer {
  return server.type === 'http' || server.type === 'sse';
}
