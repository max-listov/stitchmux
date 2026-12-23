import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withReadOnlySqlite } from '../../util/sqliteReadOnly.ts';
import { antigravityManagedPath } from './managedPath.ts';
import { ANTIGRAVITY_UUID_RE } from './subagentDb.ts';

// Field numbers from Antigravity's TrajectoryMetadata proto in `trajectory_metadata_blob`.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;

const CONVERSATION_SUFFIXES = [
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.meta',
] as const;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/** Extract length-delimited (wire type 2) protobuf fields; skips varints and fixed fields. */
function protoFields(bytes: Uint8Array): readonly (readonly [number, Uint8Array])[] {
  const fields: (readonly [number, Uint8Array])[] = [];
  let offset = 0;
  const readVarint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error('Truncated varint');
      if (shift < 56) value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error('Overlong varint');
  };
  while (offset < bytes.length) {
    const key = readVarint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) {
      readVarint();
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) throw new Error('Truncated fixed64 field');
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) throw new Error('Truncated fixed32 field');
      offset += 4;
    } else if (wire === 2) {
      const length = readVarint();
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) {
        throw new Error('Truncated length-delimited field');
      }
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
  }
  return fields;
}

interface TrajectoryOwnership {
  readonly sessionId: string | undefined;
  readonly workspaceUris: readonly string[];
}

function decodeTrajectoryOwnership(blob: Uint8Array): TrajectoryOwnership | null {
  try {
    let sessionId: string | undefined;
    const workspaceUris: string[] = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return null;
  }
}

function canonicalPathKey(target: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(target);
  } catch {
    resolved = resolve(target);
  }
  return sep === '\\' ? resolved.toLowerCase() : resolved;
}

function readDatabaseWorkspacePaths(
  dataDir: string,
  sessionId: string,
): readonly string[] | null {
  const dbPath = antigravityManagedPath(
    dataDir,
    ['conversations', `${sessionId}.db`],
    'file',
  );
  if (dbPath === null) return null;
  try {
    const metadata = withReadOnlySqlite(
      dbPath,
      (db) => {
        const rows = db
          .query<{ data: Uint8Array | null }, [number]>(
            'SELECT CASE WHEN length(data) <= ?1 THEN data END AS data FROM trajectory_metadata_blob LIMIT 2',
          )
          .all(MAX_METADATA_BLOB_BYTES);
        if (rows.length !== 1) return null;
        const data = rows[0]?.data;
        if (!(data instanceof Uint8Array)) return null;
        return decodeTrajectoryOwnership(data);
      },
      { busyTimeoutMs: 100 },
    );
    if (
      metadata === null ||
      metadata.workspaceUris.length === 0 ||
      (metadata.sessionId !== undefined && metadata.sessionId.toLowerCase() !== sessionId)
    ) {
      return null;
    }
    return metadata.workspaceUris.map((uri) => fileURLToPath(uri));
  } catch {
    return null;
  }
}

function removeVerifiedSessionArtifacts(dataDir: string, sessionId: string): void {
  for (const suffix of CONVERSATION_SUFFIXES) {
    const filePath = antigravityManagedPath(
      dataDir,
      ['conversations', `${sessionId}${suffix}`],
      'file',
    );
    if (filePath !== null) {
      rmSync(filePath, { force: true });
    }
  }
  const brainDir = antigravityManagedPath(dataDir, ['brain', sessionId], 'directory');
  if (brainDir !== null) {
    rmSync(brainDir, { recursive: true, force: true });
  }
  const annotationFile = antigravityManagedPath(
    dataDir,
    ['annotations', `${sessionId}.pbtxt`],
    'file',
  );
  if (annotationFile !== null) {
    rmSync(annotationFile, { force: true });
  }
}

/**
 * Snapshot existing `conversations/*.db` filenames under an Antigravity profile directory before
 * starting an ephemeral metadata probe so cleanup inspects only newly created databases.
 */
export function snapshotAntigravityConversationDbs(dataDir: string): Set<string> {
  const conversationsDir = antigravityManagedPath(
    dataDir,
    ['conversations'],
    'directory',
  );
  if (conversationsDir === null) return new Set<string>();
  try {
    const dbs = new Set<string>();
    for (const entry of readdirSync(conversationsDir)) {
      if (entry.endsWith('.db')) dbs.add(entry);
    }
    return dbs;
  } catch {
    return new Set<string>();
  }
}

export interface CleanupAntigravityProbeSessionsInput {
  readonly dataDir: string;
  readonly canonicalCwd: string;
  readonly preExistingDbs: ReadonlySet<string>;
}

/**
 * Remove ephemeral ACP probe conversations created during a host model catalog probe.
 *
 * Strictly scans only `.db` files absent from `preExistingDbs`, reads each DB read-only via
 * `withReadOnlySqlite` + `antigravityManagedPath`, and removes `.db`/sidecars/`brain/<id>`/
 * `annotations/<id>.pbtxt` ONLY when `trajectory_metadata_blob` declares a non-empty
 * `workspace_uris` list whose EVERY URI canonicalizes to `canonicalCwd`.
 *
 * Call BEFORE deleting the temporary probe workspace directory so symlink resolution (such as
 * `/var` -> `/private/var` on macOS) stays exact.
 */
export function cleanupAntigravityProbeSessions(
  input: CleanupAntigravityProbeSessionsInput,
): string[] {
  const conversationsDir = antigravityManagedPath(
    input.dataDir,
    ['conversations'],
    'directory',
  );
  if (conversationsDir === null) return [];
  let entries: string[];
  try {
    entries = readdirSync(conversationsDir);
  } catch {
    return [];
  }
  const targetKey = canonicalPathKey(input.canonicalCwd);
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.db') || input.preExistingDbs.has(entry)) continue;
    const sessionId = entry.slice(0, -3);
    if (!ANTIGRAVITY_UUID_RE.test(sessionId)) continue;
    try {
      const workspacePaths = readDatabaseWorkspacePaths(input.dataDir, sessionId);
      if (workspacePaths === null || workspacePaths.length === 0) continue;
      if (
        !workspacePaths.every(
          (workspacePath) => canonicalPathKey(workspacePath) === targetKey,
        )
      ) {
        continue;
      }
      removeVerifiedSessionArtifacts(input.dataDir, sessionId);
      removed.push(sessionId);
    } catch {
      // Fail-soft per conversation: leave ambiguous or locked databases untouched.
    }
  }
  return removed;
}
