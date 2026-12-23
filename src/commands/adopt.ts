import { z } from 'zod';
import { describeWriter } from '../agent/claude/writers.ts';
import { ProfileNameSchema } from '../config/claudeProfileSchema.ts';
import { loadMachineConfig } from '../config/machine.ts';
import { buildAdoptReceipt } from '../control/adopt.ts';
import {
  type ExternalAdoptMode,
  ExternalDiscoverProviderSchema,
  SessionNameSchema,
} from '../control/schema/externalAdopt.ts';
import {
  adoptCodexExternal,
  adoptSession,
  findTranscript,
  forkAdopt,
  forkCodexExternal,
  LiveWritersError,
  takeoverAdopt,
  takeoverCodexExternal,
} from '../session/adopt.ts';
import {
  adoptAntigravityExternal,
  takeoverAntigravityExternal,
} from '../session/adoptAntigravity.ts';
import { findSession, loadSessions } from '../session/registry.ts';
import type { MachineConfig } from '../types.ts';
import { printLine } from '../util/stdout.ts';
import { parseFlags } from './flags.ts';
import { usageLine } from './help.ts';

async function emitAdoptReceiptJson(
  m: MachineConfig,
  managedName: string,
  provider: 'codex' | 'claude',
  threadId: string,
  mode: ExternalAdoptMode,
  terminatedPid: number | null,
): Promise<boolean> {
  const session = findSession(loadSessions(m), managedName);
  if (!session) {
    console.error(
      `adopt: adopted session '${managedName}' was not found in the registry`,
    );
    return false;
  }
  const receipt = buildAdoptReceipt(m, session, {
    provider,
    threadId,
    mode,
    terminatedPid,
  });
  await printLine(JSON.stringify(receipt));
  return true;
}

export interface AdoptCommandDeps {
  loadMachineConfig?: typeof loadMachineConfig;
  adoptAntigravity?: typeof adoptAntigravityExternal;
  takeoverAntigravity?: typeof takeoverAntigravityExternal;
}

