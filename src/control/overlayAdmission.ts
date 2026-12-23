import {
  type SessionEnvironment,
  SessionEnvironmentSchema,
} from '../runtime/envOverlaySchema.ts';
import {
  type SessionMcpServers,
  SessionMcpServersSchema,
} from '../runtime/mcpOverlaySchema.ts';
import { hasNativeRuntime } from '../runtime/modes.ts';
import type { ChatPrincipal, MachineConfig, Session } from '../types.ts';
import { assertSessionEnvironmentAllowedForGrant } from './grants/policy.ts';
import { refusals } from './schema/refusals.ts';

export interface SessionOverlayAdmissionInput {
  readonly mcpServers?: unknown;
  readonly environment?: unknown;
}

export interface AdmittedSessionOverlays {
  readonly mcpServers: SessionMcpServers | undefined;
  readonly environment: SessionEnvironment | undefined;
}

/**
 * Single validation and authorization gate for caller-supplied per-session `mcpServers` and
 * `environment` overlays, shared by `session.create` and `session.wake`.
 */
export function parseAndAuthorizeSessionOverlays(
  m: MachineConfig,
  target: Pick<Session, 'agent' | 'runtime'> & { readonly delegation?: unknown },
  principal: ChatPrincipal | undefined,
  input: SessionOverlayAdmissionInput,
): AdmittedSessionOverlays {
  const mcpServers =
    input.mcpServers === undefined
      ? undefined
      : SessionMcpServersSchema.parse(input.mcpServers);
  if (mcpServers !== undefined) {
    if (target.delegation !== undefined)
      throw refusals.errors.FORBIDDEN({
        message: 'Delegated sessions cannot accept caller-supplied MCP servers',
      });
    if (!hasNativeRuntime(target) || target.agent === 'custom')
      throw refusals.errors.UNSUPPORTED({
        message: 'Per-session MCP overlays require a supported native runtime',
      });
  }

  const environment =
    input.environment === undefined
      ? undefined
      : SessionEnvironmentSchema.parse(input.environment);
  if (environment !== undefined) {
    if (target.delegation !== undefined)
      throw refusals.errors.FORBIDDEN({
        message: 'Delegated sessions cannot accept caller-supplied environment',
      });
    if (!hasNativeRuntime(target) || target.agent === 'custom')
      throw refusals.errors.UNSUPPORTED({
        message: 'Per-session environment overlays require a supported native runtime',
      });
    assertSessionEnvironmentAllowedForGrant(m, principal, environment);
  }

  return { mcpServers, environment };
}
