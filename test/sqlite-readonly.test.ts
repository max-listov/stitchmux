import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadOnlySqliteOpenError, withReadOnlySqlite } from '../src/util/sqliteReadOnly.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-sqlite-ro-test-'));
  tempDirs.push(dir);
  return dir;
}

test('reads a cold WAL database with missing -shm without mutating mtime or creating sidecars', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'cold-wal.db');
  const db = new Database(dbPath, { create: true });
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);');
  db.query("INSERT INTO items (id, val) VALUES (1, 'alpha'), (2, 'beta')").run();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  // Remove sidecars to reproduce cold WAL files left without -shm/-wal.
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${dbPath}${suffix}`)) unlinkSync(`${dbPath}${suffix}`);
  }
  const past = new Date(Date.now() - 60_000);
  utimesSync(dbPath, past, past);
  const beforeDbMtime = statSync(dbPath).mtimeMs;
  const beforeDirMtime = statSync(dir).mtimeMs;

  const rows = withReadOnlySqlite(dbPath, (ro) =>
    ro.query('SELECT id, val FROM items ORDER BY id').all(),
  );
  expect(rows).toEqual([
    { id: 1, val: 'alpha' },
    { id: 2, val: 'beta' },
  ]);
  expect(statSync(dbPath).mtimeMs).toBe(beforeDbMtime);
  expect(statSync(dir).mtimeMs).toBe(beforeDirMtime);
  expect(existsSync(`${dbPath}-shm`)).toBe(false);
  expect(existsSync(`${dbPath}-wal`)).toBe(false);
});

test('reads an active WAL database with uncheckpointed -wal and missing -shm without mutating live files', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'active-wal.db');
  const db = new Database(dbPath, { create: true });
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);',
  );
  db.query("INSERT INTO items (id, val) VALUES (1, 'base')").run();
  db.exec('PRAGMA wal_checkpoint(FULL);');
  db.query("INSERT INTO items (id, val) VALUES (2, 'in-wal-only')").run();

  // Copy db + wal to a fresh dir without -shm while writer keeps WAL uncheckpointed.
  const isolated = makeTempDir();
  const copyDb = join(isolated, 'live.db');
  copyFileSync(dbPath, copyDb);
  copyFileSync(`${dbPath}-wal`, `${copyDb}-wal`);
  db.close();

  const past = new Date(Date.now() - 60_000);
  utimesSync(copyDb, past, past);
  utimesSync(`${copyDb}-wal`, past, past);
  const dbBefore = statSync(copyDb).mtimeMs;
  const walBefore = statSync(`${copyDb}-wal`).mtimeMs;
  const dirBefore = statSync(isolated).mtimeMs;

  const rows = withReadOnlySqlite(copyDb, (ro) =>
    ro.query('SELECT id, val FROM items ORDER BY id').all(),
  );
  expect(rows).toEqual([
    { id: 1, val: 'base' },
    { id: 2, val: 'in-wal-only' },
  ]);
  expect(statSync(copyDb).mtimeMs).toBe(dbBefore);
  expect(statSync(`${copyDb}-wal`).mtimeMs).toBe(walBefore);
  expect(statSync(isolated).mtimeMs).toBe(dirBefore);
  expect(existsSync(`${copyDb}-shm`)).toBe(false);
});

test('refuses symlinks and missing files with typed ReadOnlySqliteOpenError', () => {
  const dir = makeTempDir();
  const realDb = join(dir, 'real.db');
  const db = new Database(realDb, { create: true });
  db.exec('CREATE TABLE t (x INT);');
  db.close();
  const linkDb = join(dir, 'link.db');
  symlinkSync(realDb, linkDb);

  let linkErr: unknown;
  try {
    withReadOnlySqlite(linkDb, () => 1);
  } catch (e) {
    linkErr = e;
  }
  expect(linkErr).toBeInstanceOf(ReadOnlySqliteOpenError);
  expect((linkErr as ReadOnlySqliteOpenError).code).toBe('symlink');

  let missingErr: unknown;
  try {
    withReadOnlySqlite(join(dir, 'nope.db'), () => 1);
  } catch (e) {
    missingErr = e;
  }
  expect(missingErr).toBeInstanceOf(ReadOnlySqliteOpenError);
  expect((missingErr as ReadOnlySqliteOpenError).code).toBe('missing');
});

test('propagates callback query errors instead of swallowing them in open fallback', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'ok.db');
  const db = new Database(dbPath, { create: true });
  db.exec('CREATE TABLE t (x INT);');
  db.close();

  expect(() =>
    withReadOnlySqlite(dbPath, (ro) => ro.query('SELECT * FROM nonexistent_table').all()),
  ).toThrow();
});

test('classifies corrupt files as code=corrupt and reads 0o400 active WAL databases cleanly', () => {
  const dir = makeTempDir();
  const corruptPath = join(dir, 'not-a-db.db');
  writeFileSync(corruptPath, 'definitely not a sqlite database payload');
  let corruptErr: unknown;
  try {
    withReadOnlySqlite(corruptPath, () => 1);
  } catch (e) {
    corruptErr = e;
  }
  expect(corruptErr).toBeInstanceOf(ReadOnlySqliteOpenError);
  expect((corruptErr as ReadOnlySqliteOpenError).code).toBe('corrupt');

  // Read-only 0o400 active WAL DB with uncheckpointed -wal and no -shm must still open cleanly.
  const srcDb = join(dir, 'src.db');
  const db = new Database(srcDb, { create: true });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT);');
  db.query("INSERT INTO t (v) VALUES ('one')").run();
  db.exec('PRAGMA wal_checkpoint(FULL);');
  db.query("INSERT INTO t (v) VALUES ('wal-only')").run();

  const roDir = makeTempDir();
  const roDb = join(roDir, 'locked.db');
  copyFileSync(srcDb, roDb);
  copyFileSync(`${srcDb}-wal`, `${roDb}-wal`);
  db.close();

  chmodSync(roDb, 0o400);
  chmodSync(`${roDb}-wal`, 0o400);
  try {
    const rows = withReadOnlySqlite(roDb, (ro) => ro.query('SELECT v FROM t ORDER BY v').all());
    expect(rows).toEqual([{ v: 'one' }, { v: 'wal-only' }]);
    expect(existsSync(`${roDb}-shm`)).toBe(false);
  } finally {
    chmodSync(roDb, 0o600);
    chmodSync(`${roDb}-wal`, 0o600);
  }
});
