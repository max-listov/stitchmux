import type { z } from 'zod';
import { managedPeer } from '../chat/identity.ts';
import {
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
import { GrantScopeModeSchema } from '../control/grants/schema.ts';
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
import { isOneOf } from '../util/oneOf.ts';
import { printLine } from '../util/stdout.ts';
import { tableLines } from '../util/table.ts';
import { controlIdentity } from './controlExternal.ts';
import { type ParsedFlags, parseFlags, UsageError } from './flags.ts';
import type { FlagSpec, HelpEntry } from './help.ts';

const JSON_FLAG: FlagSpec = { name: 'json', kind: 'boolean' };
const GRANT_COMMANDS = {
  issue: {
    verb: 'control grant issue',
    args: '<appId> [options]',
    desc: 'issue a scoped grant for a local app',
    flags: [
      JSON_FLAG,
      { name: 'any-workspace', kind: 'boolean' },
      { name: 'namespace', kind: 'string' },
      { name: 'scope', kind: 'string' },
      { name: 'ops', kind: 'list' },
      { name: 'workspace', kind: 'list' },
      { name: 'profile', kind: 'list' },
      { name: 'message-channel', kind: 'list' },
      { name: 'message-actor', kind: 'list' },
      { name: 'session-env', kind: 'list' },
      { name: 'label', kind: 'string' },
      { name: 'ttl', kind: 'int', min: 60 },
    ],
  },
  list: {
    verb: 'control grant list',
    args: '[--json]',
    desc: 'the grants of this machine',
    flags: [JSON_FLAG],
  },
  revoke: {
    verb: 'control grant revoke',
    args: '<grantId|appId> [--json]',
    desc: 'revoke one grant, or every grant of an app',
    flags: [JSON_FLAG],
  },
  requests: {
    verb: 'control grant requests',
    args: '[--json]',
    desc: 'the grants apps have asked for',
    flags: [JSON_FLAG],
  },
  approve: {
    verb: 'control grant approve',
    args: '<requestId> [--json]',
    desc: 'issue the grant an app asked for',
    flags: [JSON_FLAG],
  },
  deny: {
    verb: 'control grant deny',
    args: '<requestId> [--json]',
    desc: 'refuse the grant an app asked for',
    flags: [JSON_FLAG],
  },
} satisfies Record<string, HelpEntry>;

/** The values of a repeated flag, each read by the schema of what it names. */
function eachOf<T>(
  flags: ParsedFlags,
  name: string,
  schema: z.ZodType<T>,
  hint?: string,
): T[] {
  return flags.each(name).map((value) => {
    const parsed = schema.safeParse(value.trim());
    if (parsed.success) return parsed.data;
    const why = hint ?? parsed.error.issues[0]?.message ?? 'invalid';
    throw new UsageError(`Invalid --${name} value: ${value} (${why})`);
  });
}

/** Try invoking the live daemon over local IPC first so active streams react immediately; fall back to local store if daemon is stopped. */
async function tryDaemon<T>(
  run: (client: ReturnType<typeof createControlClient>) => Promise<T>,
) {
  const client = createControlClient(controlIdentity());
  try {
    return { ok: true as const, value: await run(client) };
  } catch (error) {
    // Only fall back when the daemon socket itself cannot be reached.
    const msg = error instanceof Error ? error.message : String(error);
    if (/ENOENT|ECONNREFUSED|Unable to connect|socket/i.test(msg))
      return { ok: false as const };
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
  const m = loadMachineConfig();
  if (sub === 'issue') {
    const flags = parseFlags(GRANT_COMMANDS.issue, rest, [1, 1]);
    const scope = flags.str('scope') ?? 'owned-only';
    if (!isOneOf(GrantScopeModeSchema.options, scope))
      throw new UsageError(`Invalid --scope value: ${scope}`);
    const channels = eachOf(flags, 'message-channel', OriginTokenSchema);
    const actors = eachOf(
      flags,
      'message-actor',
      AttributedActorSchema,
      'expected human|agent|application',
    );
    if (actors.length > 0 && channels.length === 0)
      throw new UsageError('--message-actor requires at least one --message-channel');
    const sessionEnvironment = eachOf(flags, 'session-env', SessionEnvNameSchema);
    const operations = flags.list('ops').map((name) => name.trim());
    const profiles = flags.each('profile');
    const [appNamespace, label] = [flags.str('namespace'), flags.str('label')];
    const ttlSeconds = flags.int('ttl');
    const input = {
      appId: flags.required(0),
      scope,
      allowedWorkspaces: flags.bool('any-workspace') ? null : flags.each('workspace'),
      ...(appNamespace === undefined ? {} : { appNamespace }),
      ...(label === undefined ? {} : { label }),
      ...(flags.each('ops').length === 0 ? {} : { operations }),
      ...(profiles.length === 0 ? {} : { profiles }),
      ...(channels.length === 0
        ? {}
        : {
            messageOrigin: { channels, ...(actors.length === 0 ? {} : { actors }) },
          }),
      ...(sessionEnvironment.length === 0 ? {} : { sessionEnvironment }),
      ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    };
    const live = await tryDaemon((client) => client['grant.issue'](input));
    const receipt = live.ok ? live.value : await issueAppGrant(m, input);
    if (flags.bool('json')) {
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
    const flags = parseFlags(GRANT_COMMANDS.list, rest, [0, 0]);
    const live = await tryDaemon((client) => client['grant.list']({}));
    const grants = live.ok ? live.value.grants : listAppGrants(m);
    if (flags.bool('json')) {
      await printLine(JSON.stringify({ grants }, null, 2));
    } else if (grants.length === 0) {
      await printLine('No app grants issued.');
    } else {
      const lines = tableLines(
        [
          'GRANT ID',
          'APP',
          'NAMESPACE',
          'SCOPE',
          'STATUS',
          'OPS',
          'ORIGIN',
          'SESSION ENV',
        ],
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
    const flags = parseFlags(GRANT_COMMANDS.revoke, rest, [1, 1]);
    const target = flags.required(0);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      target,
    );
    const input = isUuid ? { grantId: target } : { appId: target };
    const live = await tryDaemon((client) => client['grant.revoke'](input));
    const receipt = live.ok
      ? live.value
      : { revokedGrantIds: await revokeAppGrant(m, input), abortedStreams: 0 };
    if (flags.bool('json')) {
      await printLine(JSON.stringify(receipt, null, 2));
    } else {
      await printLine(
        `Revoked ${receipt.revokedGrantIds.length} grant(s) (${receipt.abortedStreams} active stream(s) aborted).`,
      );
    }
    return 0;
  }
  if (sub === 'requests') {
    const flags = parseFlags(GRANT_COMMANDS.requests, rest, [0, 0]);
    const live = await tryDaemon((client) => client['grant.request.list']({}));
    const requests = live.ok ? live.value.requests : listGrantPairingRequests(m);
    if (flags.bool('json')) {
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
    const flags = parseFlags(GRANT_COMMANDS.approve, rest, [1, 1]);
    const requestId = flags.required(0);
    const live = await tryDaemon((client) =>
      client['grant.request.approve']({ requestId }),
    );
    const receipt = live.ok ? live.value : await approveGrantPairingRequest(m, requestId);
    if (flags.bool('json')) {
      await printLine(JSON.stringify(receipt, null, 2));
    } else {
      const { grant } = receipt;
      await printLine(
        `Approved ${requestId} → grant ${grant.grantId} for ${grant.appId}`,
      );
      await printLine(
        `  scope=${grant.scope}  namespace=${grant.appNamespace}  ops=${grant.operations.length}`,
      );
      await printLine(`  workspaces: ${formatGrantWorkspaces(grant.allowedWorkspaces)}`);
      await printLine(`  profiles: ${formatGrantProfiles(grant.profiles)}`);
      await printLine(
        `  message origin: ${formatGrantMessageOrigin(grant.messageOrigin)}`,
      );
      await printLine(
        `  session env: ${formatGrantSessionEnvironment(grant.sessionEnvironment)}`,
      );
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
    const flags = parseFlags(GRANT_COMMANDS.deny, rest, [1, 1]);
    const requestId = flags.required(0);
    const live = await tryDaemon((client) => client['grant.request.deny']({ requestId }));
    const denied = live.ok ? live.value : await denyGrantPairingRequest(m, requestId);
    if (flags.bool('json')) await printLine(JSON.stringify(denied, null, 2));
    else await printLine(`Denied grant request ${denied.requestId} (${denied.appId}).`);
    return 0;
  }
  throw new Error(`Unknown grant subcommand: ${sub}`);
}

export async function cmdControlBind(
  verb: 'bind' | 'unbind',
  args: string[],
): Promise<number> {
  const flags = parseFlags(
    {
      verb: `control ${verb}`,
      args: '<session> <appId> [--json]',
      desc: `${verb} a session and an app`,
      flags: [JSON_FLAG],
    },
    args,
    [2, 2],
  );
  const [sessionName, appId] = [flags.required(0), flags.required(1)];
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
  if (flags.bool('json')) await printLine(JSON.stringify(receipt, null, 2));
  else
    await printLine(
      `${verb === 'bind' ? 'Bound' : 'Unbound'} ${session.name} ${verb === 'bind' ? 'to' : 'from'} ${appId} (bindings: ${receipt.bindings.join(', ') || 'none'})`,
    );
  return 0;
}
