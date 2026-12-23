import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';
import { UsageStore } from '../src/usage/store.ts';
import {
  ANTIGRAVITY_MODEL_IDS,
  decodeProtoFields,
  normalizeAntigravityRateModel,
  rememberModel,
} from '../src/usage/summary/antigravityProto.ts';
import { scanAntigravityDb } from '../src/usage/summary/antigravityScanner.ts';
import { scanClaudeFile } from '../src/usage/summary/claudeScanner.ts';
import { scanCodexFile } from '../src/usage/summary/codexScanner.ts';
import { scanCustomLedgerDb } from '../src/usage/summary/customScanner.ts';
import {
  scanOpenCodeDb,
  scanOpenCodeLegacyFile,
} from '../src/usage/summary/opencodeScanner.ts';
import { iterateStreamLines } from '../src/util/readLines.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stitchmux-usage-scanners-'));
  tempDirs.push(dir);
  return dir;
}

// Minimal protobuf encoder helpers for deterministic Antigravity fixture construction.
function encodeVarint(value: bigint | number): Uint8Array {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return new Uint8Array(out);
}
function pbVarint(field: number, value: bigint | number): Uint8Array {
  const tag = encodeVarint((field << 3) | 0);
  const val = encodeVarint(value);
  return Buffer.concat([tag, val]);
}
function pbBytes(field: number, data: Uint8Array | string): Uint8Array {
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const tag = encodeVarint((field << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}
function pbTimestamp(epochMs: number): Uint8Array {
  const sec = Math.floor(epochMs / 1000);
  const nanos = (epochMs % 1000) * 1_000_000;
  return Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]);
}

test('claude scanner handles 1h cache subset, speed, advisor_message, streaming dedupe, and <synthetic>', async () => {
  const dir = makeTempDir();
  const file = join(dir, 'sess-1.jsonl');
  const lines = [
    // Early streaming chunk with lower output_tokens
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:00:00.000Z',
      sessionId: 'sess-claude-1',
      requestId: 'req-1',
      message: {
        id: 'msg-1',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 1000,
          cache_creation: {
            ephemeral_5m_input_tokens: 200,
            ephemeral_1h_input_tokens: 800,
          },
          output_tokens: 12,
          speed: 'fast',
        },
      },
    }),
    // Final streaming chunk sharing message.id + requestId: must merge max output_tokens & costUSD
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:00:02.000Z',
      sessionId: 'sess-claude-1',
      requestId: 'req-1',
      costUSD: 0.42,
      message: {
        id: 'msg-1',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 1000,
          cache_creation: {
            ephemeral_5m_input_tokens: 200,
            ephemeral_1h_input_tokens: 800,
          },
          output_tokens: 250,
          output_tokens_details: { thinking_tokens: 90 },
          speed: 'fast',
          iterations: [
            {
              type: 'advisor_message',
              model: 'claude-haiku-4-5',
              input_tokens: 40,
              cache_read_input_tokens: 10,
              cache_creation_input_tokens: 0,
              output_tokens: 25,
            },
          ],
        },
      },
    }),
    // Synthetic model must be skipped
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:01:00.000Z',
      sessionId: 'sess-claude-1',
      message: {
        id: 'msg-syn',
        model: '<synthetic>',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    // Malformed usage-bearing JSON line must be counted
    '{"type":"assistant","usage":broken',
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);

  const out = await scanClaudeFile(file);
  expect(out.malformed).toBe(1);
  expect(out.records).toHaveLength(2);
  const primary = out.records.find((r) => r.model === 'claude-opus-5-5');
  expect(primary).toBeDefined();
  expect(primary?.totals).toEqual({
    uncachedInputTokens: 100,
    cachedInputTokens: 5000,
    cacheCreationTokens: 1000,
    cacheCreation1hTokens: 800,
    outputTokens: 250,
    reasoningTokens: 90,
  });
  expect(primary?.speed).toBe('fast');
  expect(primary?.reportedCostUsd).toBe(0.42);
  expect(primary?.timestampMs).toBe(Date.parse('2026-12-01T10:00:00.000Z'));

  const advisor = out.records.find((r) => r.model === 'claude-haiku-4-5');
  expect(advisor).toBeDefined();
  expect(advisor?.totals.uncachedInputTokens).toBe(40);
  expect(advisor?.totals.outputTokens).toBe(25);
});

