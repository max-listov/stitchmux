import { Database, type DatabaseOptions, constants as sqliteConstants } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  constants as fsConstants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { errnoCode } from './errno.ts';

/** Maximum `.db` size eligible for zero-write in-memory WAL header downgrade when URI open fails. */
const MAX_IN_MEMORY_DB_BYTES = 64 * 1024 * 1024;
/** Maximum combined `.db` + `.db-wal` size eligible for a private temporary snapshot copy. */
const MAX_TEMP_COPY_BYTES = 128 * 1024 * 1024;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

export interface ReadOnlySqliteOptions {
  busyTimeoutMs?: number;
  /** Internal/test override for the in-memory cold-WAL fallback ceiling (defaults to 64 MiB). */
  maxInMemoryBytes?: number;
  /** Internal/test override for the temporary active-WAL snapshot copy ceiling (defaults to 128 MiB). */
  maxTempCopyBytes?: number;
}

export type ReadOnlySqliteFailureCode =
  | 'missing'
  | 'symlink'
  | 'not-file'
  | 'permission-denied'
  | 'corrupt'
  | 'unreadable'
  | 'too-large';

export class ReadOnlySqliteOpenError extends Error {
  readonly code: ReadOnlySqliteFailureCode;
  constructor(code: ReadOnlySqliteFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReadOnlySqliteOpenError';
    this.code = code;
  }
}

/** The tables a foreign database has: what is not there is not asked for. */
export function tableNames(db: Database): Set<string> {
  return new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
}

function isCanOpenOrReadOnly(error: unknown): boolean {
  const code = errnoCode(error);
  return (
    code === 'SQLITE_CANTOPEN' ||
    code === 'SQLITE_READONLY' ||
    (code !== undefined &&
      (code.startsWith('SQLITE_CANTOPEN_') || code.startsWith('SQLITE_READONLY_')))
  );
}

function isCorruptSqliteError(error: unknown): boolean {
  const code = errnoCode(error);
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    msg.includes('sqlite_corrupt') ||
    msg.includes('sqlite_notadb') ||
    msg.includes('file is not a database') ||
    msg.includes('database disk image is malformed')
  );
}

function buildImmutableReadOnlyUri(filePath: string): string {
  return `${pathToFileURL(resolve(filePath)).href}?mode=ro&immutable=1`;
}

function inspectFileNoFollow(filePath: string): { size: number } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ReadOnlySqliteOpenError(
        'missing',
        'SQLite database file does not exist',
        {
          cause: error,
        },
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ReadOnlySqliteOpenError(
        'permission-denied',
        'SQLite database is not readable',
        {
          cause: error,
        },
      );
    }
    throw new ReadOnlySqliteOpenError('unreadable', 'Cannot inspect SQLite database', {
      cause: error,
    });
  }
  if (stat.isSymbolicLink()) {
    throw new ReadOnlySqliteOpenError(
      'symlink',
      'Refusing to open symbolic link as SQLite DB',
    );
  }
  if (!stat.isFile()) {
    throw new ReadOnlySqliteOpenError(
      'not-file',
      'Refusing to open non-regular SQLite path',
    );
  }
  return { size: stat.size };
}

function inspectOptionalSidecar(
  sidecarPath: string,
  label: string,
): { exists: boolean; size: number } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(sidecarPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false, size: 0 };
    throw new ReadOnlySqliteOpenError(
      'unreadable',
      `Cannot inspect SQLite ${label} sidecar`,
      {
        cause: error,
      },
    );
  }
  if (stat.isSymbolicLink()) {
    throw new ReadOnlySqliteOpenError(
      'symlink',
      `Refusing to read symbolic link SQLite ${label}`,
    );
  }
  if (!stat.isFile()) {
    throw new ReadOnlySqliteOpenError(
      'not-file',
      `Refusing to read non-regular SQLite ${label} sidecar`,
    );
  }
  return { exists: true, size: stat.size };
}

