import { managedPeer } from '../chat/identity.ts';
import {
  type AttributedActor,
  AttributedActorSchema,
  type GrantMessageOrigin,
  OriginTokenSchema,
} from '../chat/originSchema.ts';
import { loadMachineConfig } from '../config/machine.ts';
import {
  approveGrantPairingRequest,
  denyGrantPairingRequest,
  listGrantPairingRequests,
} from '../control/grants/requestsStore.ts';
import {
  isGrantActive,
  issueAppGrant,
  listAppGrants,
  revokeAppGrant,
  workspaceRequiredOperations,
} from '../control/grants/store.ts';
import { createControlClient } from '../control/transport/client.ts';
import { SessionEnvNameSchema } from '../runtime/envOverlaySchema.ts';
import {
  bindSessionApp,
  findSession,
  loadSessions,
  unbindSessionApp,
} from '../session/registry.ts';
import { printLine } from '../util/stdout.ts';
import { tableLines } from '../util/table.ts';
import { controlIdentity } from './controlExternal.ts';

function takeFlags(args: string[]) {
  const positionals: string[] = [];
  const workspaces: string[] = [];
  const profiles: string[] = [];
  const messageChannels: string[] = [];
  const messageActors: AttributedActor[] = [];
  const sessionEnvironment: string[] = [];
  let namespace: string | undefined;
  let scope: 'owned-only' | 'explicit-bindings' | 'all' | undefined;
  let ops: string[] | undefined;
  let label: string | undefined;
  let ttlSeconds: number | undefined;
  let anyWorkspace = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--any-workspace') {
      anyWorkspace = true;
    } else if (arg === '--namespace' && i + 1 < args.length) {
      namespace = args[++i];
    } else if (arg === '--scope' && i + 1 < args.length) {
      const value = args[++i];
      if (value !== 'owned-only' && value !== 'explicit-bindings' && value !== 'all')
        throw new Error(`Invalid --scope value: ${value}`);
      scope = value;
    } else if (arg === '--ops' && i + 1 < args.length) {
      ops = (args[++i] as string)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--workspace' && i + 1 < args.length) {
      workspaces.push(args[++i] as string);
    } else if (arg === '--profile' && i + 1 < args.length) {
      profiles.push(args[++i] as string);
    } else if (arg === '--message-channel') {
      if (i + 1 >= args.length) throw new Error('Missing value for --message-channel');
      const value = (args[++i] as string).trim();
      if (!value) throw new Error('Missing value for --message-channel');
      const parsed = OriginTokenSchema.safeParse(value);
      if (!parsed.success) throw new Error(`Invalid --message-channel value: ${value}`);
      messageChannels.push(parsed.data);
    } else if (arg === '--message-actor') {
      if (i + 1 >= args.length) throw new Error('Missing value for --message-actor');
      const raw = args[++i];
      const parsed = AttributedActorSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error(`Invalid --message-actor value: ${raw} (expected human|agent|application)`);
      messageActors.push(parsed.data);
    } else if (arg === '--session-env') {
      if (i + 1 >= args.length) throw new Error('Missing value for --session-env');
      const value = (args[++i] as string).trim();
      if (!value) throw new Error('Missing value for --session-env');
      const parsed = SessionEnvNameSchema.safeParse(value);
      if (!parsed.success)
        throw new Error(
          `Invalid --session-env value: ${value} (${parsed.error.issues[0]?.message ?? 'invalid'})`,
        );
      sessionEnvironment.push(parsed.data);
    } else if (arg === '--label' && i + 1 < args.length) {
      label = args[++i];
    } else if (arg === '--ttl' && i + 1 < args.length) {
      const parsed = Number(args[++i]);
      if (!Number.isInteger(parsed) || parsed < 60)
        throw new Error('--ttl must be an integer >= 60 seconds');
      ttlSeconds = parsed;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return {
    positionals,
    workspaces,
    profiles,
    messageChannels,
    messageActors,
    sessionEnvironment,
    namespace,
    scope,
    ops,
    label,
    ttlSeconds,
    anyWorkspace,
    json,
  };
}