test('codex scanner streams .jsonl.zst, avoids 2x double-count with token_count, subtracts cache, and suppresses fork bursts', async () => {
  const dir = makeTempDir();
  const zstFile = join(
    dir,
    'rollout-2026-12-01T10-00-00-11111111-1111-4111-8111-111111111111.jsonl.zst',
  );
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-01T10:00:00.000Z',
      payload: { id: '11111111-1111-4111-8111-111111111111', forked_from_id: 'parent-0' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-01T10:00:00.010Z',
      payload: { model: 'gpt-6.2-astra' },
    }),
    // Fork copy burst (10ms after session_meta): MUST be suppressed!
    JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-01T10:00:00.020Z',
      payload: {
        response_id: 'resp-fork-parent',
        usage: {
          input_tokens: 9999,
          cached_input_tokens: 5000,
          output_tokens: 500,
          total_tokens: 10499,
        },
      },
    }),
    // Genuine turn 10s later with priority tier -> fast
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:10.000Z',
      payload: {
        type: 'thread_settings_applied',
        thread_settings: { service_tier: 'priority' },
      },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-01T10:00:10.010Z',
      payload: { model: 'gpt-6.2-astra' },
    }),
    JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-01T10:00:11.000Z',
      payload: {
        response_id: 'resp-real-1',
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 700,
          cache_write_input_tokens: 100,
          output_tokens: 300,
          reasoning_output_tokens: 120,
          total_tokens: 1300,
        },
      },
    }),
    // Overlapping token_count 12ms later for same call: MUST NOT double-count!
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:11.012Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 700,
            output_tokens: 300,
            total_tokens: 1300,
          },
          total_token_usage: {
            input_tokens: 1000,
            cached_input_tokens: 700,
            output_tokens: 300,
            total_tokens: 1300,
          },
        },
      },
    }),
    // Second turn without token_usage_record: fallback token_count captures delta cleanly
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-01T10:00:20.000Z',
      payload: { model: 'gpt-6.2-sol' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:25.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1500,
            cached_input_tokens: 900,
            cache_write_input_tokens: 100,
            output_tokens: 450,
            reasoning_output_tokens: 150,
            total_tokens: 1950,
          },
        },
      },
    }),
    // Duplicate total_token_usage emission: must be ignored
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-01T10:00:25.500Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 1500,
            cached_input_tokens: 900,
            cache_write_input_tokens: 100,
            output_tokens: 450,
            reasoning_output_tokens: 150,
            total_tokens: 1950,
          },
        },
      },
    }),
  ];
  writeFileSync(zstFile, zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));

  const out = await scanCodexFile(zstFile);
  expect(out.malformed).toBe(0);
  expect(out.records).toHaveLength(2);
  const first = out.records[0];
  expect(first?.dedupeKey).toBe('codex:resp:resp-real-1');
  expect(first?.speed).toBe('fast');
  expect(first?.totals).toEqual({
    uncachedInputTokens: 200, // 1000 - 700 - 100
    cachedInputTokens: 700,
    cacheCreationTokens: 100,
    cacheCreation1hTokens: 0,
    outputTokens: 300,
    reasoningTokens: 120,
  });
  const second = out.records[1];
  expect(second?.model).toBe('gpt-6.2-sol');
  expect(second?.totals).toEqual({
    uncachedInputTokens: 300, // delta input 500 - delta cached 200
    cachedInputTokens: 200,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    outputTokens: 150,
    reasoningTokens: 30,
  });
});

