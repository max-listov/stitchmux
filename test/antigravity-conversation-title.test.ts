import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAntigravityConversation } from '../src/agent/antigravity/conversationLookup.ts';
import {
  antigravitySummariesDbPath,
  listAntigravityConversations,
} from '../src/agent/antigravity/subagentDb.ts';
import { servicePrincipal } from '../src/chat/identity.ts';
import { discoverExternalControl } from '../src/control/adopt.ts';
import {
  discoverAntigravity,
  discoverAntigravityOne,
} from '../src/external/antigravity.ts';
import { makeApiTestEnv, makeExternal } from './helpers/antigravityAdoptApiFixture.ts';
import {
  createSummariesDb,
  insertConversation,
  writeTranscript,
} from './helpers/antigravityAdoptFixture.ts';
import { makeMachine } from './helpers.ts';

const NAMED = '01605f4b-1111-4111-8111-111111111111';
const UNNAMED = '236b711e-2222-4222-8222-222222222222';

/** The `conversation_summaries` table as Antigravity 1.x writes it (columns this read touches). */
function antigravityStore(dataDir: string): Database {
  const db = new Database(antigravitySummariesDbPath(dataDir), { create: true });
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
      last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "", source text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT false, killed numeric NOT NULL DEFAULT false,
      PRIMARY KEY (conversation_id)
    );
  `);
  const insert = db.query(
    'INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris) VALUES (?1, ?2, ?3, ?4)',
  );
  insert.run(NAMED, '  Monet Wallet\n Control Error ', '2026-12-11 10:00:00+00:00', '');
  insert.run(UNNAMED, '', '2026-12-11 09:00:00+00:00', '');
  return db;
}

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'agy-title-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Antigravity conversation titles', () => {
  test('the store title is read as one line; an empty title is no title', () => {
    withDir((dir) => {
      antigravityStore(dir).close();
      const rows = listAntigravityConversations(antigravitySummariesDbPath(dir));
      expect(rows.map((row) => [row.conversationId, row.title])).toEqual([
        [NAMED, 'Monet Wallet Control Error'],
        [UNNAMED, null],
      ]);
      expect(getAntigravityConversation(dir, NAMED)?.title).toBe(
        'Monet Wallet Control Error',
      );
    });
  });

  test('a store without the title column still lists its conversations', () => {
    withDir((dir) => {
      const db = createSummariesDb(dir);
      insertConversation(db, { id: NAMED });
      db.close();
      const rows = listAntigravityConversations(antigravitySummariesDbPath(dir));
      expect(rows.map((row) => [row.conversationId, row.title])).toEqual([[NAMED, null]]);
      expect(getAntigravityConversation(dir, NAMED)?.title).toBeNull();
    });
  });

  test('discovery reads the title from the store into the external session', () => {
    withDir((dir) => {
      writeFileSync(join(dir, 'installation_id'), 'test-default\n');
      antigravityStore(dir).close();
      writeTranscript(dir, NAMED, 'named');
      writeTranscript(dir, UNNAMED, 'unnamed');
      const m = makeMachine({
        stateDir: join(dir, 'state'),
        rcPrefix: 'host-a',
        antigravityDataDir: dir,
      });
      const byId = new Map(discoverAntigravity(m).map((row) => [row.threadId, row]));
      expect(byId.get(NAMED)?.title).toBe('Monet Wallet Control Error');
      expect(byId.get(UNNAMED)).toBeDefined();
      expect(byId.get(UNNAMED)?.title).toBeUndefined();
      expect(discoverAntigravityOne(m, NAMED)?.title).toBe('Monet Wallet Control Error');
    });
  });

  test('external.discover carries the title, and null where the provider gave none', async () => {
    const env = makeApiTestEnv();
    try {
      const rows = [
        makeExternal({
          threadId: NAMED,
          dir: env.allowedDir,
          title: 'Monet Wallet Control Error',
        }),
        makeExternal({ threadId: UNNAMED, dir: env.allowedDir }),
      ];
      const result = await discoverExternalControl(
        env.m,
        { provider: 'antigravity' },
        servicePrincipal('host-a', 'local'),
        undefined,
        { discoverAntigravity: async () => rows },
      );
      // The order of the rows is not what this claims, and two rows made in the same millisecond
      // have none: compared by thread.
      expect(new Map(result.sessions.map((row) => [row.threadId, row.title]))).toEqual(
        new Map([
          [NAMED, 'Monet Wallet Control Error'],
          [UNNAMED, null],
        ]),
      );
    } finally {
      env.cleanup();
    }
  });
});