function readSqliteHeaderMode(dbPath: string, dbSize: number): { walMode: boolean } {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(dbPath, flags);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ELOOP') {
      throw new ReadOnlySqliteOpenError(
        'symlink',
        'Refusing to open symbolic link as SQLite DB',
        {
          cause: error,
        },
      );
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ReadOnlySqliteOpenError(
        'missing',
        'SQLite database file does not exist',
        {
          cause: error,
        },
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ReadOnlySqliteOpenError(
        'permission-denied',
        'SQLite database is not readable',
        {
          cause: error,
        },
      );
    }
    throw new ReadOnlySqliteOpenError(
      'unreadable',
      'Cannot read SQLite database header',
      {
        cause: error,
      },
    );
  }
  try {
    if (dbSize === 0) return { walMode: false };
    const header = Buffer.alloc(20);
    const bytesRead = readSync(fd, header, 0, 20, 0);
    if (bytesRead < 20 || !header.subarray(0, 16).equals(SQLITE_MAGIC)) {
      throw new ReadOnlySqliteOpenError(
        'corrupt',
        'File does not carry a valid SQLite header',
      );
    }
    return { walMode: header[18] === 2 && header[19] === 2 };
  } finally {
    closeSync(fd);
  }
}

interface ResolvedReadOnlyLimits {
  busyTimeoutMs: number;
  maxInMemoryBytes: number;
  maxTempCopyBytes: number;
}

function resolveLimits(options: ReadOnlySqliteOptions): ResolvedReadOnlyLimits {
  return {
    busyTimeoutMs: options.busyTimeoutMs ?? 1000,
    maxInMemoryBytes: options.maxInMemoryBytes ?? MAX_IN_MEMORY_DB_BYTES,
    maxTempCopyBytes: options.maxTempCopyBytes ?? MAX_TEMP_COPY_BYTES,
  };
}