test('antigravity scanner decodes protobuf gen_metadata + steps, guards int64 sentinels, deduplicates, and preserves mtime', async () => {
  // Negative int64 sentinel (2^64 - 1) must decode as 0 without throwing
  const sentinelBytes = pbVarint(2, (1n << 64n) - 1n);
  expect(decodeProtoFields(sentinelBytes).get(2)?.[0]).toBe(0);
  expect(normalizeAntigravityRateModel('gemini-pro-orchestrator-neon')).toBe(
    'gemini-4-neon',
  );
  expect(normalizeAntigravityRateModel('claude-opus-5-5-high')).toBe('claude-opus-5-5');

  const dir = makeTempDir();
  const dbPath = join(dir, '22222222-2222-4222-8222-222222222222.db');
  const db = new Database(dbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);
    CREATE TABLE trajectory_metadata_blob (data BLOB);
  `);

  const ts = Date.parse('2026-12-05T12:00:00.000Z');
  // Usage blob shared between gen_metadata and steps via field 11 response ID
  const usageGen = Buffer.concat([
    pbVarint(1, 1532), // gemini-4-neon
    pbVarint(2, 400), // uncached input
    pbVarint(3, 180), // output
    pbVarint(4, 50), // cache creation
    pbVarint(5, 8000), // cached input
    pbVarint(9, 60), // reasoning
    pbBytes(11, 'ag-resp-shared-1'),
  ]);
  const usageStep = Buffer.concat([
    pbVarint(1, 1532),
    pbVarint(2, 400),
    pbVarint(3, 210), // higher output in step -> union-find takes max
    pbVarint(4, 50),
    pbVarint(5, 8000),
    pbVarint(9, 70),
    pbBytes(11, 'ag-resp-shared-1'),
  ]);
  const genInner = Buffer.concat([
    pbVarint(3, 1532),
    pbBytes(4, usageGen),
    pbBytes(9, pbBytes(4, pbTimestamp(ts))),
    pbBytes(19, 'gemini-pro-orchestrator-neon'),
  ]);
  const genBlob = pbBytes(1, genInner);
  const stepBlob = Buffer.concat([
    pbBytes(8, pbTimestamp(ts)),
    pbBytes(9, usageStep),
    pbBytes(24, Buffer.concat([pbVarint(1, 1532), pbBytes(12, 'gemini-4-neon')])),
  ]);

  db.query('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, genBlob);
  db.query('INSERT INTO steps (idx, metadata, step_payload) VALUES (?, ?, ?)').run(
    0,
    stepBlob,
    Buffer.from('ignored-huge-payload'),
  );
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();

  const past = new Date(Date.now() - 60_000);
  utimesSync(dbPath, past, past);
  const mtimeBefore = statSync(dbPath).mtimeMs;

  const out = await scanAntigravityDb(dbPath, ts);
  expect(out.malformed).toBe(0);
  // Union-Find merged step + gen_metadata into ONE record with max outputTokens (210)
  expect(out.records).toHaveLength(1);
  expect(out.records[0]?.model).toBe('gemini-4-neon');
  expect(out.records[0]?.totals).toEqual({
    uncachedInputTokens: 400,
    cachedInputTokens: 8000,
    cacheCreationTokens: 50,
    cacheCreation1hTokens: 0,
    outputTokens: 210,
    reasoningTokens: 70,
  });
  expect(statSync(dbPath).mtimeMs).toBe(mtimeBefore);
});

test('opencode scanner reads session_message (v2) + message (v1) + legacy json, normalizes output+reasoning, and advances incrementally', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'opencode.db');
  const db = new Database(dbPath, { create: true });
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX session_message_time_created_idx ON session_message (time_created);
  `);
  const ts1 = Date.parse('2026-12-04T08:00:00.000Z');
  const ts2 = Date.parse('2026-12-04T09:00:00.000Z');

  // Overlapping ID present in both v2 and v1: v2 wins
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-shared',
    'ses-oc-1',
    'assistant',
    1,
    ts1,
    ts1,
    JSON.stringify({
      model: { id: 'deepseek/deepseek-v4', providerID: 'openrouter' },
      tokens: { input: 50, output: 80, reasoning: 120, cache: { read: 1000, write: 10 } },
      cost: 0.015,
      time: { created: ts1 },
    }),
  );
  db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
    'msg-shared',
    'ses-oc-1',
    ts1,
    ts1,
    JSON.stringify({
      role: 'assistant',
      modelID: 'old-model',
      providerID: 'openrouter',
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0.001,
      time: { created: ts1 },
    }),
  );
  // v1-only free gateway message (cost: 0 -> provider-reported 0!)
  db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
    'msg-v1-free',
    'ses-oc-2',
    ts1,
    ts1,
    JSON.stringify({
      role: 'assistant',
      modelID: 'big-pickle-free',
      providerID: 'opencode-go',
      tokens: { input: 20, output: 30, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      time: { created: ts1 },
    }),
  );
  db.close();

  const cold = await scanOpenCodeDb(dbPath, null);
  expect(cold.incremental).toBe(false);
  expect(cold.records).toHaveLength(2);
  const shared = cold.records.find((r) => r.dedupeKey === 'opencode:msg-shared');
  expect(shared?.model).toBe('deepseek/deepseek-v4');
  expect(shared?.totals).toEqual({
    uncachedInputTokens: 50,
    cachedInputTokens: 1000,
    cacheCreationTokens: 10,
    cacheCreation1hTokens: 0,
    outputTokens: 200, // 80 + 120
    reasoningTokens: 120,
  });
  expect(shared?.reportedCostUsd).toBe(0.015);

  const freeRec = cold.records.find((r) => r.dedupeKey === 'opencode:msg-v1-free');
  expect(freeRec?.rateModel).toBe('opencode_go/big-pickle-free');
  expect(freeRec?.reportedCostUsd).toBe(0);

  // Append one new row and verify incremental scan returns ONLY new/recent rows
  const db2 = new Database(dbPath);
  db2.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-new',
    'ses-oc-1',
    'assistant',
    2,
    ts2,
    ts2,
    JSON.stringify({
      model: { id: 'deepseek/deepseek-v4', providerID: 'openrouter' },
      tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 0, write: 0 } },
      cost: 0, // non-free gateway cost 0 -> unreported (null)
      time: { created: ts2 },
    }),
  );
  db2.close();

  const warm = await scanOpenCodeDb(dbPath, cold.cursorJson ?? null);
  expect(warm.incremental).toBe(true);
  const added = warm.records.find((r) => r.dedupeKey === 'opencode:msg-new');
  expect(added).toBeDefined();
  expect(added?.totals.outputTokens).toBe(25);
  expect(added?.reportedCostUsd).toBeNull();

  // Legacy JSON message file
  const legacyDir = join(dir, 'storage', 'message', 'ses-legacy');
  mkdirSync(legacyDir, { recursive: true });
  const legacyFile = join(legacyDir, 'msg-legacy-1.json');
  writeFileSync(
    legacyFile,
    JSON.stringify({
      role: 'assistant',
      sessionID: 'ses-legacy',
      modelID: 'claude-sonnet-4-6',
      tokens: { input: 15, output: 45, reasoning: 0, cache: { read: 5, write: 0 } },
      time: { created: ts2 },
    }),
  );
  const legacyOut = scanOpenCodeLegacyFile(legacyFile);
  expect(legacyOut.records).toHaveLength(1);
  expect(legacyOut.records[0]?.dedupeKey).toBe('opencode:msg-legacy-1');
});

