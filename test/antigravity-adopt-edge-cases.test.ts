import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  listAntigravityAncestorIds,
  listAntigravityDescendantIds,
  resolveAntigravityRootIds,
} from '../src/agent/antigravity/conversationLookup.ts';
import { antigravitySummariesDbPath } from '../src/agent/antigravity/subagents.ts';
import {
  discoverAntigravityOne,
  resolveAntigravityProfileContexts,
} from '../src/external/antigravity.ts';
import {
  inspectAntigravityThreadWriters,
  inspectAntigravityThreadWritersAsync,
  inspectAntigravityWriters,
  inspectAntigravityWritersAsync,
  matchAntigravityWriterPath,
  profileThreadKey,
} from '../src/external/antigravityWriters.ts';
import type { ProcessSnapshot } from '../src/external/processes.ts';
import { probeWritableFdsAsync, probeWritableFdsSync } from '../src/external/writableFds.ts';
import {
  createAdoptHarness,
  createFakeAgyBinary,
  createSummariesDb,
  insertConversation,
  waitUntil,
} from './helpers/antigravityAdoptFixture.ts';
import { makeMachine } from './helpers.ts';

const harness = createAdoptHarness();
afterEach(async () => {
  await harness.cleanup();
});

describe('Antigravity fail-closed edge cases and path canonicalization', () => {
  test('corrupt or unreadable conversation_summaries.db fails closed across lookup, writers, and single-thread discovery', async () => {
    const root = harness.tempDir('stitchmux-agy-corrupt-db-');
    const absentDir = join(root, 'absent');
    const corruptDir = join(root, 'corrupt');
    const unreadableDir = join(root, 'unreadable');
    mkdirSync(absentDir, { recursive: true });
    mkdirSync(corruptDir, { recursive: true });
    mkdirSync(unreadableDir, { recursive: true });
    writeFileSync(antigravitySummariesDbPath(corruptDir), 'not-a-valid-sqlite-database');
    const db = createSummariesDb(unreadableDir);
    const ROOT_ID = 'cccc1111-1111-4111-8111-111111111111';
    const SUB_ID = 'cccc2222-2222-4222-8222-222222222222';
    insertConversation(db, { id: ROOT_ID, workspaceDir: root });
    insertConversation(db, { id: SUB_ID, parentId: ROOT_ID, depth: 1, workspaceDir: root });
    db.close();

    // Absent DB distinguishes `absent` from `unreadable`.
    expect(listAntigravityAncestorIds(absentDir, SUB_ID)).toEqual({ status: 'absent', ids: [] });
    expect(listAntigravityDescendantIds(absentDir, ROOT_ID)).toEqual({ status: 'absent', ids: [] });
    const absentRoots = resolveAntigravityRootIds(absentDir, [SUB_ID]);
    expect(absentRoots.status).toBe('absent');
    expect(absentRoots.roots.get(SUB_ID)).toBe(SUB_ID);

    // Corrupt DB fails closed with `unreadable`.
    expect(listAntigravityAncestorIds(corruptDir, SUB_ID)).toEqual({
      status: 'unreadable',
      ids: [],
    });
    expect(listAntigravityDescendantIds(corruptDir, ROOT_ID)).toEqual({
      status: 'unreadable',
      ids: [],
    });
    const corruptRoots = resolveAntigravityRootIds(corruptDir, [SUB_ID]);
    expect(corruptRoots.status).toBe('unreadable');
    expect(corruptRoots.roots.size).toBe(0);

    // Unreadable DB (chmod 000) also reports `unreadable`.
    const unreadableDbPath = antigravitySummariesDbPath(unreadableDir);
    chmodSync(unreadableDbPath, 0o000);
    try {
      expect(listAntigravityAncestorIds(unreadableDir, SUB_ID).status).toBe('unreadable');
      expect(listAntigravityDescendantIds(unreadableDir, ROOT_ID).status).toBe('unreadable');
      expect(resolveAntigravityRootIds(unreadableDir, [SUB_ID]).status).toBe('unreadable');
    } finally {
      chmodSync(unreadableDbPath, 0o600);
    }

    // singleSetup fails closed to `unknown` on corrupt DB (never skips subagent paths).
    const corruptProfiles = [{ profile: 'default', dataDir: corruptDir }];
    const singleSync = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: corruptDir, threadId: ROOT_ID },
      corruptProfiles,
      { rows: [], selfPid: 9999, env: {} },
    );
    expect(singleSync.evidence).toBe('unknown');
    const singleAsync = await inspectAntigravityThreadWritersAsync(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: corruptDir, threadId: ROOT_ID },
      corruptProfiles,
      { rows: [], selfPid: 9999, env: {} },
    );
    expect(singleAsync.evidence).toBe('unknown');

    // buildInspections fails closed to `unknown` when a subagent claim cannot be mapped to root.
    const subRows: ProcessSnapshot[] = [
      {
        pid: 310,
        ppid: 1,
        processGroup: 310,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: `agy --conversation=${SUB_ID}`,
      },
    ];
    const bulkSync = inspectAntigravityWriters(
      { antigravityBin: undefined },
      corruptProfiles,
      [{ profile: 'default', threadId: ROOT_ID }],
      { rows: subRows, selfPid: 9999, env: {} },
    );
    expect(bulkSync.get(profileThreadKey('default', ROOT_ID))?.evidence).toBe('unknown');
    const bulkAsync = await inspectAntigravityWritersAsync(
      { antigravityBin: undefined },
      corruptProfiles,
      [{ profile: 'default', threadId: ROOT_ID }],
      { rows: subRows, selfPid: 9999, env: {} },
    );
    expect(bulkAsync.get(profileThreadKey('default', ROOT_ID))?.evidence).toBe('unknown');

    // Self-env subagent ID with corrupt DB also fails closed to `unknown` instead of `none-observed`.
    const bulkSelfCorrupt = inspectAntigravityWriters(
      { antigravityBin: undefined },
      corruptProfiles,
      [{ profile: 'default', threadId: ROOT_ID }],
      { rows: [], selfPid: 9999, env: { ANTIGRAVITY_CONVERSATION_ID: SUB_ID } },
    );
    expect(bulkSelfCorrupt.get(profileThreadKey('default', ROOT_ID))?.evidence).toBe('unknown');

    // Single-thread discovery fails closed on corrupt DB.
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityDataDir: corruptDir,
    });
    expect(discoverAntigravityOne(m, ROOT_ID)).toBeNull();
  });

  test('EACCES in collectBulkDirs, collectExactPaths, and lsof fails closed; unreadable Linux /proc falls back to lsof', async () => {
    const root = harness.tempDir('stitchmux-agy-eacces-');
    const dataDir = join(root, 'agy-data');
    const presenceDir = join(dataDir, 'presence');
    const convDir = join(dataDir, 'conversations');
    mkdirSync(presenceDir, { recursive: true });
    mkdirSync(convDir, { recursive: true });
    const ID = 'dddd1111-1111-4111-8111-111111111111';
    writeFileSync(join(presenceDir, `${ID}.lock`), 'lock');
    const realPresenceDir = realpathSync(presenceDir);
    const profiles = [{ profile: 'default', dataDir }];

    chmodSync(presenceDir, 0o000);
    try {
      const bulkSync = inspectAntigravityWriters(
        { antigravityBin: undefined },
        profiles,
        [{ profile: 'default', threadId: ID }],
        { rows: [], selfPid: 9999, env: {} },
      );
      expect(bulkSync.get(profileThreadKey('default', ID))?.evidence).toBe('unknown');

      const bulkAsync = await inspectAntigravityWritersAsync(
        { antigravityBin: undefined },
        profiles,
        [{ profile: 'default', threadId: ID }],
        { rows: [], selfPid: 9999, env: {} },
      );
      expect(bulkAsync.get(profileThreadKey('default', ID))?.evidence).toBe('unknown');

      const exactSync = inspectAntigravityThreadWriters(
        { antigravityBin: undefined },
        { profile: 'default', dataDir, threadId: ID },
        profiles,
        { rows: [], selfPid: 9999, env: {} },
      );
      expect(exactSync.evidence).toBe('unknown');

      const exactAsync = await inspectAntigravityThreadWritersAsync(
        { antigravityBin: undefined },
        { profile: 'default', dataDir, threadId: ID },
        profiles,
        { rows: [], selfPid: 9999, env: {} },
      );
      expect(exactAsync.evidence).toBe('unknown');

      // Real lsof (without -w) fails closed on an unreadable +d directory!
      if (process.platform === 'darwin') {
        const lsofSync = probeWritableFdsSync({
          mode: { kind: 'dirs', dirs: [realPresenceDir] },
          matchPath: (p) => matchAntigravityWriterPath(p, profiles),
          isSensitivePid: () => true,
          platform: 'darwin',
        });
        expect(lsofSync.ok).toBe(false);
        const lsofAsync = await probeWritableFdsAsync({
          mode: { kind: 'dirs', dirs: [realPresenceDir] },
          matchPath: (p) => matchAntigravityWriterPath(p, profiles),
          isSensitivePid: () => true,
          platform: 'darwin',
        });
        expect(lsofAsync.ok).toBe(false);
      }
    } finally {
      chmodSync(presenceDir, 0o700);
    }

    // Fake lsof emitting "can't opendir(...): Permission denied" on exit 1 -> fails closed!
    const fakeDeniedLsof = join(root, 'fake-lsof-denied');
    writeFileSync(
      fakeDeniedLsof,
      '#!/bin/sh\necho "lsof: WARNING: can\'t opendir(/locked): Permission denied" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    expect(
      probeWritableFdsSync({
        mode: { kind: 'dirs', dirs: [realpathSync(presenceDir)] },
        matchPath: (p) => matchAntigravityWriterPath(p, profiles),
        isSensitivePid: () => true,
        platform: 'darwin',
        lsofExecutable: fakeDeniedLsof,
      }).ok,
    ).toBe(false);
    expect(
      (
        await probeWritableFdsAsync({
          mode: { kind: 'dirs', dirs: [realpathSync(presenceDir)] },
          matchPath: (p) => matchAntigravityWriterPath(p, profiles),
          isSensitivePid: () => true,
          platform: 'darwin',
          lsofExecutable: fakeDeniedLsof,
        })
      ).ok,
    ).toBe(false);

    // Linux `/proc` unreadable -> falls back cleanly to `lsof`!
    const fakeHitLsof = join(root, 'fake-lsof-hit');
    const targetFile = join(realpathSync(presenceDir), `${ID}.lock`);
    writeFileSync(
      fakeHitLsof,
      `#!/bin/sh\nprintf 'p777\\ncagy\\nf5\\naw\\nn%s\\n' ${JSON.stringify(targetFile)}\nexit 0\n`,
      { mode: 0o755 },
    );
    const linuxFallback = probeWritableFdsSync({
      mode: { kind: 'dirs', dirs: [realpathSync(presenceDir)] },
      matchPath: (p) => matchAntigravityWriterPath(p, profiles),
      isSensitivePid: () => true,
      platform: 'linux',
      procRoot: join(root, 'missing-proc'),
      lsofExecutable: fakeHitLsof,
    });
    expect(linuxFallback).toEqual({
      ok: true,
      hits: [{ pid: 777, command: 'agy', match: { profile: 'default', threadId: ID } }],
    });
  });

  test('canonicalization handles symlinked dataDir, symlinked presence/conversations dirs, duplicate-profile dataDir, and absent target dir', async () => {
    const root = harness.tempDir('stitchmux-agy-canon-');
    const physicalData = join(root, 'physical-data');
    const linkedData = join(root, 'linked-data');
    const extPresence = join(root, 'external-presence');
    const extConvs = join(root, 'external-convs');
    mkdirSync(physicalData, { recursive: true });
    mkdirSync(extPresence, { recursive: true });
    mkdirSync(extConvs, { recursive: true });
    symlinkSync(extPresence, join(physicalData, 'presence'));
    symlinkSync(extConvs, join(physicalData, 'conversations'));
    symlinkSync(physicalData, linkedData);

    const ID = 'eeee1111-1111-4111-8111-111111111111';
    const lockFile = join(extPresence, `${ID}.lock`);
    const convFile = join(extConvs, `${ID}.db`);
    writeFileSync(lockFile, 'lock');
    writeFileSync(convFile, 'db');

    // matchAntigravityWriterPath matches canonicalized symlinked presence/ and conversations/ dirs!
    expect(
      matchAntigravityWriterPath(realpathSync(lockFile), [
        { profile: 'work', dataDir: linkedData },
      ]),
    ).toEqual({ profile: 'work', threadId: ID });
    expect(
      matchAntigravityWriterPath(realpathSync(convFile), [
        { profile: 'work', dataDir: linkedData },
      ]),
    ).toEqual({ profile: 'work', threadId: ID });

    // Live OS FD holder detected through uncanonicalized symlinked dataDir + symlinked subdirs!
    const agyBin = createFakeAgyBinary(root, { logPath: join(root, 'canon.log') });
    const readyFile = join(root, 'canon-ready');
    const holder = Bun.spawn([agyBin, '--hold-files', readyFile, lockFile], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    harness.trackChild(holder);
    expect(await waitUntil(() => existsSync(readyFile))).toBe(true);

    const bulkSync = inspectAntigravityWriters(
      { antigravityBin: agyBin },
      [{ profile: 'work', dataDir: linkedData }],
      [{ profile: 'work', threadId: ID }],
    );
    expect(bulkSync.get(profileThreadKey('work', ID))?.evidence).toBe('observed');
    expect(bulkSync.get(profileThreadKey('work', ID))?.holders[0]?.pid).toBe(holder.pid);

    const bulkAsync = await inspectAntigravityWritersAsync(
      { antigravityBin: agyBin },
      [{ profile: 'work', dataDir: linkedData }],
      [{ profile: 'work', threadId: ID }],
    );
    expect(bulkAsync.get(profileThreadKey('work', ID))?.evidence).toBe('observed');
    expect(bulkAsync.get(profileThreadKey('work', ID))?.holders[0]?.pid).toBe(holder.pid);

    // Duplicate profiles sharing same canonical dataDir: singleSetup ALWAYS maps to target.profile!
    const dupAll = [
      { profile: 'default', dataDir: physicalData },
      { profile: 'work', dataDir: linkedData },
    ];
    const dupSingle = await inspectAntigravityThreadWritersAsync(
      { antigravityBin: agyBin },
      { profile: 'work', dataDir: linkedData, threadId: ID },
      dupAll,
    );
    expect(dupSingle.evidence).toBe('observed');
    expect(dupSingle.holders[0]?.pid).toBe(holder.pid);

    // resolveAntigravityProfileContexts preserves explicit filterProfile when sharing physical dir!
    const mDup = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityDataDir: physicalData,
      antigravityProfiles: { work: { dataDir: linkedData } },
    });
    const resolvedWork = resolveAntigravityProfileContexts(mDup, 'work');
    expect(resolvedWork.target).toEqual([{ profile: 'work', dataDir: realpathSync(physicalData) }]);

    // Non-existent target.dataDir omitted from `all` still matches argv claim for target.profile!
    const missingDir = join(root, 'not-yet-created');
    const argvRows: ProcessSnapshot[] = [
      {
        pid: 888,
        ppid: 1,
        processGroup: 888,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: `agy --app_data_dir ${missingDir} --conversation ${ID}`,
      },
    ];
    const absentTargetInsp = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'fresh', dataDir: missingDir, threadId: ID },
      [{ profile: 'default', dataDir: physicalData }],
      { rows: argvRows, selfPid: 9999, env: {} },
    );
    expect(absentTargetInsp.evidence).toBe('observed');
    expect(absentTargetInsp.runtime?.pid).toBe(888);
  });
});