function openAndProbe(
  target: string,
  options: number | DatabaseOptions,
  busyTimeoutMs: number,
): Database {
  const db = new Database(target, options);
  try {
    db.exec(`PRAGMA query_only = ON; PRAGMA busy_timeout = ${busyTimeoutMs};`);
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function openColdWalInMemory(
  dbPath: string,
  dbSize: number,
  maxInMemoryBytes: number,
): Database {
  if (dbSize > maxInMemoryBytes) {
    throw new ReadOnlySqliteOpenError(
      'too-large',
      'Cold WAL database exceeds in-memory read limit',
    );
  }
  const bytes = Buffer.from(readFileSync(dbPath));
  // Patch SQLite header bytes 18..19 (file format write/read version) from 2 (WAL) to 1 (legacy)
  // in memory only; valid strictly when no non-empty `-wal` sidecar exists.
  if (bytes.length >= 20 && bytes[18] === 2 && bytes[19] === 2) {
    bytes[18] = 1;
    bytes[19] = 1;
  }
  const db = Database.deserialize(bytes, { readonly: true });
  try {
    db.exec('PRAGMA query_only = ON;');
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function openColdWalReadOnly(
  dbPath: string,
  dbSize: number,
  limits: ResolvedReadOnlyLimits,
): Database {
  // Pass SQLITE_OPEN_URI explicitly: Linux Bun builds omit compile-time SQLITE_USE_URI=1 so
  // `{ readonly: true }` treats `file:...?immutable=1` as a literal path and fails with CANTOPEN.
  const uri = buildImmutableReadOnlyUri(dbPath);
  const uriFlags = sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI;
  try {
    return openAndProbe(uri, uriFlags, limits.busyTimeoutMs);
  } catch (error) {
    if (isCorruptSqliteError(error)) {
      throw new ReadOnlySqliteOpenError('corrupt', 'SQLite database is corrupt', {
        cause: error,
      });
    }
    try {
      return openColdWalInMemory(dbPath, dbSize, limits.maxInMemoryBytes);
    } catch (fallbackError) {
      if (fallbackError instanceof ReadOnlySqliteOpenError) throw fallbackError;
      if (isCorruptSqliteError(fallbackError)) {
        throw new ReadOnlySqliteOpenError('corrupt', 'SQLite database is corrupt', {
          cause: fallbackError,
        });
      }
      throw new ReadOnlySqliteOpenError(
        'unreadable',
        'Failed to read cold WAL SQLite database',
        {
          cause: fallbackError,
        },
      );
    }
  }
}

interface OpenedReadOnlyHandle {
  db: Database;
  cleanup: () => void;
}

function openTempWalSnapshot(
  dbPath: string,
  dbSize: number,
  walSize: number,
  limits: ResolvedReadOnlyLimits,
): OpenedReadOnlyHandle {
  if (dbSize + walSize > limits.maxTempCopyBytes) {
    throw new ReadOnlySqliteOpenError(
      'too-large',
      'Active WAL database exceeds snapshot copy limit',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-sqlite-ro-'));
  chmodSync(dir, 0o700);
  try {
    const base = basename(dbPath);
    const copiedDb = join(dir, base);
    copyFileSync(dbPath, copiedDb);
    chmodSync(copiedDb, 0o600);
    try {
      copyFileSync(`${dbPath}-wal`, `${copiedDb}-wal`);
      chmodSync(`${copiedDb}-wal`, 0o600);
    } catch (error) {
      // Live writer checkpointed and unlinked `-wal` between stat and copy; read cold DB instead.
      if (errnoCode(error) === 'ENOENT') {
        rmSync(dir, { recursive: true, force: true });
        const coldDb = openColdWalReadOnly(dbPath, dbSize, limits);
        return { db: coldDb, cleanup: () => coldDb.close() };
      }
      throw error;
    }
    const db = openAndProbe(copiedDb, { create: false }, limits.busyTimeoutMs);
    return {
      db,
      cleanup: () => {
        try {
          db.close();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    if (error instanceof ReadOnlySqliteOpenError) throw error;
    if (isCorruptSqliteError(error)) {
      throw new ReadOnlySqliteOpenError('corrupt', 'SQLite database is corrupt', {
        cause: error,
      });
    }
    throw new ReadOnlySqliteOpenError(
      'unreadable',
      'Failed to open active WAL snapshot copy',
      {
        cause: error,
      },
    );
  }
}

function openReadOnlyHandle(
  dbPath: string,
  limits: ResolvedReadOnlyLimits,
): OpenedReadOnlyHandle {
  const { size: dbSize } = inspectFileNoFollow(dbPath);
  const wal = inspectOptionalSidecar(`${dbPath}-wal`, 'WAL');
  const shm = inspectOptionalSidecar(`${dbPath}-shm`, 'SHM');
  const { walMode } = readSqliteHeaderMode(dbPath, dbSize);

  // In WAL mode with missing `-shm`, opening the live path directly causes SQLite to create
  // a `-shm` sidecar inside a writable provider directory (mutating directory mtime and leaving
  // sidecars behind). Route straight to a zero-mutation path before touching the live DB.
  if (walMode && !shm.exists) {
    if (wal.exists && wal.size > 0) {
      return openTempWalSnapshot(dbPath, dbSize, wal.size, limits);
    }
    const coldDb = openColdWalReadOnly(dbPath, dbSize, limits);
    return { db: coldDb, cleanup: () => coldDb.close() };
  }

  try {
    const db = openAndProbe(dbPath, { readonly: true }, limits.busyTimeoutMs);
    return { db, cleanup: () => db.close() };
  } catch (error) {
    if (isCorruptSqliteError(error)) {
      throw new ReadOnlySqliteOpenError('corrupt', 'SQLite database is corrupt', {
        cause: error,
      });
    }
    if (!isCanOpenOrReadOnly(error)) {
      throw new ReadOnlySqliteOpenError(
        'unreadable',
        'Failed to open SQLite database read-only',
        {
          cause: error,
        },
      );
    }
    if (wal.exists && wal.size > 0) {
      return openTempWalSnapshot(dbPath, dbSize, wal.size, limits);
    }
    const coldDb = openColdWalReadOnly(dbPath, dbSize, limits);
    return { db: coldDb, cleanup: () => coldDb.close() };
  }
}

/**
 * Open a foreign SQLite database strictly read-only without mutating `.db`, `-wal`, missing
 * sidecars, or parent directory mtime. Callback query errors propagate outside open fallback.
 */
export function withReadOnlySqlite<T>(
  dbPath: string,
  fn: (db: Database) => T,
  options: ReadOnlySqliteOptions = {},
): T {
  const handle = openReadOnlyHandle(dbPath, resolveLimits(options));
  try {
    return fn(handle.db);
  } finally {
    handle.cleanup();
  }
}

/** Async variant of `withReadOnlySqlite` allowing cooperative event-loop yields between pages. */
export async function withReadOnlySqliteAsync<T>(
  dbPath: string,
  fn: (db: Database) => Promise<T>,
  options: ReadOnlySqliteOptions = {},
): Promise<T> {
  const handle = openReadOnlyHandle(dbPath, resolveLimits(options));
  try {
    return await fn(handle.db);
  } finally {
    handle.cleanup();
  }
}