/** Try invoking the live daemon over local IPC first so active streams react immediately; fall back to local store if daemon is stopped. */
async function tryDaemon<T>(run: (client: ReturnType<typeof createControlClient>) => Promise<T>) {
  const client = createControlClient(controlIdentity());
  try {
    return { ok: true as const, value: await run(client) };
  } catch (error) {
    // Only fall back when the daemon socket itself cannot be reached.
    const msg = error instanceof Error ? error.message : String(error);
    if (/ENOENT|ECONNREFUSED|Unable to connect|socket/i.test(msg)) return { ok: false as const };
    throw error;
  } finally {
    await client.close();
  }
}

function formatGrantWorkspaces(workspaces: readonly string[] | null): string {
  if (workspaces === null) return 'any (*)';
  if (workspaces.length === 0) return 'none (no create)';
  return workspaces.join(', ');
}

function formatGrantProfiles(profiles: readonly string[]): string {
  return profiles.length === 0 ? 'default' : profiles.join(', ');
}

function formatGrantMessageOrigin(
  origin: Pick<GrantMessageOrigin, 'channels' | 'actors'> | undefined,
): string {
  if (!origin) return 'none';
  return `${origin.channels.join(', ')} (${origin.actors.join(', ')})`;
}

function formatGrantSessionEnvironment(names: readonly string[]): string {
  return names.length === 0 ? 'none' : names.join(', ');
}

