import { describe, expect, test } from 'bun:test';
import {
  adoptExternal,
  forkAdoptExternal,
  takeoverExternal,
} from '../src/tui/actions.ts';
import { sessionDetails } from '../src/tui/dashboard/details.ts';
import { buildItems } from '../src/tui/fleet.ts';
import { lineText } from '../src/tui/segments.ts';
import {
  makeAntigravitySession,
  makeApiTestEnv,
  makeExternal,
} from './helpers/antigravityAdoptApiFixture.ts';

describe('TUI external threads: evidence and actions dispatch', () => {
  test('the inspector names the profile a thread was found in, and none when there is none', () => {
    const source = (profile: string | undefined): string => {
      const item = buildItems([], [makeExternal({ profile })], 'host-a')[0];
      if (item === undefined) throw new Error('the thread is not listed');
      return sessionDetails(item, 120, Date.now()).map(lineText).join('\n');
    };
    expect(source('work')).toContain('antigravity@host-a (work)');
    expect(source(undefined)).toContain('antigravity@host-a\n');
  });

  test('actions dispatch handles antigravity cold, takeover, fork refusal, and unknown provider', async () => {
    const env = makeApiTestEnv();
    try {
      const threadId = crypto.randomUUID();
      const ext = makeExternal({
        threadId,
        profile: 'work',
        dir: env.allowedDir,
        writerEvidence: 'observed',
        writerRuntime: {
          kind: 'dedicated-cli',
          pid: 7777,
          startTime: 'Tue Feb 2 10:00:00 2026',
          processGroup: 7777,
          reason: 'dedicated agy cli',
        },
      });

      let coldOpts: Record<string, unknown> | undefined;
      const coldRes = await adoptExternal(env.m, ext, {
        adoptAntigravity: async (_m, _id, _name, opts) => {
          coldOpts = { ...opts };
          return {
            ok: true,
            session: makeAntigravitySession(env.allowedDir, threadId, { name: 'ag-c' }),
          };
        },
      });
      expect(coldRes).toEqual({ ok: true, name: 'ag-c' });
      expect(coldOpts?.profile).toBe('work');
      expect(coldOpts?.chatEnabled).toBe(true);

      const forkRes = await forkAdoptExternal(env.m, ext);
      expect(forkRes.ok).toBe(false);
      if (!forkRes.ok) expect(forkRes.error).toContain('fork');

      let takeoverSeen: Record<string, unknown> = {};
      const takeoverRes = await takeoverExternal(env.m, ext, {
        takeoverAntigravity: async (_m, _id, pid, _name, opts) => {
          takeoverSeen = {
            pid,
            startTime: opts?.confirmWriterStartTime,
            requireMatch: opts?.requireStartTimeMatch,
            profile: opts?.profile,
          };
          return {
            ok: true,
            session: makeAntigravitySession(env.allowedDir, threadId, { name: 'ag-t' }),
            terminatedPid: pid,
          };
        },
      });
      expect(takeoverRes).toEqual({ ok: true, name: 'ag-t' });
      expect(takeoverSeen).toEqual({
        pid: 7777,
        startTime: 'Tue Feb 2 10:00:00 2026',
        requireMatch: true,
        profile: 'work',
      });

      const missingStart = makeExternal({
        threadId,
        dir: env.allowedDir,
        writerRuntime: {
          kind: 'dedicated-cli',
          pid: 7777,
          startTime: null,
          processGroup: 7777,
          reason: 'x',
        },
      });
      expect((await takeoverExternal(env.m, missingStart)).ok).toBe(false);

      const unknown = makeExternal({
        provider: 'opencode',
        dir: env.allowedDir,
      });
      expect((await adoptExternal(env.m, unknown)).ok).toBe(false);
      expect((await forkAdoptExternal(env.m, unknown)).ok).toBe(false);
      expect((await takeoverExternal(env.m, unknown)).ok).toBe(false);
    } finally {
      env.cleanup();
    }
  });
});
