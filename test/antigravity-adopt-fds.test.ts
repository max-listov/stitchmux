import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  getAntigravityConversation,
  listAntigravityDescendantIds,
  resolveAntigravityRootId,
} from '../src/agent/antigravity/conversationLookup.ts';
import {
  discoverAntigravity,
  discoverAntigravityAsync,
  discoverAntigravityOne,
  discoverAntigravityOneAsync,
} from '../src/external/antigravity.ts';
import {
  inspectAntigravityThreadWritersAsync,
  matchAntigravityWriterPath,
} from '../src/external/antigravityWriters.ts';
import { discoverOne } from '../src/external/discover.ts';
import { ExternalSessionSchema } from '../src/external/sessionSchema.ts';
import {
  parseLsofFdEntries,
  scanLinuxProcWritableFds,
} from '../src/external/writableFds.ts';
import { adoptAntigravityExternal } from '../src/session/adoptAntigravity.ts';
import {
  createAdoptHarness,
  createFakeAgyBinary,
  createSummariesDb,
  insertConversation,
  spawnDetachedExternalHolder,
  writeTranscript,
} from './helpers/antigravityAdoptFixture.ts';
import { makeMachine } from './helpers.ts';

const harness = createAdoptHarness();
afterEach(async () => {
  await harness.cleanup();
});

