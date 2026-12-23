import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  antigravityWriterRuntime,
  extractArgvAntigravityClaims,
  inspectAntigravityThreadWriters,
  isDedicatedAntigravityCommand,
  selfEnvConversationKeys,
} from '../src/external/antigravityWriters.ts';
import type { ProcessSnapshot } from '../src/external/processes.ts';
import { buildDirectChildEnv } from '../src/session/directHost.ts';
import {
  createAdoptHarness,
  createSummariesDb,
  insertConversation,
} from './helpers/antigravityAdoptFixture.ts';
import { makeMachine } from './helpers.ts';

const harness = createAdoptHarness();
afterEach(async () => {
  await harness.cleanup();
});

describe('Antigravity writer classification and env isolation', () => {
  test('DirectSessionHost strips all ANTIGRAVITY_* and ambient AGY_CLI_FORCE_FILE_TOKEN_STORAGE while preserving extraEnv', () => {
    const m = makeMachine({ stateDir: '/tmp/sm-state', pluginMode: true });
    const childEnv = buildDirectChildEnv(
      m,
      { CUSTOM_EXPLICIT: 'keep-me' },
      {
        PATH: '/usr/bin:/bin',
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        ANTIGRAVITY_CONVERSATION_ID: '11111111-1111-4111-8111-111111111111',
        ANTIGRAVITY_SOURCE_METADATA:
          '{"rootConversationId":"11111111-1111-4111-8111-111111111111"}',
        ANTIGRAVITY_APP_DATA_DIR: '/Users/user/.gemini/antigravity-cli',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4242',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
        ANTIGRAVITY_FUTURE_KEY: 'strip-any-prefix',
        SAFE_VAR: 'preserved',
      },
    );
    expect(childEnv.SAFE_VAR).toBe('preserved');
    expect(childEnv.CUSTOM_EXPLICIT).toBe('keep-me');
    expect(childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
    for (const key of Object.keys(childEnv)) {
      expect(key.startsWith('ANTIGRAVITY_')).toBe(false);
    }

    // Explicit extraEnv overrides stripped ambient key (used by named file-storage profiles).
    const withExplicitForce = buildDirectChildEnv(
      m,
      { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      { PATH: '/usr/bin:/bin', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' },
    );
    expect(withExplicitForce.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });

  test('argv parsing, bare agy, Cursor/VS Code pty-host truncation, extensionHost, acp exclusion, managed TOCTOU, and self env detection', () => {
    const root = harness.tempDir('stitchmux-agy-classify-');
    const defaultDir = join(root, 'default');
    const workDir = join(root, 'work');
    const db = createSummariesDb(defaultDir);
    const ROOT_ID = 'aaaa1111-1111-4111-8111-111111111111';
    const SUB_ID = 'aaaa2222-2222-4222-8222-222222222222';
    const OTHER_ROOT = 'bbbb1111-1111-4111-8111-111111111111';
    insertConversation(db, { id: ROOT_ID });
    insertConversation(db, { id: SUB_ID, parentId: ROOT_ID, depth: 1 });
    insertConversation(db, { id: OTHER_ROOT });
    db.close();
    mkdirSync(workDir, { recursive: true });

    const profiles = [
      { profile: 'default', dataDir: realpathSync(defaultDir) },
      { profile: 'work', dataDir: realpathSync(workDir) },
    ];

    // Argv matching: both `=` and space forms, case-insensitive, profile-disambiguated.
    expect(
      extractArgvAntigravityClaims(
        `agy --conversation=${ROOT_ID.toUpperCase()}`,
        profiles,
      ),
    ).toEqual([{ profile: 'default', threadId: ROOT_ID }]);
    expect(
      extractArgvAntigravityClaims(
        `agy --gemini_dir ${realpathSync(root)} --app_data_dir work --conversation ${ROOT_ID}`,
        profiles,
      ),
    ).toEqual([{ profile: 'work', threadId: ROOT_ID }]);

    // Bare `agy` (no flags) and `agy --conversation=...` are dedicated-cli; `agy acp --stdio` is NOT.
    expect(isDedicatedAntigravityCommand('agy', undefined)).toBe(true);
    expect(isDedicatedAntigravityCommand('agy --conversation=abc', undefined)).toBe(true);
    expect(isDedicatedAntigravityCommand('agy acp --stdio', undefined)).toBe(false);

    // Paths with spaces in `--gemini_dir` and `--app_data_dir` (both space and `=` forms).
    const spaceRoot = join(root, 'My Space Root');
    const spaceWork = join(spaceRoot, 'work profile dir');
    mkdirSync(spaceWork, { recursive: true });
    const spaceProfiles = [
      { profile: 'default', dataDir: realpathSync(defaultDir) },
      { profile: 'spaced', dataDir: realpathSync(spaceWork) },
    ];
    expect(
      extractArgvAntigravityClaims(
        `agy --gemini_dir ${realpathSync(spaceRoot)} --app_data_dir work profile dir --conversation ${ROOT_ID}`,
        spaceProfiles,
      ),
    ).toEqual([{ profile: 'spaced', threadId: ROOT_ID }]);
    expect(
      extractArgvAntigravityClaims(
        `agy --gemini_dir=${realpathSync(spaceRoot)} --app_data_dir=work profile dir --conversation=${ROOT_ID}`,
        spaceProfiles,
      ),
    ).toEqual([{ profile: 'spaced', threadId: ROOT_ID }]);
    expect(
      extractArgvAntigravityClaims(
        `agy --conversation ${ROOT_ID} --gemini_dir ${realpathSync(spaceRoot)} --app_data_dir work profile dir   `,
        spaceProfiles,
      ),
    ).toEqual([{ profile: 'spaced', threadId: ROOT_ID }]);
    expect(
      extractArgvAntigravityClaims(
        `agy --app_data_dir --conversation ${ROOT_ID}`,
        spaceProfiles,
      ),
    ).toEqual([{ profile: 'default', threadId: ROOT_ID }]);

    // Cursor.app integrated terminal (`pty-host`) -> dedicated-cli!
    const cursorTerminalRows: ProcessSnapshot[] = [
      {
        pid: 100,
        ppid: 1,
        processGroup: 100,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: '/Applications/Cursor.app/Contents/MacOS/Cursor',
      },
      {
        pid: 110,
        ppid: 100,
        processGroup: 100,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command:
          '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper --type=ptyHost',
      },
      {
        pid: 120,
        ppid: 110,
        processGroup: 120,
        startTime: 'Fri Dec 4 10:00:02 2026',
        command: '/bin/zsh -i',
      },
      {
        pid: 130,
        ppid: 120,
        processGroup: 130,
        startTime: 'Fri Dec 4 10:00:03 2026',
        command: `agy --conversation=${ROOT_ID}`,
      },
    ];
    const inspCursorTerm = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: cursorTerminalRows, selfPid: 9999, env: {} },
    );
    expect(inspCursorTerm.evidence).toBe('observed');
    expect(inspCursorTerm.runtime?.kind).toBe('dedicated-cli');
    expect(inspCursorTerm.runtime?.pid).toBe(130);

    // Direct extensionHost (no pty-host) -> vscode!
    const extensionHostRows: ProcessSnapshot[] = [
      {
        pid: 100,
        ppid: 1,
        processGroup: 100,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: '/Applications/Cursor.app/Contents/MacOS/Cursor',
      },
      {
        pid: 115,
        ppid: 100,
        processGroup: 100,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command:
          '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper --type=extensionHost',
      },
      {
        pid: 135,
        ppid: 115,
        processGroup: 135,
        startTime: 'Fri Dec 4 10:00:03 2026',
        command: `agy --conversation=${ROOT_ID}`,
      },
    ];
    const inspExtHost = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: extensionHostRows, selfPid: 9999, env: {} },
    );
    expect(inspExtHost.runtime?.kind).toBe('vscode');

    // External unmanaged `agy acp --stdio` -> app-server (NOT dedicated-cli)!
    const acpRows: ProcessSnapshot[] = [
      {
        pid: 140,
        ppid: 1,
        processGroup: 140,
        startTime: 'Fri Dec 4 10:00:03 2026',
        command: `agy acp --stdio --conversation=${ROOT_ID}`,
      },
    ];
    const inspAcp = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: acpRows, selfPid: 9999, env: {} },
    );
    expect(inspAcp.runtime?.kind).toBe('app-server');

    // Antigravity.app desktop ancestry -> `desktop`!
    const desktopRows: ProcessSnapshot[] = [
      {
        pid: 150,
        ppid: 1,
        processGroup: 150,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      },
      {
        pid: 151,
        ppid: 150,
        processGroup: 150,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command: `agy --conversation=${ROOT_ID}`,
      },
    ];
    const inspDesktop = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: desktopRows, selfPid: 9999, env: {} },
    );
    expect(inspDesktop.evidence).toBe('observed');
    expect(inspDesktop.runtime?.kind).toBe('desktop');

    // Process-ancestry `self` WITHOUT ANTIGRAVITY_CONVERSATION_ID env!
    const selfAncestryRows: ProcessSnapshot[] = [
      {
        pid: 160,
        ppid: 1,
        processGroup: 160,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: `agy --conversation=${ROOT_ID}`,
      },
      {
        pid: 161,
        ppid: 160,
        processGroup: 161,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command: 'stitchmux adopt',
      },
    ];
    const inspSelfAncestry = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: selfAncestryRows, selfPid: 161, env: {} },
    );
    expect(inspSelfAncestry.evidence).toBe('observed');
    expect(inspSelfAncestry.runtime?.kind).toBe('self');
    expect(inspSelfAncestry.runtime?.pid).toBe(160);

    // StitchMux-managed `_run` (even through StitchKit's owner-loss guard) -> observed/managed,
    // while an external `agy` under a non-StitchMux `--stitchkit-owner-loss-guard-v1` wrapper stays dedicated-cli!
    const managedRows: ProcessSnapshot[] = [
      {
        pid: 200,
        ppid: 1,
        processGroup: 200,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: 'stitchmux _run agent-a',
      },
      {
        pid: 202,
        ppid: 200,
        processGroup: 200,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command:
          'bun /opt/stitchkit/run.js --stitchkit-owner-loss-guard-v1 group agy acp --stdio',
      },
      {
        pid: 201,
        ppid: 202,
        processGroup: 200,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command: `agy acp --stdio --conversation=${ROOT_ID}`,
      },
    ];
    const inspManaged = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: managedRows, selfPid: 9999, env: {} },
    );
    expect(inspManaged.evidence).toBe('observed');
    expect(inspManaged.runtime?.kind).toBe('managed');

    const guardedExternalRows: ProcessSnapshot[] = [
      {
        pid: 210,
        ppid: 1,
        processGroup: 210,
        startTime: 'Fri Dec 4 10:00:00 2026',
        command: 'bun /opt/devkit/run.js --stitchkit-owner-loss-guard-v1 group agy',
      },
      {
        pid: 211,
        ppid: 210,
        processGroup: 210,
        startTime: 'Fri Dec 4 10:00:01 2026',
        command: `agy --conversation=${ROOT_ID}`,
      },
    ];
    const inspGuardedExternal = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: guardedExternalRows, selfPid: 9999, env: {} },
    );
    expect(inspGuardedExternal.evidence).toBe('observed');
    expect(inspGuardedExternal.runtime?.kind).toBe('dedicated-cli');

    // Self detection via ANTIGRAVITY_CONVERSATION_ID (subagent collapsed to root!) and ANTIGRAVITY_SOURCE_METADATA.
    const selfKeysFromSub = selfEnvConversationKeys(
      { ANTIGRAVITY_CONVERSATION_ID: SUB_ID },
      profiles,
    );
    expect(selfKeysFromSub.has(`default\0${ROOT_ID}`)).toBe(true);
    const selfKeysFromMeta = selfEnvConversationKeys(
      { ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ rootConversationId: OTHER_ROOT }) },
      profiles,
    );
    expect(selfKeysFromMeta.has(`default\0${OTHER_ROOT}`)).toBe(true);
    // Malformed JSON does not crash.
    expect(
      selfEnvConversationKeys({ ANTIGRAVITY_SOURCE_METADATA: '{bad-json' }, profiles)
        .size,
    ).toBe(0);

    // Self runtime blocks takeover even when no PID is matched in ps.
    const inspSelfEnv = inspectAntigravityThreadWriters(
      { antigravityBin: undefined },
      { profile: 'default', dataDir: defaultDir, threadId: ROOT_ID },
      profiles,
      { rows: [], selfPid: 9999, env: { ANTIGRAVITY_CONVERSATION_ID: SUB_ID } },
    );
    expect(inspSelfEnv.evidence).toBe('observed');
    expect(inspSelfEnv.runtime?.kind).toBe('self');

    // Single PID holding root + subagent stays dedicated-cli; holding 2 roots becomes shared!
    expect(
      antigravityWriterRuntime({
        evidence: 'observed',
        holders: [
          {
            pid: 130,
            command: `agy --conversation=${ROOT_ID}`,
            startTime: 't1',
            processGroup: 130,
          },
        ],
        rows: cursorTerminalRows,
        holderRootCounts: new Map([[130, 1]]),
        selfPid: 9999,
        selfEnvMatched: false,
        fdProbeOk: true,
        antigravityBin: undefined,
      })?.kind,
    ).toBe('dedicated-cli');
    expect(
      antigravityWriterRuntime({
        evidence: 'observed',
        holders: [
          {
            pid: 130,
            command: `agy --conversation=${ROOT_ID}`,
            startTime: 't1',
            processGroup: 130,
          },
        ],
        rows: cursorTerminalRows,
        holderRootCounts: new Map([[130, 2]]),
        selfPid: 9999,
        selfEnvMatched: false,
        fdProbeOk: true,
        antigravityBin: undefined,
      })?.kind,
    ).toBe('shared');
  });
});