export async function cmdAdopt(
  args: string[],
  deps: AdoptCommandDeps = {},
): Promise<number> {
  const flags = parseFlags('adopt', args, [2, 3]);
  const providerResult = ExternalDiscoverProviderSchema.safeParse(flags.positionals[0]);
  if (!providerResult.success) {
    console.error(usageLine('adopt'));
    return 1;
  }
  const provider = providerResult.data;

  const uuidResult = z.uuid().safeParse(flags.positionals[1]);
  if (!uuidResult.success) {
    console.error('adopt: <uuid> must be a valid UUID');
    console.error(usageLine('adopt'));
    return 1;
  }
  const uuid = uuidResult.data;

  const name = flags.positionals[2];
  if (name !== undefined && !SessionNameSchema.safeParse(name).success) {
    console.error(
      "adopt: invalid session name (must not contain whitespace, '|', '#' or ':')",
    );
    return 1;
  }

  const fork = flags.bool('fork');
  const takeover = flags.bool('takeover');
  const confirmedPid = flags.int('confirm-writer');
  const profileRaw = flags.str('profile');
  const chatRaw = flags.str('chat');
  const json = flags.bool('json');

  if (fork && takeover) {
    console.error('adopt: choose exactly one of --fork or --takeover');
    return 1;
  }
  if (confirmedPid !== undefined && !takeover) {
    console.error('adopt: --confirm-writer requires --takeover');
    return 1;
  }

  let profile: string | undefined;
  if (profileRaw !== undefined) {
    const parsedProfile = ProfileNameSchema.safeParse(profileRaw);
    if (!parsedProfile.success) {
      console.error('adopt: --profile must be a valid profile name');
      return 1;
    }
    if (provider !== 'antigravity') {
      console.error(`adopt: --profile is not supported for ${provider}`);
      return 1;
    }
    profile = parsedProfile.data;
  }

  let chatEnabled: boolean | undefined;
  if (chatRaw !== undefined) {
    if (chatRaw !== 'on' && chatRaw !== 'off') {
      console.error("adopt: --chat expects 'on' or 'off'");
      return 1;
    }
    if (provider !== 'antigravity') {
      console.error(`adopt: --chat is not supported for ${provider}`);
      return 1;
    }
    chatEnabled = chatRaw === 'on';
  }

  const m = (deps.loadMachineConfig ?? loadMachineConfig)();
  const mode: ExternalAdoptMode = fork ? 'fork' : takeover ? 'takeover' : 'cold';

  if (provider === 'antigravity') {
    if (fork) {
      console.error(
        'adopt: Antigravity does not support non-conflicting conversation fork',
      );
      return 1;
    }
    const normalizedUuid = uuid.toLowerCase();
    const resolvedChatEnabled = chatEnabled ?? true;
    const baseOpts = {
      ...(profile === undefined ? {} : { profile }),
      chatEnabled: resolvedChatEnabled,
      allowAutoRename: name === undefined,
    };

    if (takeover && (confirmedPid === undefined || confirmedPid <= 1)) {
      console.error(
        'adopt: --takeover requires --confirm-writer <pid> from the current inventory',
      );
      return 1;
    }

    const result =
      takeover && confirmedPid !== undefined
        ? await (deps.takeoverAntigravity ?? takeoverAntigravityExternal)(
            m,
            normalizedUuid,
            confirmedPid,
            name,
            baseOpts,
          )
        : await (deps.adoptAntigravity ?? adoptAntigravityExternal)(
            m,
            normalizedUuid,
            name,
            baseOpts,
          );

    if (!result.ok || result.session === undefined) {
      console.error(
        `adopt: ${result.error ?? result.code ?? 'Antigravity adoption failed'}`,
      );
      const dedicated = result.writers?.filter(
        (w) => w.kind === 'dedicated-cli' && w.pid !== null,
      );
      if (
        !takeover &&
        dedicated &&
        dedicated.length === 1 &&
        dedicated[0]?.pid !== null
      ) {
        const profileArg = profile === undefined ? '' : ` --profile ${profile}`;
        console.error(
          `  stitchmux adopt antigravity ${normalizedUuid}${profileArg} --takeover --confirm-writer ${dedicated[0]?.pid}`,
        );
      }
      return 1;
    }

    const session = result.session;
    const resolvedProfile = session.profile?.name ?? profile ?? 'default';
    const receipt = buildAdoptReceipt(m, session, {
      provider: 'antigravity',
      threadId: normalizedUuid,
      mode,
      terminatedPid: result.terminatedPid ?? null,
      profile: resolvedProfile,
    });
    if (json) {
      await printLine(JSON.stringify(receipt));
    } else {
      await printLine(
        `${takeover ? 'took over' : 'adopted'} Antigravity ${normalizedUuid.slice(0, 8)} as '${session.name}' (profile ${resolvedProfile}, dir ${session.dir}, chat ${receipt.chatEnabled ? 'on' : 'off'})`,
      );
    }
    return 0;
  }

  if (provider === 'codex') {
    try {
      let managed: string;
      if (fork) {
        managed = await forkCodexExternal(m, uuid, name);
      } else if (takeover) {
        if (confirmedPid === undefined || confirmedPid <= 1) {
          throw new Error(
            '--takeover requires --confirm-writer <pid> from the current inventory',
          );
        }
        managed = await takeoverCodexExternal(m, uuid, confirmedPid, name);
      } else {
        managed = await adoptCodexExternal(m, uuid, name);
      }
      if (json) {
        const ok = await emitAdoptReceiptJson(
          m,
          managed,
          'codex',
          uuid,
          mode,
          takeover ? (confirmedPid ?? null) : null,
        );
        return ok ? 0 : 1;
      }
      await printLine(
        `${fork ? 'forked' : takeover ? 'took over' : 'adopted'} Codex ${uuid.slice(0, 8)} as '${managed}'`,
      );
      return 0;
    } catch (error) {
      console.error(`adopt: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  const t = findTranscript(m, uuid);
  if (!t) {
    console.error(`adopt: no transcript found for ${uuid} under ${m.projectsDir}`);
    return 1;
  }
  try {
    if (fork) {
      const managed = await forkAdopt(m, uuid, name);
      if (json) {
        return (await emitAdoptReceiptJson(m, managed, 'claude', uuid, 'fork', null))
          ? 0
          : 1;
      }
      await printLine(
        `forked ${uuid.slice(0, 8)} as '${managed}' (new uuid, original untouched) — resumed in stitchmux tmux.`,
      );
      return 0;
    }
    if (takeover) {
      const managed = await takeoverAdopt(m, t.dir, uuid, name);
      if (json) {
        return (await emitAdoptReceiptJson(
          m,
          managed,
          'claude',
          uuid,
          'takeover',
          confirmedPid ?? null,
        ))
          ? 0
          : 1;
      }
      await printLine(
        `took over ${uuid.slice(0, 8)} as '${managed}' — previous writer(s) stopped, resumed in stitchmux tmux.`,
      );
      await printLine(
        'note: a supervised writer (desktop app) may respawn — if the fork returns, close it at the source.',
      );
      return 0;
    }
    const managed = await adoptSession(m, t.dir, uuid, name);
    if (json) {
      return (await emitAdoptReceiptJson(m, managed, 'claude', uuid, 'cold', null))
        ? 0
        : 1;
    }
    await printLine(
      `adopted ${uuid.slice(0, 8)} as '${managed}' (dir ${t.dir}) — resumed in stitchmux tmux.`,
    );
    return 0;
  } catch (e) {
    if (e instanceof LiveWritersError) {
      console.error(
        `adopt: ${uuid.slice(0, 8)} is LIVE — ${e.writers.map(describeWriter).join(', ')}.`,
      );
      console.error('a second resume would fork the conversation. choose explicitly:');
      console.error(
        `  stitchmux adopt claude ${uuid} --fork      # safe: copy under a new uuid, original untouched`,
      );
      console.error(
        `  stitchmux adopt claude ${uuid} --takeover  # kill the writer(s), then adopt the original`,
      );
      return 1;
    }
    console.error(`adopt: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