test('opencode scanner captures compaction rows, skips v2 fork copies, refreshes v1 in-place, and keeps malformed idempotent', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'opencode-edge.db');
  const db = new Database(dbPath, { create: true });
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, fork_boundary INTEGER);
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, sort_order INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
    );
  `);
  const ts1 = Date.parse('2026-12-05T10:00:00.000Z');
  const ts2 = Date.parse('2026-12-05T12:00:00.000Z');

  db.query('INSERT INTO session_v2 VALUES (?, ?, ?)').run('ses-fork', 'ses-parent', ts1);
  // Copied parent row at fork boundary -> skipped
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-copied',
    'ses-fork',
    'assistant',
    1,
    ts1,
    ts1,
    JSON.stringify({
      model: { id: 'claude-opus-5-5', providerID: 'anthropic' },
      tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: ts1 },
    }),
  );
  // Real compaction LLM call after fork boundary -> MUST be captured!
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-compact',
    'ses-fork',
    'compaction',
    2,
    ts2,
    ts2,
    JSON.stringify({
      model: { id: 'claude-opus-5-5', providerID: 'anthropic' },
      tokens: {
        input: 1000,
        output: 200,
        reasoning: 50,
        cache: { read: 0, write: 5000 },
      },
      cost: 3.76,
      time: { created: ts2 },
    }),
  );
  // One malformed row inside lookback window
  db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-bad',
    'ses-fork',
    'assistant',
    3,
    ts2,
    ts2,
    '{broken-json',
  );
  // v1 row initially with 0 output, later updated in-place
  db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(
    'msg-v1-live',
    'ses-v1',
    ts2,
    ts2,
    JSON.stringify({
      role: 'assistant',
      modelID: 'gpt-5',
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: ts2 },
    }),
  );
  db.close();

  const pass1 = await scanOpenCodeDb(dbPath, null);
  expect(
    pass1.records.find((r) => r.dedupeKey === 'opencode:msg-copied'),
  ).toBeUndefined();
  const compact = pass1.records.find((r) => r.dedupeKey === 'opencode:msg-compact');
  expect(compact?.totals.cacheCreationTokens).toBe(5000);
  expect(compact?.totals.outputTokens).toBe(250);
  expect(compact?.reportedCostUsd).toBe(3.76);
  expect(pass1.malformed).toBe(1);

  // Update v1 row in place + re-scan incrementally: v1 update must be picked up and malformed must stay 1 (NOT 2!)
  const db2 = new Database(dbPath);
  db2.query('UPDATE message SET data = ?, time_updated = ? WHERE id = ?').run(
    JSON.stringify({
      role: 'assistant',
      modelID: 'gpt-5',
      tokens: { input: 10, output: 95, reasoning: 15, cache: { read: 0, write: 0 } },
      time: { created: ts2 },
    }),
    ts2 + 5000,
    'msg-v1-live',
  );
  db2.close();

  const pass2 = await scanOpenCodeDb(dbPath, pass1.cursorJson ?? null);
  expect(pass2.incremental).toBe(true);
  expect(pass2.malformed).toBe(1);
  const updatedV1 = pass2.records.find((r) => r.dedupeKey === 'opencode:msg-v1-live');
  expect(updatedV1?.totals.outputTokens).toBe(110);

  // Replace DB with a fresh inode -> must NOT reuse incremental cursor
  const freshPath = join(dir, 'opencode-fresh.db');
  const db3 = new Database(freshPath, { create: true });
  db3.exec(`
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, sort_order INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT
    );
  `);
  db3.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg-brand-new',
    'ses-new',
    'assistant',
    1,
    ts2,
    ts2,
    JSON.stringify({
      model: { id: 'claude-sonnet-4-6', providerID: 'anthropic' },
      tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: ts2 },
    }),
  );
  db3.close();
  const replaced = await scanOpenCodeDb(freshPath, pass2.cursorJson ?? null);
  expect(replaced.incremental).toBe(false);
  expect(replaced.records).toHaveLength(1);
  expect(replaced.malformed).toBe(0);
});

test('claude empty message.id does not collide and codex fork rebase + unidentified record reconciliation hold', async () => {
  const dir = makeTempDir();
  const claudeFile = join(dir, 'empty-ids.jsonl');
  writeFileSync(
    claudeFile,
    [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T10:00:00.000Z',
        sessionId: 'ses-c',
        uuid: 'u1',
        message: {
          id: '   ',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-05T10:01:00.000Z',
        sessionId: 'ses-c',
        uuid: 'u2',
        message: {
          id: '',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 200, output_tokens: 20 },
        },
      }),
    ].join('\n'),
  );
  const cRes = await scanClaudeFile(claudeFile);
  expect(cRes.records).toHaveLength(2);
  expect(cRes.records.map((r) => r.dedupeKey).sort()).toEqual([
    'claude:uuid:u1',
    'claude:uuid:u2',
  ]);

  // Codex: forked rollout with out-of-order parent timestamp + rebase + unidentified token_usage_record + repeated last-only
  const codexFile = join(dir, 'rollout-2026-12-05T10-00-00-forked.jsonl');
  writeFileSync(
    codexFile,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-05T10:00:00.000Z',
        payload: { id: 'fork-sess', forked_from_id: 'parent-sess' },
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-05T10:00:00.050Z',
        payload: { model: 'gpt-6.2-astra' },
      }),
      // Older parent timestamp inside fork burst must NOT move anchor backward; must rebase lastCumulative=1000
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T09:50:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1000,
              output_tokens: 100,
              total_tokens: 1100,
            },
          },
        },
      }),
      // Still within 1s of session_meta (10:00:00.000) -> still suppressed as fork copy!
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:00.400Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1500,
              output_tokens: 150,
              total_tokens: 1650,
            },
          },
        },
      }),
      // First genuine child turn (+5s later): delta MUST be 200/50 (1700-1500), NOT 1700!
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:05.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1700,
              output_tokens: 200,
              total_tokens: 1900,
            },
          },
        },
      }),
      // Unidentified token_usage_record followed by companion token_count -> counted ONCE
      JSON.stringify({
        type: 'token_usage_record',
        timestamp: '2026-12-05T10:00:10.000Z',
        payload: {
          usage: { input_tokens: 300, output_tokens: 40, total_tokens: 340 },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:10.050Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 2000,
              output_tokens: 240,
              total_tokens: 2240,
            },
            last_token_usage: { input_tokens: 300, output_tokens: 40, total_tokens: 340 },
          },
        },
      }),
      // Repeated last-only snapshots -> counted ONCE
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:15.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80 },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:15.100Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80 },
          },
        },
      }),
    ].join('\n'),
  );
  const xRes = await scanCodexFile(codexFile);
  expect(xRes.malformed).toBe(0);
  expect(xRes.records).toHaveLength(3);
  const totalIn = xRes.records.reduce((s, r) => s + r.totals.uncachedInputTokens, 0);
  const totalOut = xRes.records.reduce((s, r) => s + r.totals.outputTokens, 0);
  expect(totalIn).toBe(200 + 300 + 70);
  expect(totalOut).toBe(50 + 40 + 10);
});

test('custom ledger scanner includes strictly runtime=custom rows, USD-only cost, and null timestamps', () => {
  const dir = makeTempDir();
  const ledgerPath = join(dir, 'custom-1.sqlite');
  const store = new UsageStore(ledgerPath);
  store.put({
    id: 'run-1',
    runtime: 'custom',
    model: 'my-custom-model',
    provider: 'custom-gw',
    at: '2026-12-05T15:00:00.000Z',
    observedAt: '2026-12-05T15:00:01.000Z',
    scope: 'run',
    mode: 'replacement',
    epoch: 'sess-custom-1',
    inputIncludesCache: false,
    outputIncludesReasoning: true,
    metrics: {
      inputTokens: 120,
      outputTokens: 60,
      cacheReadTokens: 30,
      cacheCreationTokens: 10,
      reasoningTokens: 20,
      totalTokens: 220,
    },
    cost: { value: 0.05, currency: 'USD' },
    identity: 'native',
  });
  // Non-USD timeless custom row -> unreported cost, null timestampMs
  store.put({
    id: 'run-eur',
    runtime: 'custom',
    model: 'my-custom-model',
    provider: 'custom-gw',
    at: null,
    observedAt: '2026-12-05T15:05:00.000Z',
    scope: 'run',
    mode: 'replacement',
    epoch: 'sess-custom-1',
    inputIncludesCache: false,
    outputIncludesReasoning: true,
    metrics: {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 15,
    },
    cost: { value: 0.1, currency: 'EUR' },
    identity: 'native',
  });
  // Claude SDK fact in the same ledger MUST be excluded!
  store.put({
    id: 'claude-sdk-1',
    runtime: 'claude',
    model: 'claude-opus-5-5',
    provider: null,
    at: '2026-12-05T15:10:00.000Z',
    observedAt: '2026-12-05T15:10:01.000Z',
    scope: 'run',
    mode: 'replacement',
    epoch: 'sess-claude-sdk',
    inputIncludesCache: false,
    outputIncludesReasoning: true,
    metrics: {
      inputTokens: 999,
      outputTokens: 999,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1998,
    },
    cost: { value: 1.5, currency: 'USD' },
    identity: 'native',
  });
  store.close();

  const out = scanCustomLedgerDb(ledgerPath);
  expect(out.malformed).toBe(0);
  expect(out.records).toHaveLength(2);
  expect(out.records.every((r) => r.provider === 'custom')).toBe(true);
  const usdRow = out.records.find((r) => r.timestampMs !== null);
  expect(usdRow?.reportedCostUsd).toBe(0.05);
  expect(usdRow?.totals.uncachedInputTokens).toBe(120);
  const eurRow = out.records.find((r) => r.timestampMs === null);
  expect(eurRow?.reportedCostUsd).toBeNull();
});

test('antigravity rateModel strips -xhigh and chained suffixes iteratively and rememberModel avoids poisoning modelId 1535', async () => {
  expect(ANTIGRAVITY_MODEL_IDS[1535]).toBe('gemini-4-neon');
  expect(normalizeAntigravityRateModel('gemini-4-neon-xhigh')).toBe('gemini-4-neon');
  expect(normalizeAntigravityRateModel('gemini-4-hydrogen-tiered-xhigh')).toBe(
    'gemini-4-hydrogen',
  );
  expect(normalizeAntigravityRateModel('gemini-4-hydrogen-tiered-high')).toBe(
    'gemini-4-hydrogen',
  );
  expect(normalizeAntigravityRateModel('gemini-4-neon-minimal')).toBe('gemini-4-neon');
  expect(normalizeAntigravityRateModel('gemini-pro-orchestrator-neon-xhigh')).toBe(
    'gemini-4-neon',
  );
  expect(normalizeAntigravityRateModel('gemini-3-flash-tiered-xhigh')).toBe(
    'gemini-3-flash-preview',
  );
  expect(normalizeAntigravityRateModel('gemini-4-neon')).toBeNull();
  expect(normalizeAntigravityRateModel('-high')).toBeNull();
  expect(normalizeAntigravityRateModel('-tiered-high')).toBeNull();

  // Order-independent learning across variant and canonical names on the same numeric ID.
  const orderA = new Map<number, string | null>();
  rememberModel(orderA, 1535, 'gemini-4-neon');
  rememberModel(orderA, 1535, 'gemini-4-neon-xhigh');
  expect(orderA.get(1535)).toBe('gemini-4-neon');

  const orderB = new Map<number, string | null>();
  rememberModel(orderB, 1535, 'gemini-4-neon-xhigh');
  rememberModel(orderB, 1535, 'gemini-4-neon');
  expect(orderB.get(1535)).toBe('gemini-4-neon');

  // Unrelated model families sharing one numeric ID must still poison to null.
  const conflict = new Map<number, string | null>();
  rememberModel(conflict, 9999, 'gemini-4-neon');
  rememberModel(conflict, 9999, 'gemini-4-hydrogen');
  expect(conflict.get(9999)).toBeNull();

  // End-to-end DB scan mixing 1535:gemini-4-neon, 1535:gemini-4-neon-xhigh, unlabelled 1535 step,
  // and gemini-4-hydrogen-tiered-xhigh -> zero antigravity-model-1535 records.
  const dir = makeTempDir();
  const dbPath = join(dir, '33333333-3333-4333-8333-333333333333.db');
  const db = new Database(dbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);
  `);
  const ts = Date.parse('2026-12-06T12:00:00.000Z');
  const mkUsage = (id: number, input: number, out: number, respId: string) =>
    Buffer.concat([
      pbVarint(1, id),
      pbVarint(2, input),
      pbVarint(3, out),
      pbBytes(11, respId),
    ]);
  const mkGen = (id: number, model: string, usage: Uint8Array) =>
    pbBytes(
      1,
      Buffer.concat([
        pbVarint(3, id),
        pbBytes(4, usage),
        pbBytes(9, pbBytes(4, pbTimestamp(ts))),
        pbBytes(19, model),
      ]),
    );
  db.query('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    mkGen(1535, 'gemini-4-neon', mkUsage(1535, 100, 20, 'resp-neon-1')),
  );
  db.query('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    1,
    mkGen(1535, 'gemini-4-neon-xhigh', mkUsage(1535, 200, 40, 'resp-neon-2')),
  );
  db.query('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    2,
    mkGen(1525, 'gemini-4-hydrogen-tiered-xhigh', mkUsage(1525, 300, 60, 'resp-hydro-1')),
  );
  // Step without an explicit model string referencing only modelId 1535.
  const unlabelledStep = Buffer.concat([
    pbBytes(8, pbTimestamp(ts)),
    pbBytes(9, mkUsage(1535, 50, 15, 'resp-neon-step-only')),
    pbBytes(24, pbVarint(1, 1535)),
  ]);
  db.query('INSERT INTO steps (idx, metadata, step_payload) VALUES (?, ?, ?)').run(
    99,
    unlabelledStep,
    Buffer.alloc(0),
  );
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();

  const out = await scanAntigravityDb(dbPath, ts);
  expect(out.malformed).toBe(0);
  expect(out.records.some((r) => r.model === 'antigravity-model-1535')).toBe(false);
  const stepOnly = out.records.find(
    (r) => r.dedupeKey === 'antigravity:11:resp-neon-step-only',
  );
  expect(stepOnly?.model).toBe('gemini-4-neon');
  expect(stepOnly?.rateModel).toBeNull();
  const xhigh = out.records.find((r) => r.dedupeKey === 'antigravity:11:resp-neon-2');
  expect(xhigh?.model).toBe('gemini-4-neon-xhigh');
  expect(xhigh?.rateModel).toBe('gemini-4-neon');
  const hydro = out.records.find((r) => r.dedupeKey === 'antigravity:11:resp-hydro-1');
  expect(hydro?.model).toBe('gemini-4-hydrogen-tiered-xhigh');
  expect(hydro?.rateModel).toBe('gemini-4-hydrogen');
});