describe('Antigravity FD probing, SQLite point lookup, and live writer detection', () => {
  test('lsof parser (normal and reversed f/n/a order) and path matcher accept only numeric rw FDs on exact .lock/.db', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const profiles = [
      { profile: 'default', dataDir: '/Users/user/.gemini/antigravity-cli' },
    ];
    const sample = [
      'p400',
      'cagy',
      'ftxt',
      'a ',
      `n/Users/user/.gemini/antigravity-cli/conversations/${ID}.db`,
      'f3',
      'ar',
      `n/Users/user/.gemini/antigravity-cli/conversations/${ID}.db`,
      'f4',
      'au',
      `n/Users/user/.gemini/antigravity-cli/conversations/${ID}.db-shm`,
      'f5',
      'au',
      `n/Users/user/.gemini/antigravity-cli/conversations/${ID}.db-wal`,
      'f6',
      'au',
      `n/Users/user/.gemini/antigravity-cli/conversations/${ID}.db`,
      'f7',
      `n/Users/user/.gemini/antigravity-cli/presence/${ID}.lock`,
      'aw',
    ].join('\n');
    const parsed = parseLsofFdEntries(sample);
    expect(parsed).toHaveLength(6);
    expect(parsed[5]).toEqual({
      pid: 400,
      command: 'agy',
      fd: '7',
      access: 'w',
      name: `/Users/user/.gemini/antigravity-cli/presence/${ID}.lock`,
    });
    const valid = parsed.filter(
      (e) =>
        /^\d+$/.test(e.fd) &&
        (e.access === 'w' || e.access === 'u') &&
        matchAntigravityWriterPath(e.name, profiles) !== null,
    );
    expect(valid.map((e) => e.fd)).toEqual(['6', '7']);
    expect(
      matchAntigravityWriterPath(
        `/Users/user/.gemini/antigravity-cli/conversations/${ID}.db-shm`,
        profiles,
      ),
    ).toBeNull();
  });

  test('Linux /proc scanner detects rw FDs, ignores readonly/.db-shm, skips foreign-UID EACCES, and fails closed on same-UID agy EACCES', () => {
    const root = harness.tempDir('stitchmux-proc-test-');
    const dataDir = join(root, 'agy-data');
    const ID = '22222222-2222-4222-8222-222222222222';
    const profiles = [{ profile: 'default', dataDir }];
    const procRoot = join(root, 'proc');

    // PID 100: rw conversation .db + readonly lock + .db-shm
    mkdirSync(join(procRoot, '100', 'fd'), { recursive: true });
    mkdirSync(join(procRoot, '100', 'fdinfo'), { recursive: true });
    symlinkSync(
      join(dataDir, 'conversations', `${ID}.db`),
      join(procRoot, '100', 'fd', '3'),
    );
    writeFileSync(join(procRoot, '100', 'fdinfo', '3'), 'pos:\t0\nflags:\t0100002\n');
    symlinkSync(
      join(dataDir, 'presence', `${ID}.lock`),
      join(procRoot, '100', 'fd', '4'),
    );
    writeFileSync(join(procRoot, '100', 'fdinfo', '4'), 'pos:\t0\nflags:\t0100000\n');
    symlinkSync(
      join(dataDir, 'conversations', `${ID}.db-shm`),
      join(procRoot, '100', 'fd', '5'),
    );
    writeFileSync(join(procRoot, '100', 'fdinfo', '5'), 'pos:\t0\nflags:\t0100002\n');

    const res = scanLinuxProcWritableFds(
      (p) => matchAntigravityWriterPath(p, profiles),
      () => false,
      { procRoot },
    );
    expect(res).toEqual({
      ok: true,
      matches: [{ pid: 100, match: { profile: 'default', threadId: ID } }],
    });

    // Unreadable fd dir for same-UID agy -> fail closed!
    mkdirSync(join(procRoot, '200', 'fd'), { recursive: true });
    chmodSync(join(procRoot, '200', 'fd'), 0o000);
    try {
      const myUid = process.getuid?.();
      const sameUidFail = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (pid) => pid === 200,
        { procRoot, uid: myUid },
      );
      expect(sameUidFail?.ok).toBe(false);

      // Foreign UID EACCES is skipped cleanly.
      const foreignUidOk = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (pid) => pid === 200,
        { procRoot, uid: (myUid ?? 1000) + 9999 },
      );
      expect(foreignUidOk?.ok).toBe(true);

      // Same-UID non-agy EACCES with readable /proc/<pid>/cmdline is skipped when not in snapshot;
      // same-UID agy cmdline still fails closed.
      writeFileSync(join(procRoot, '200', 'stat'), '200 (sd-pam) S 1 1 1 0\n');
      writeFileSync(join(procRoot, '200', 'cmdline'), '(sd-pam)\0');
      const nonAgyCmdOk = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (_pid, liveCmd) => liveCmd === undefined || /agy|antigravity/i.test(liveCmd),
        { procRoot, uid: myUid },
      );
      expect(nonAgyCmdOk?.ok).toBe(true);

      writeFileSync(
        join(procRoot, '200', 'cmdline'),
        '/usr/local/bin/agy\0--conversation=x\0',
      );
      const agyCmdFail = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (_pid, liveCmd) => liveCmd === undefined || /agy|antigravity/i.test(liveCmd),
        { procRoot, uid: myUid },
      );
      expect(agyCmdFail?.ok).toBe(false);

      // Same-UID zombie (Z) process has empty cmdline and EACCES /proc/<pid>/fd on Linux,
      // but cannot hold any open FDs because exit_files() already ran — must be skipped.
      writeFileSync(join(procRoot, '200', 'stat'), '200 (agy (1)) Z 1 1 1 0\n');
      writeFileSync(join(procRoot, '200', 'cmdline'), '');
      const zombieOk = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        () => true,
        { procRoot, uid: myUid },
      );
      expect(zombieOk?.ok).toBe(true);

      // Live (S) process with empty cmdline and EACCES /proc/<pid>/fd still fails closed.
      writeFileSync(join(procRoot, '200', 'stat'), '200 (agy) S 1 1 1 0\n');
      const liveEmptyCmdFail = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (_pid, liveCmd) => liveCmd === undefined || /agy|antigravity/i.test(liveCmd),
        { procRoot, uid: myUid },
      );
      expect(liveEmptyCmdFail?.ok).toBe(false);

      // One that is only between two programs says a moment later who it is.
      let looks = 0;
      const between = scanLinuxProcWritableFds(
        (p) => matchAntigravityWriterPath(p, profiles),
        (_pid, liveCmd) => liveCmd === undefined || /agy|antigravity/i.test(liveCmd),
        {
          procRoot,
          uid: myUid,
          pause: () => {
            looks++;
            if (looks === 3)
              writeFileSync(join(procRoot, '200', 'cmdline'), '/usr/bin/true\0');
          },
        },
      );
      expect(between).toEqual({
        ok: true,
        matches: [{ pid: 100, match: { profile: 'default', threadId: ID } }],
      });
      expect(looks).toBe(3);
    } finally {
      chmodSync(join(procRoot, '200', 'fd'), 0o700);
    }
  });

  test('direct SQLite point lookup bypasses LIMIT 512 and cross-profile UUID collision is marked ambiguous fail-closed', async () => {
    const root = harness.tempDir('stitchmux-agy-sql-');
    const defaultDir = join(root, 'default');
    const workDir = join(root, 'work');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });

    const dbDefault = createSummariesDb(defaultDir);
    // Insert 520 older conversations + target row #521 with earliest timestamp (past LIMIT 512!).
    const OLD_ID = '00000000-0000-4000-8000-000000000999';
    const SUB_ID = '00000000-0000-4000-8000-000000001000';
    for (let i = 1; i <= 520; i++) {
      insertConversation(dbDefault, {
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        workspaceDir: ws,
        lastModified: '2026-12-04 12:00:00+00:00',
      });
    }
    insertConversation(dbDefault, {
      id: OLD_ID,
      workspaceDir: ws,
      lastModified: '2025-01-01 00:00:00+00:00',
    });
    insertConversation(dbDefault, {
      id: SUB_ID,
      parentId: OLD_ID,
      depth: 1,
      workspaceDir: ws,
      lastModified: '2025-01-01 00:01:00+00:00',
    });
    const SHARED_ID = '55555555-5555-4555-8555-555555555555';
    insertConversation(dbDefault, { id: SHARED_ID, workspaceDir: ws });
    dbDefault.close();

    const dbWork = createSummariesDb(workDir);
    insertConversation(dbWork, { id: SHARED_ID, workspaceDir: ws });
    dbWork.close();

    writeTranscript(defaultDir, OLD_ID);
    writeTranscript(defaultDir, SHARED_ID);
    writeTranscript(workDir, SHARED_ID);

    expect(getAntigravityConversation(defaultDir, OLD_ID)?.conversationId).toBe(OLD_ID);
    expect(resolveAntigravityRootId(defaultDir, SUB_ID)).toBe(OLD_ID);
    expect(listAntigravityDescendantIds(defaultDir, OLD_ID)).toEqual({
      status: 'ok',
      ids: [SUB_ID],
    });

    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityDataDir: defaultDir,
      antigravityProfiles: { work: { dataDir: workDir } },
    });

    // Point lookup finds OLD_ID even beyond LIMIT 512!
    const foundOld = discoverAntigravityOne(m, OLD_ID);
    expect(foundOld?.threadId).toBe(OLD_ID);
    expect(foundOld?.profile).toBe('default');
    expect(discoverOne(m, 'antigravity', OLD_ID)?.threadId).toBe(OLD_ID);

    // Cross-profile UUID collision without --profile -> ambiguous fail-closed!
    const ambig = discoverAntigravityOne(m, SHARED_ID);
    expect(ambig).not.toBeNull();
    expect(() => ExternalSessionSchema.parse(ambig)).not.toThrow();
    expect(ambig?.profile).toBeUndefined();
    expect(ambig?.writerEvidence).toBe('unknown');
    expect(ambig?.capabilities.attemptAdopt).toBe(false);
    expect(ambig?.capabilities.terminateAndAdopt).toBe(false);
    expect(ambig?.capabilities.fork).toBe(false);
    expect(ambig?.capabilities.releaseAtSource).toBe(false);
    expect(ambig?.capabilities.reasons.join(' ')).toContain('default');
    expect(ambig?.capabilities.reasons.join(' ')).toContain('work');
    expect(ambig?.capabilities.reasons.join(' ')).toContain('--profile');

    // Adopt without --profile rejects with AMBIGUOUS_PROFILE.
    const ambigAdopt = await adoptAntigravityExternal(m, SHARED_ID);
    expect(ambigAdopt.ok).toBe(false);
    expect(ambigAdopt.code).toBe('AMBIGUOUS_PROFILE');

    // Explicit profile resolves cleanly.
    const disambiguated = await discoverAntigravityOneAsync(m, SHARED_ID, {
      profile: 'work',
    });
    expect(disambiguated?.profile).toBe('work');
    expect(disambiguated?.writerEvidence).toBe('none-observed');
    expect(disambiguated?.capabilities.attemptAdopt).toBe(true);
  });

  test('live OS FD holder on conversations/<uuid>.db & presence/<uuid>.lock (including subagent FD) is detected by real lsof', async () => {
    const root = harness.tempDir('stitchmux-agy-live-fd-');
    const dataDir = join(root, 'agy-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(dataDir, 'conversations'), { recursive: true });
    mkdirSync(join(dataDir, 'presence'), { recursive: true });

    const ROOT_ID = '66661111-1111-4111-8111-111111111111';
    const CHILD_ID = '66662222-2222-4222-8222-222222222222';
    const OTHER_ID = '66663333-3333-4333-8333-333333333333';
    const db = createSummariesDb(dataDir);
    insertConversation(db, { id: ROOT_ID, workspaceDir: ws });
    insertConversation(db, {
      id: CHILD_ID,
      parentId: ROOT_ID,
      depth: 1,
      workspaceDir: ws,
    });
    insertConversation(db, { id: OTHER_ID, workspaceDir: ws });
    db.close();
    writeTranscript(dataDir, ROOT_ID);
    writeTranscript(dataDir, OTHER_ID);

    const logPath = join(root, 'agy.log');
    const agyBin = createFakeAgyBinary(root, { logPath });
    const childLock = join(dataDir, 'presence', `${CHILD_ID}.lock`);
    const rootDb = join(dataDir, 'conversations', `${ROOT_ID}.db`);
    writeFileSync(childLock, 'lock');
    writeFileSync(rootDb, 'db');
    const readyFile = join(root, 'ready');

    const holder = await spawnDetachedExternalHolder(harness, agyBin, readyFile, [
      childLock,
      rootDb,
    ]);

    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      antigravityBin: agyBin,
      antigravityDataDir: dataDir,
    });

    // Bulk + single-thread sync & async all detect the live holder as dedicated-cli (root+child collapsed to 1 root!).
    const bulk = discoverAntigravity(m);
    const rootRow = bulk.find((r) => r.threadId === ROOT_ID);
    expect(rootRow?.writerEvidence).toBe('observed');
    expect(rootRow?.writerRuntime?.kind).toBe('dedicated-cli');
    expect(rootRow?.writerRuntime?.pid).toBe(holder.pid);
    expect(rootRow?.capabilities.attemptAdopt).toBe(false);
    expect(rootRow?.capabilities.terminateAndAdopt).toBe(true);
    expect(rootRow?.capabilities.fork).toBe(false);

    const singleAsync = await discoverAntigravityOneAsync(m, ROOT_ID);
    expect(singleAsync?.writerRuntime?.pid).toBe(holder.pid);
    expect(singleAsync?.writerRuntime?.kind).toBe('dedicated-cli');

    // Unrelated thread remains none-observed.
    const otherRow = bulk.find((r) => r.threadId === OTHER_ID);
    expect(otherRow?.writerEvidence).toBe('none-observed');
    expect(otherRow?.capabilities.attemptAdopt).toBe(true);

    // Subagent cannot be adopted directly.
    const subRow = bulk.find((r) => r.threadId === CHILD_ID);
    expect(subRow?.origin).toBe('subagent');
    expect(subRow?.capabilities.attemptAdopt).toBe(false);
    expect(subRow?.capabilities.terminateAndAdopt).toBe(false);

    // Negative control 1: read-only FD holder on OTHER_ID is ignored by real lsof!
    const otherDb = join(dataDir, 'conversations', `${OTHER_ID}.db`);
    writeFileSync(otherDb, 'db');
    const roReady = join(root, 'ro-ready');
    await spawnDetachedExternalHolder(harness, agyBin, roReady, [otherDb], {
      readonly: true,
    });
    const otherWithRo = await discoverAntigravityOneAsync(m, OTHER_ID);
    expect(otherWithRo?.writerEvidence).toBe('none-observed');
    expect(otherWithRo?.capabilities.attemptAdopt).toBe(true);

    // Negative control 2: missing lsof fails closed to `unknown` when .db exists!
    const noLsof = await inspectAntigravityThreadWritersAsync(
      m,
      { profile: 'default', dataDir, threadId: OTHER_ID },
      [{ profile: 'default', dataDir }],
      { platform: 'darwin', lsofExecutable: null },
    );
    expect(noLsof.evidence).toBe('unknown');

    // Negative control 3: single PID holding TWO distinct roots -> `shared`, blocks terminateAndAdopt
    // in BOTH bulk discovery AND single-thread exact lookup!
    const SHARED_ROOT_A = '66664444-4444-4444-8444-444444444444';
    const SHARED_ROOT_B = '66665555-5555-4555-8555-555555555555';
    const db2 = createSummariesDb(dataDir);
    insertConversation(db2, { id: SHARED_ROOT_A, workspaceDir: ws });
    insertConversation(db2, { id: SHARED_ROOT_B, workspaceDir: ws });
    db2.close();
    writeTranscript(dataDir, SHARED_ROOT_A);
    writeTranscript(dataDir, SHARED_ROOT_B);
    const dbA = join(dataDir, 'conversations', `${SHARED_ROOT_A}.db`);
    const dbB = join(dataDir, 'conversations', `${SHARED_ROOT_B}.db`);
    writeFileSync(dbA, 'db');
    writeFileSync(dbB, 'db');
    const sharedReady = join(root, 'shared-ready');
    await spawnDetachedExternalHolder(harness, agyBin, sharedReady, [dbA, dbB]);

    const bulkWithShared = await discoverAntigravityAsync(m);
    const sharedBulkRow = bulkWithShared.find((r) => r.threadId === SHARED_ROOT_A);
    expect(sharedBulkRow?.writerEvidence).toBe('observed');
    expect(sharedBulkRow?.writerRuntime?.kind).toBe('shared');
    expect(sharedBulkRow?.capabilities.terminateAndAdopt).toBe(false);

    const sharedSingleRow = await discoverAntigravityOneAsync(m, SHARED_ROOT_A);
    expect(sharedSingleRow?.writerEvidence).toBe('observed');
    expect(sharedSingleRow?.writerRuntime?.kind).toBe('shared');
    expect(sharedSingleRow?.capabilities.terminateAndAdopt).toBe(false);
  });
});
