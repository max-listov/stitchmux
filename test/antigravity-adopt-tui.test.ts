import { describe, expect, test } from 'bun:test';
import { adoptExternal, forkAdoptExternal, takeoverExternal } from '../src/tui/actions.ts';
import type { DiscoveredSession } from '../src/tui/discover.ts';
import { externalDetailLines, externalInlineLines } from '../src/tui/externalView.ts';
import {
  makeAntigravitySession,
  makeApiTestEnv,
  makeExternal,
} from './helpers/antigravityAdoptApiFixture.ts';

describe('TUI externalView geometry and actions dispatch', () => {
  test('externalDetailLines stays 5 lines and externalInlineLines stays 2 lines with profile', () => {
    const withProfile = makeExternal({ profile: 'work' }) as DiscoveredSession;
    expect(externalDetailLines(withProfile)).toHaveLength(5);
    expect(externalDetailLines(withProfile)[0]).toBe('antigravity@host-a (work)');

    const withoutProfile = makeExternal({ profile: undefined }) as DiscoveredSession;
    expect(externalDetailLines(withoutProfile)).toHaveLength(5);
    expect(externalDetailLines(withoutProfile)[0]).toBe('antigravity@host-a');

    const inline = externalInlineLines(withProfile, 48);
    expect(inline).toHaveLength(2);
    expect(inline[0]).toContain('antigravity@host-a (work)');
    expect(inline[0].length).toBeLessThanOrEqual(48);
    expect(inline[1].length).toBeLessThanOrEqual(48);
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
      }) as DiscoveredSession;

      let coldOpts: Record<string, unknown> | undefined;
      const coldRes = await adoptExternal(env.m, ext, {
        adoptAntigravity: async (_m, _id, _name, opts) => {
          coldOpts = opts as unknown as Record<string, unknown>;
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
      }) as DiscoveredSession;
      expect((await takeoverExternal(env.m, missingStart)).ok).toBe(false);

      const unknown = makeExternal({
        provider: 'opencode',
        dir: env.allowedDir,
      }) as DiscoveredSession;
      expect((await adoptExternal(env.m, unknown)).ok).toBe(false);
      expect((await forkAdoptExternal(env.m, unknown)).ok).toBe(false);
      expect((await takeoverExternal(env.m, unknown)).ok).toBe(false);
    } finally {
      env.cleanup();
    }
  });
});