export async function cmdControlGrant(args: string[]): Promise<number> {
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    await printLine(
      [
        'Usage: stitchmux control grant <issue|list|revoke|requests|approve|deny> [args]',
        '  issue <appId> [--namespace <ns>] [--scope owned-only|explicit-bindings|all]',
        '        [--ops op1,op2] [--profile <agent:name>]... [--workspace <dir>]...',
        '        [--any-workspace] [--message-channel <ch>]... [--message-actor human|agent|application]...',
        '        [--session-env <NAME>]... [--ttl <sec>] [--label <text>] [--json]',
        '  list [--json]',
        '  revoke <grantId|appId> [--json]',
        '  requests [--json]',
        '  approve <requestId> [--json]',
        '  deny <requestId> [--json]',
        '',
        'Scopes:',
        "  owned-only         sessions in this grant's appNamespace plus sessions bound via session.bind",
        '  explicit-bindings  only sessions explicitly bound to this appId via session.bind',
        '                     (sessions created by this grant set appNamespace, not appBindings, so they are not visible until bound)',
        '  all                all managed sessions on this host (required for --any-workspace)',
        '',
        'Workspaces, profiles & message origin:',
        '  --workspace <dir>        required for session.create, session.fork and external.adopt (omitted = nowhere)',
        '  --profile <spec>         allowed profiles (<agent>:<name>, <agent>:*, *); omitted = default profile only',
        '  --message-channel <ch>   bind local message origin channel(s) for this grant appId without editing machine.json',
        '  --message-actor <actor>  allowed attributed actors (human|agent|application; default: human; requires --message-channel)',
        '  --session-env <NAME>     allow per-session secret environment variable name in session.create and session.wake',
        '',
        'Local same-user apps:',
        '  A trusted local app running as the same OS user may call grant.issue directly on control/api.sock',
        '  (without auth headers) to self-scope into an App Grant, and call grant.revoke for superseded grantIds.',
      ].join('\n'),
    );
    return 0;
  }
  const flags = takeFlags(rest);
  if (
    sub !== 'issue' &&
    (flags.messageChannels.length > 0 ||
      flags.messageActors.length > 0 ||
      flags.sessionEnvironment.length > 0)
  ) {
    throw new Error(
      '--message-channel, --message-actor, and --session-env are only valid with control grant issue',
    );
  }
  const m = loadMachineConfig();
  if (sub === 'issue') {
    const appId = flags.positionals[0];
    if (!appId) throw new Error('Usage: stitchmux control grant issue <appId> [options]');
    if (flags.messageActors.length > 0 && flags.messageChannels.length === 0) {
      throw new Error('--message-actor requires at least one --message-channel');
    }
    const input = {
      appId,
      ...(flags.namespace === undefined ? {} : { appNamespace: flags.namespace }),
      ...(flags.label === undefined ? {} : { label: flags.label }),
      scope: flags.scope ?? 'owned-only',
      ...(flags.ops === undefined ? {} : { operations: flags.ops }),
      ...(flags.profiles.length === 0 ? {} : { profiles: flags.profiles }),
      allowedWorkspaces: flags.anyWorkspace ? null : flags.workspaces,
      ...(flags.messageChannels.length === 0
        ? {}
        : {
            messageOrigin: {
              channels: flags.messageChannels,
              ...(flags.messageActors.length === 0 ? {} : { actors: flags.messageActors }),
            },
          }),
      ...(flags.sessionEnvironment.length === 0
        ? {}
        : { sessionEnvironment: flags.sessionEnvironment }),
      ...(flags.ttlSeconds === undefined ? {} : { ttlSeconds: flags.ttlSeconds }),
    };
    const live = await tryDaemon((client) => client['grant.issue'](input));
    const receipt = live.ok ? live.value : await issueAppGrant(m, input);
    if (flags.json) {
      await printLine(JSON.stringify(receipt, null, 2));
    } else {
      await printLine(
        `Issued grant ${receipt.grant.grantId} for ${receipt.grant.appId} (namespace=${receipt.grant.appNamespace}, scope=${receipt.grant.scope})`,
      );
      if (receipt.grant.messageOrigin) {
        await printLine(
          `  message origin: ${formatGrantMessageOrigin(receipt.grant.messageOrigin)}`,
        );
      }
      if (receipt.grant.sessionEnvironment.length > 0) {
        await printLine(
          `  session env: ${formatGrantSessionEnvironment(receipt.grant.sessionEnvironment)}`,
        );
      }
      await printLine(`Token (shown once): ${receipt.token}`);
    }
    return 0;
  }
  if (sub === 'list') {
    const live = await tryDaemon((client) => client['grant.list']({}));
    const grants = live.ok ? live.value.grants : listAppGrants(m);
    if (flags.json) {
      await printLine(JSON.stringify({ grants }, null, 2));
    } else if (grants.length === 0) {
      await printLine('No app grants issued.');
    } else {
      const lines = tableLines(
        ['GRANT ID', 'APP', 'NAMESPACE', 'SCOPE', 'STATUS', 'OPS', 'ORIGIN', 'SESSION ENV'],
        grants.map((g) => [
          g.grantId,
          g.appId,
          g.appNamespace,
          g.scope,
          g.revokedAt ? 'revoked' : isGrantActive(g) ? 'active' : 'expired',
          String(g.operations.length),
          formatGrantMessageOrigin(g.messageOrigin),
          formatGrantSessionEnvironment(g.sessionEnvironment),
        ]),
      );
      await printLine(lines.join('\n'));
    }
    return 0;
  }
  if (sub === 'revoke') {
    const target = flags.positionals[0];
    if (!target) throw new Error('Usage: stitchmux control grant revoke <grantId|appId> [--json]');
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target);
    const input = isUuid ? { grantId: target } : { appId: target };
    const live = await tryDaemon((client) => client['grant.revoke'](input));
    const receipt = live.ok
      ? live.value
      : { revokedGrantIds: await revokeAppGrant(m, input), abortedStreams: 0 };
    if (flags.json) {
      await printLine(JSON.stringify(receipt, null, 2));
    } else {
      await printLine(
        `Revoked ${receipt.revokedGrantIds.length} grant(s) (${receipt.abortedStreams} active stream(s) aborted).`,
      );
    }
    return 0;
  }
  if (sub === 'requests') {
    const live = await tryDaemon((client) => client['grant.request.list']({}));
    const requests = live.ok ? live.value.requests : listGrantPairingRequests(m);
    if (flags.json) {
      await printLine(JSON.stringify({ requests }, null, 2));
    } else if (requests.length === 0) {
      await printLine('No grant pairing requests.');
    } else {
      const lines = tableLines(
        [
          'REQUEST ID',
          'APP',
          'SCOPE',
          'WORKSPACES',
          'PROFILES',
          'ORIGIN',
          'SESSION ENV',
          'OPS',
          'STATUS',
          'EXPIRES',
        ],
        requests.map((r) => [
          r.requestId,
          r.appId,
          r.scope,
          formatGrantWorkspaces(r.allowedWorkspaces),
          formatGrantProfiles(r.profiles),
          formatGrantMessageOrigin(r.messageOrigin),
          formatGrantSessionEnvironment(r.sessionEnvironment),
          String(r.operations.length),
          r.status,
          r.expiresAt,
        ]),
      );
      await printLine(lines.join('\n'));
    }
    return 0;
  }
  if (sub === 'approve') {
    const requestId = flags.positionals[0];
    if (!requestId) throw new Error('Usage: stitchmux control grant approve <requestId> [--json]');
    const live = await tryDaemon((client) => client['grant.request.approve']({ requestId }));
    const receipt = live.ok ? live.value : await approveGrantPairingRequest(m, requestId);
    if (flags.json) {
      await printLine(JSON.stringify(receipt, null, 2));
    } else {
      const { grant } = receipt;
      await printLine(`Approved ${requestId} → grant ${grant.grantId} for ${grant.appId}`);
      await printLine(
        `  scope=${grant.scope}  namespace=${grant.appNamespace}  ops=${grant.operations.length}`,
      );
      await printLine(`  workspaces: ${formatGrantWorkspaces(grant.allowedWorkspaces)}`);
      await printLine(`  profiles: ${formatGrantProfiles(grant.profiles)}`);
      await printLine(`  message origin: ${formatGrantMessageOrigin(grant.messageOrigin)}`);
      await printLine(`  session env: ${formatGrantSessionEnvironment(grant.sessionEnvironment)}`);
      const workspaceOps = workspaceRequiredOperations(grant.operations);
      if (
        workspaceOps.length > 0 &&
        grant.allowedWorkspaces !== null &&
        grant.allowedWorkspaces.length === 0
      ) {
        await printLine(
          `  warning: grant allows ${workspaceOps.join(', ')} but allowedWorkspaces is empty — creating/forking/adopting sessions or listing directories will be refused in every workspace`,
        );
      }
      await printLine(`Token (shown once): ${receipt.token}`);
    }
    return 0;
  }
  if (sub === 'deny') {
    const requestId = flags.positionals[0];
    if (!requestId) throw new Error('Usage: stitchmux control grant deny <requestId> [--json]');
    const live = await tryDaemon((client) => client['grant.request.deny']({ requestId }));
    const denied = live.ok ? live.value : await denyGrantPairingRequest(m, requestId);
    if (flags.json) await printLine(JSON.stringify(denied, null, 2));
    else await printLine(`Denied grant request ${denied.requestId} (${denied.appId}).`);
    return 0;
  }
  throw new Error(`Unknown grant subcommand: ${sub}`);
}