test('claude and codex scanners preserve unescaped U+2028/U+2029 in RFC 8259 JSONL and handle .zst errors cleanly', async () => {
  const dir = makeTempDir();
  const sepText = 'before\u2028middle\u2029after';

  // Claude JSONL with CRLF, blank line, and unescaped U+2028/U+2029 inside message content.
  const claudeFile = join(dir, 'u2028-claude.jsonl');
  const claudeLine = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-06T10:00:00.000Z',
    sessionId: 'sess-u2028',
    requestId: 'req-u2028',
    message: {
      id: 'msg-u2028',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: sepText }],
      usage: { input_tokens: 123, output_tokens: 45 },
    },
  });
  expect(claudeLine.includes('\u2028')).toBe(true);
  expect(claudeLine.includes('\u2029')).toBe(true);
  writeFileSync(claudeFile, `\r\n${claudeLine}\r\n`);

  const cOut = await scanClaudeFile(claudeFile);
  expect(cOut.malformed).toBe(0);
  expect(cOut.records).toHaveLength(1);
  expect(cOut.records[0]?.totals.uncachedInputTokens).toBe(123);
  expect(cOut.records[0]?.totals.outputTokens).toBe(45);

  // Codex JSONL (.jsonl and .jsonl.zst) with unescaped U+2028/U+2029 in payload text.
  const codexLines = [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-06T10:00:00.000Z',
      payload: { id: 'codex-u2028', note: sepText },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-12-06T10:00:01.000Z',
      payload: { model: 'gpt-6.2-astra', prompt: sepText },
    }),
    JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-06T10:00:02.000Z',
      payload: {
        response_id: 'resp-codex-u2028',
        note: sepText,
        usage: {
          input_tokens: 80,
          cached_input_tokens: 20,
          output_tokens: 30,
          total_tokens: 110,
        },
      },
    }),
  ].join('\r\n');
  const codexPlain = join(dir, 'rollout-2026-12-06T10-00-00-u2028.jsonl');
  const codexZst = join(dir, 'rollout-2026-12-06T10-00-00-u2028.jsonl.zst');
  writeFileSync(codexPlain, codexLines);
  writeFileSync(codexZst, zstdCompressSync(Buffer.from(codexLines, 'utf8')));

  for (const target of [codexPlain, codexZst]) {
    const xOut = await scanCodexFile(target);
    expect(xOut.malformed).toBe(0);
    expect(xOut.records).toHaveLength(1);
    expect(xOut.records[0]?.totals.uncachedInputTokens).toBe(60);
    expect(xOut.records[0]?.totals.outputTokens).toBe(30);
  }

  // Missing .zst must reject cleanly via forwarded rawStream error rather than unhandled error event.
  await expect(scanCodexFile(join(dir, 'missing.jsonl.zst'))).rejects.toThrow();

  // Corrupt .zst must reject cleanly.
  const corruptZst = join(dir, 'corrupt.jsonl.zst');
  writeFileSync(corruptZst, Buffer.from('not-valid-zstd-frame-bytes'));
  await expect(scanCodexFile(corruptZst)).rejects.toThrow();

  // Oversized (> 16 MiB) compacted Codex line in .jsonl.zst skips with malformed=0,
  // while oversized non-compacted usage lines increment malformed in both Codex and Claude.
  const bigPad = 'x'.repeat(16 * 1024 * 1024 + 64);
  const bigCodexZst = join(dir, 'rollout-2026-12-06T10-05-00-oversized.jsonl.zst');
  const bigCodexPayload = [
    `{"type":"compacted","payload":{"blob":"${bigPad}","note":"token_count"}}`,
    `{"type":"event_msg","payload":{"type":"token_count","blob":"${bigPad}"}}`,
  ].join('\n');
  writeFileSync(
    bigCodexZst,
    zstdCompressSync(Buffer.from(`${bigCodexPayload}\n`, 'utf8')),
  );
  const bigCodexOut = await scanCodexFile(bigCodexZst);
  expect(bigCodexOut.malformed).toBe(1);
  expect(bigCodexOut.records).toEqual([]);

  const bigClaudeFile = join(dir, 'oversized-claude.jsonl');
  writeFileSync(
    bigClaudeFile,
    `{"type":"assistant","message":{"usage":{"input_tokens":1},"blob":"${bigPad}"}}\n{"type":"user","blob":"${bigPad}"}\n`,
  );
  const bigClaudeOut = await scanClaudeFile(bigClaudeFile);
  expect(bigClaudeOut.malformed).toBe(1);
  expect(bigClaudeOut.records).toEqual([]);
});

