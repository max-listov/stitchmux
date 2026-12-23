import { onTestFinished } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_GENERATION } from '../src/chat/messageSchema.ts';
import { principalOrigin } from '../src/chat/origin.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { DATA_DIR } from '../src/config/paths.ts';
import { SessionSchema } from '../src/session/schema.ts';
import type {
  ChatMessage,
  ChatPrincipal,
  ChatTarget,
  CodexAppPeer,
  MachineConfig,
  ManagedPeer,
  Session,
} from '../src/types.ts';
import { producerMetrics } from '../src/util/producerMetrics.ts';
import { communicationAuthorization } from './communication-fixture.ts';

export const UUID = '11111111-1111-4111-8111-111111111111';

export function makeMachine(over: Record<string, unknown> = {}): MachineConfig {
  return MachineConfigSchema.parse({
    claudeBin: '/bin/claude',
    tmuxBin: '/bin/tmux',
    projectsDir: join(DATA_DIR, 'claude', 'projects'),
    antigravityDataDir: join(DATA_DIR, 'antigravity'),
    opencodeDataDir: join(DATA_DIR, 'opencode'),
    rcPrefix: 'prod',
    stateDir: '/tmp/stitchmux-test-state',
    bootLabel: 'stitchmux-test.service',
    ...over,
  });
}

/** A session registered with the profile of this directory. */
export const inProfile = (configDir: string, name = 'team') => ({
  source: 'machine' as const,
  name,
  configDir,
});

export function makeSession(over: Record<string, unknown> = {}): Session {
  return SessionSchema.parse({
    name: 'cc-x',
    dir: '/home/user',
    uuid: UUID,
    agent: 'claude',
    ...over,
  });
}

export function makePeer(over: Partial<ManagedPeer> = {}): ManagedPeer {
  return {
    kind: 'managed',
    source: 'stitchmux',
    machine: 'host-a',
    agent: 'claude',
    session: 'worker',
    threadId: UUID,
    ...over,
  };
}

export function makeCli(machine = 'host-a'): ChatPrincipal {
  return { kind: 'cli', source: 'stitchmux', machine };
}

export function makeAppPeer(over: Partial<CodexAppPeer> = {}): CodexAppPeer {
  return {
    kind: 'codex-app',
    source: 'codex-app',
    machine: 'host-a',
    agent: 'codex',
    threadId: UUID,
    name: 'App task',
    ...over,
  };
}

export function makeOwner(): ChatTarget {
  return { kind: 'owner' };
}

export function makeChatMessage(over: Partial<ChatMessage> = {}): ChatMessage {
  const from = over.from ?? makePeer({ session: 'sender' });
  const to = over.to ?? makePeer({ session: 'worker' });
  return {
    v: CHAT_GENERATION,
    id: UUID,
    ts: '2026-08-05T00:00:00.000Z',
    from,
    to,
    origin: principalOrigin(from),
    communicationAuthorization,
    notification:
      to.kind === 'owner' || to.kind === 'external' ? 'owner' : 'conversation',
    body: 'hello',
    task: null,
    defer: false,
    onBehalfOf: null,
    notBefore: null,
    ...over,
  };
}

/** One producer's counters, read through the channel the daemon serves (`producerMetrics`). */
export function producerMetric(name: string): Record<string, number> {
  return producerMetrics.snapshot()[name] ?? {};
}

/**
 * A directory under `/tmp`, removed when the calling test finishes. `/tmp` rather than `tmpdir()`
 * keeps unix socket paths inside the macOS limit; nothing removes it afterwards except this.
 */
export function shortTempDir(prefix: string): string {
  const root = mkdtempSync(`/tmp/${prefix}`);
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * Kill a test's tmux server and prove that nothing it ran from `root` outlives it. A survivor keeps
 * its pty: fake agents that never touched their terminal, leaked by a few hundred runs, once held
 * every pty the machine allows (511 on macOS), and from then on no test and no real session could
 * open a terminal. A survivor fails the test and is killed.
 */
export async function killTmuxServer(
  tmuxBin: string,
  socket: string,
  root: string,
): Promise<void> {
  Bun.spawnSync([tmuxBin, '-L', socket, 'kill-server'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const roots = new Set([root]);
  try {
    roots.add(realpathSync(root));
  } catch {
    /* already removed */
  }
  const survivors = () =>
    new TextDecoder()
      .decode(
        Bun.spawnSync(['ps', '-axww', '-o', 'pid=,command='], { stdout: 'pipe' }).stdout,
      )
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
      .filter((match) => match !== null)
      .map((match) => ({ pid: Number(match[1]), command: match[2] ?? '' }))
      .filter(
        ({ pid, command }) =>
          pid !== process.pid && [...roots].some((r) => command.includes(r)),
      );
  const deadline = Date.now() + 10_000;
  let left = survivors();
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(100);
    left = survivors();
  }
  if (left.length === 0) return;
  for (const { pid } of left) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* exited meanwhile */
    }
  }
  throw new Error(
    `processes outlived the tmux server of ${root}:\n${left.map(({ command }) => command.slice(0, 160)).join('\n')}`,
  );
}
