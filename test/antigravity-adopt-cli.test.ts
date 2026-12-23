import { describe, expect, spyOn, test } from 'bun:test';
import { type AdoptCommandDeps, cmdAdopt } from '../src/commands/adopt.ts';
import { ExternalAdoptReceiptSchema } from '../src/control/schema/externalAdopt.ts';
import {
  makeAntigravityProfile,
  makeAntigravitySession,
  makeCliTestEnv,
} from './helpers/antigravityAdoptApiFixture.ts';
import { instance, record } from './helpers/present.ts';

async function captureAdopt(
  args: string[],
  deps: AdoptCommandDeps = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const outChunks: string[] = [];
  const errLines: string[] = [];
  const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(
    (chunk: unknown) => {
      outChunks.push(
        typeof chunk === 'string'
          ? chunk
          : Buffer.from(instance(chunk, Uint8Array)).toString(),
      );
      return true;
    },
  );
  const stderrSpy = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    errLines.push(parts.map(String).join(' '));
  });
  try {
    const code = await cmdAdopt(args, deps);
    return { code, stdout: outChunks.join(''), stderr: errLines.join('\n') };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

describe('cmdAdopt CLI contract', () => {
  test('honestly refuses --fork on antigravity without invoking adopt or takeover', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      let called = 0;
      const res = await captureAdopt(['antigravity', id, '--fork'], {
        loadMachineConfig: () => env.m,
        adoptAntigravity: async () => {
          called++;
          return { ok: false, code: 'CREATE_FAILED' };
        },
        takeoverAntigravity: async () => {
          called++;
          return { ok: false, code: 'CREATE_FAILED' };
        },
      });
      expect(res.code).toBe(1);
      expect(res.stderr.toLowerCase()).toContain('antigravity');
      expect(res.stderr.toLowerCase()).toContain('fork');
      expect(called).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test('refuses invalid takeover, fork, confirm-writer, and chat flag combinations', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      const deps: AdoptCommandDeps = { loadMachineConfig: () => env.m };

      const takeoverNoWriter = await captureAdopt(
        ['antigravity', id, '--takeover'],
        deps,
      );
      expect(takeoverNoWriter.code).toBe(1);
      expect(takeoverNoWriter.stderr).toContain('--confirm-writer');

      const writerNoTakeover = await captureAdopt(
        ['antigravity', id, '--confirm-writer', '4242'],
        deps,
      );
      expect(writerNoTakeover.code).toBe(1);
      expect(writerNoTakeover.stderr).toContain('--takeover');

      const forkAndTakeover = await captureAdopt(
        ['antigravity', id, '--fork', '--takeover', '--confirm-writer', '4242'],
        deps,
      );
      expect(forkAndTakeover.code).toBe(1);
      expect(forkAndTakeover.stderr).toContain('--fork');
      expect(forkAndTakeover.stderr).toContain('--takeover');

      const invalidChat = await captureAdopt(
        ['antigravity', id, '--chat', 'invalid'],
        deps,
      );
      expect(invalidChat.code).toBe(1);
      expect(invalidChat.stderr).toContain('--chat');
    } finally {
      env.cleanup();
    }
  });

  test('refuses --profile and --chat on codex and claude', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      const deps: AdoptCommandDeps = { loadMachineConfig: () => env.m };
      for (const provider of ['codex', 'claude'] as const) {
        const profileRes = await captureAdopt([provider, id, '--profile', 'work'], deps);
        expect(profileRes.code).toBe(1);
        expect(profileRes.stderr).toContain('--profile');
        expect(profileRes.stderr).toContain(provider);

        const chatRes = await captureAdopt([provider, id, '--chat', 'off'], deps);
        expect(chatRes.code).toBe(1);
        expect(chatRes.stderr).toContain('--chat');
        expect(chatRes.stderr).toContain(provider);
      }
    } finally {
      env.cleanup();
    }
  });

  test('forwards --chat on, --chat off, and default chatEnabled accurately to Antigravity adopt', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      const observed: Array<Record<string, unknown>> = [];
      const deps: AdoptCommandDeps = {
        loadMachineConfig: () => env.m,
        adoptAntigravity: async (_m, threadId, wantName, opts) => {
          observed.push({ threadId, wantName, ...record(opts) });
          return {
            ok: true,
            session: makeAntigravitySession(env.workspaceDir, threadId, {
              name: wantName ?? 'agy-auto',
              chatEnabled: opts?.chatEnabled ?? true,
              ...(opts?.profile ? { profile: makeAntigravityProfile(opts.profile) } : {}),
            }),
          };
        },
      };

      const onRes = await captureAdopt(['antigravity', id, '--chat', 'on'], deps);
      expect(onRes.code).toBe(0);
      expect(onRes.stdout).toContain('chat on');

      const offRes = await captureAdopt(
        ['antigravity', id, 'custom-name', '--chat', 'off'],
        deps,
      );
      expect(offRes.code).toBe(0);
      expect(offRes.stdout).toContain('chat off');

      const defaultRes = await captureAdopt(['antigravity', id], deps);
      expect(defaultRes.code).toBe(0);

      expect(observed).toEqual([
        {
          threadId: id.toLowerCase(),
          wantName: undefined,
          chatEnabled: true,
          allowAutoRename: true,
        },
        {
          threadId: id.toLowerCase(),
          wantName: 'custom-name',
          chatEnabled: false,
          allowAutoRename: false,
        },
        {
          threadId: id.toLowerCase(),
          wantName: undefined,
          chatEnabled: true,
          allowAutoRename: true,
        },
      ]);
    } finally {
      env.cleanup();
    }
  });

  test('--json parses with ExternalAdoptReceiptSchema for Antigravity cold adopt and takeover', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      const coldSession = makeAntigravitySession(env.workspaceDir, id, {
        name: 'agy-cold',
        chatEnabled: false,
        profile: makeAntigravityProfile('work'),
      });
      const coldRes = await captureAdopt(
        [
          'antigravity',
          id.toUpperCase(),
          'agy-cold',
          '--profile',
          'work',
          '--chat',
          'off',
          '--json',
        ],
        {
          loadMachineConfig: () => env.m,
          adoptAntigravity: async () => ({ ok: true, session: coldSession }),
        },
      );
      expect(coldRes.code).toBe(0);
      const coldReceipt = ExternalAdoptReceiptSchema.parse(JSON.parse(coldRes.stdout));
      expect(coldReceipt.provider).toBe('antigravity');
      expect(coldReceipt.threadId).toBe(id.toLowerCase());
      expect(coldReceipt.mode).toBe('cold');
      expect(coldReceipt.profile).toBe('work');
      expect(coldReceipt.terminatedPid).toBeNull();
      expect(coldReceipt.chatEnabled).toBe(false);
      expect(coldReceipt.session.target.session).toBe('agy-cold');

      let seenTakeoverPid: number | undefined;
      const takeoverSession = makeAntigravitySession(env.workspaceDir, id, {
        name: 'agy-taken',
        chatEnabled: true,
        profile: makeAntigravityProfile('work'),
      });
      const takeoverRes = await captureAdopt(
        [
          'antigravity',
          id,
          'agy-taken',
          '--profile',
          'work',
          '--takeover',
          '--confirm-writer',
          '4242',
          '--json',
        ],
        {
          loadMachineConfig: () => env.m,
          takeoverAntigravity: async (_m, _tid, pid) => {
            seenTakeoverPid = pid;
            return { ok: true, session: takeoverSession, terminatedPid: pid };
          },
        },
      );
      expect(takeoverRes.code).toBe(0);
      expect(seenTakeoverPid).toBe(4242);
      const takeoverReceipt = ExternalAdoptReceiptSchema.parse(
        JSON.parse(takeoverRes.stdout),
      );
      expect(takeoverReceipt.mode).toBe('takeover');
      expect(takeoverReceipt.terminatedPid).toBe(4242);
      expect(takeoverReceipt.profile).toBe('work');
      expect(takeoverReceipt.chatEnabled).toBe(true);
      expect(takeoverReceipt.session.target.session).toBe('agy-taken');
    } finally {
      env.cleanup();
    }
  });

  test('prints exact --takeover --confirm-writer hint (with optional --profile) on live dedicated writer', async () => {
    const env = makeCliTestEnv();
    try {
      const id = crypto.randomUUID();
      const dedicatedFailure: AdoptCommandDeps = {
        loadMachineConfig: () => env.m,
        adoptAntigravity: async () => ({
          ok: false,
          code: 'PRECONDITION_FAILED',
          error: 'Live writer (dedicated-cli) holds thread',
          writers: [{ pid: 8181, kind: 'dedicated-cli' }],
        }),
      };

      const plain = await captureAdopt(['antigravity', id], dedicatedFailure);
      expect(plain.code).toBe(1);
      expect(plain.stderr).toContain(
        `stitchmux adopt antigravity ${id.toLowerCase()} --takeover --confirm-writer 8181`,
      );

      const withProfile = await captureAdopt(
        ['antigravity', id, '--profile', 'work'],
        dedicatedFailure,
      );
      expect(withProfile.code).toBe(1);
      expect(withProfile.stderr).toContain(
        `stitchmux adopt antigravity ${id.toLowerCase()} --profile work --takeover --confirm-writer 8181`,
      );

      // Negative control: shared IDE writer must NOT suggest CLI takeover
      const sharedIde = await captureAdopt(['antigravity', id], {
        loadMachineConfig: () => env.m,
        adoptAntigravity: async () => ({
          ok: false,
          code: 'PRECONDITION_FAILED',
          error: 'Live writer (shared-ide) holds thread',
          writers: [{ pid: 9191, kind: 'shared-ide' }],
        }),
      });
      expect(sharedIde.code).toBe(1);
      expect(sharedIde.stderr).not.toContain('--takeover --confirm-writer');
    } finally {
      env.cleanup();
    }
  });
});