export async function cmdControlBind(verb: 'bind' | 'unbind', args: string[]): Promise<number> {
  const flags = takeFlags(args);
  const [sessionName, appId] = flags.positionals;
  if (!sessionName || !appId)
    throw new Error(`Usage: stitchmux control ${verb} <session> <appId> [--json]`);
  const m = loadMachineConfig();
  const session = findSession(loadSessions(m), sessionName);
  if (!session) throw new Error(`Session not found: ${sessionName}`);
  const target = managedPeer(m.rcPrefix, session);
  const live = await tryDaemon((client) =>
    verb === 'bind'
      ? client['session.bind']({ target, appId })
      : client['session.unbind']({ target, appId }),
  );
  const receipt = live.ok
    ? live.value
    : {
        target,
        appId,
        bindings:
          (verb === 'bind'
            ? await bindSessionApp(m, session.name, appId)
            : await unbindSessionApp(m, session.name, appId)) ?? [],
      };
  if (flags.json) await printLine(JSON.stringify(receipt, null, 2));
  else
    await printLine(
      `${verb === 'bind' ? 'Bound' : 'Unbound'} ${session.name} ${verb === 'bind' ? 'to' : 'from'} ${appId} (bindings: ${receipt.bindings.join(', ') || 'none'})`,
    );
  return 0;
}