test('iterateStreamLines handles split UTF-8 U+2028, split CRLF, empty lines, oversized lines, and AbortSignal', async () => {
  // Split 3-byte U+2028 (E2 80 A8) and CRLF (0D | 0A) directly across chunk boundaries.
  const u2028Bytes = Buffer.from('\u2028', 'utf8');
  const chunks = [
    Buffer.concat([Buffer.from('{"a":"x'), u2028Bytes.subarray(0, 2)]),
    Buffer.concat([u2028Bytes.subarray(2), Buffer.from('y"}\r')]),
    Buffer.from('\n\n{"b":2}'),
  ];
  const items: Array<{ oversized: boolean; text?: string }> = [];
  for await (const item of iterateStreamLines(Readable.from(chunks))) {
    items.push(item);
  }
  expect(items).toEqual([
    { oversized: false, text: '{"a":"x\u2028y"}' },
    { oversized: false, text: '' },
    { oversized: false, text: '{"b":2}' },
  ]);

  // Empty stream produces zero items.
  const emptyItems = [];
  for await (const item of iterateStreamLines(Readable.from([]))) emptyItems.push(item);
  expect(emptyItems).toEqual([]);

  // Oversized line streams markers across chunk boundaries without failing on exact-limit CRLF.
  const exactTen = Buffer.from('0123456789\r\n');
  const overHead = Buffer.from('{"type":"other","p":"');
  const overMid1 = Buffer.from('aaaaaaaa"usa');
  const overMid2 = Buffer.from('ge":true}\r\n');
  const bounded = [];
  for await (const item of iterateStreamLines(
    Readable.from([exactTen, overHead, overMid1, overMid2]),
    { maxLineBytes: 10, markers: ['"usage"'], headBytes: 16 },
  )) {
    bounded.push(item);
  }
  expect(bounded[0]).toEqual({ oversized: false, text: '0123456789' });
  expect(bounded[1]?.oversized).toBe(true);
  if (bounded[1]?.oversized) {
    expect(bounded[1].head).toBe('{"type":"other",');
    expect(bounded[1].matchedMarkers.has('"usage"')).toBe(true);
    expect(bounded[1].bytes).toBe(
      overHead.length + overMid1.length + overMid2.length - 2,
    );
  }

  // Pre-aborted signal throws signal.reason immediately.
  const preAborted = new AbortController();
  const customReason = new Error('pre-aborted-reason');
  preAborted.abort(customReason);
  await expect(async () => {
    for await (const _ of iterateStreamLines(Readable.from([Buffer.from('hello\n')]), {
      signal: preAborted.signal,
    })) {
      // unreachable
    }
  }).toThrow('pre-aborted-reason');

  // Mid-stream abort propagates signal.reason instead of ERR_STREAM_PREMATURE_CLOSE.
  const midAbort = new AbortController();
  const midReason = new Error('mid-stream-abort-reason');
  const slowStream = new Readable({
    read() {
      // Stays open until aborted.
    },
  });
  setTimeout(() => midAbort.abort(midReason), 10);
  await expect(async () => {
    for await (const _ of iterateStreamLines(slowStream, { signal: midAbort.signal })) {
      // unreachable
    }
  }).toThrow('mid-stream-abort-reason');
});
