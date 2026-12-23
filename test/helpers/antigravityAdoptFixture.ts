import { Database } from 'bun:sqlite';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravitySummariesDbPath } from '../../src/agent/antigravity/subagentDb.ts';
import { antigravityChildTranscriptPath } from '../../src/agent/antigravity/subagents.ts';
import { ExternalSessionSchema } from '../../src/external/sessionSchema.ts';
import { unknownTurnState } from '../../src/external/turnSchema.ts';
import { stopDirectSupervisor } from '../../src/session/directHost.ts';
import type { ExternalSession, MachineConfig } from '../../src/types.ts';

export interface AdoptHarness {
  tempDir: (prefix: string) => string;
  trackChild: (proc: { kill: (sig?: number | NodeJS.Signals) => void }) => void;
  trackSupervisor: (m: MachineConfig, name: string) => void;
  cleanup: () => Promise<void>;
}

export function createAdoptHarness(): AdoptHarness {
  const tempDirs: string[] = [];
  const childProcs: Array<{ kill: (sig?: number | NodeJS.Signals) => void }> = [];
  const activeSupervisors: Array<{ m: MachineConfig; name: string }> = [];

  return {
    tempDir(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    },
    trackChild(proc): void {
      childProcs.push(proc);
    },
    trackSupervisor(m: MachineConfig, name: string): void {
      activeSupervisors.push({ m, name });
    },
    async cleanup(): Promise<void> {
      while (activeSupervisors.length > 0) {
        const item = activeSupervisors.pop();
        if (item)
          await stopDirectSupervisor(item.m, item.name).catch(() => {
            // the supervisor may already be gone
          });
      }
      while (childProcs.length > 0) {
        const proc = childProcs.pop();
        try {
          proc?.kill('SIGKILL');
        } catch {
          // it may have exited already
        }
      }
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export function createSummariesDb(dataDir: string): Database {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(antigravitySummariesDbPath(dataDir));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT DEFAULT '',
      nesting_depth INTEGER DEFAULT 0,
      workspace_uris TEXT DEFAULT '',
      status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      source TEXT DEFAULT 'cli',
      last_modified_time TEXT DEFAULT '2026-12-04 04:00:00+00:00',
      not_fully_idle INTEGER DEFAULT 0,
      killed INTEGER DEFAULT 0
    );
  `);
  return db;
}

export function insertConversation(
  db: Database,
  row: {
    id: string;
    parentId?: string;
    depth?: number;
    workspaceDir?: string;
    source?: string;
    lastModified?: string;
  },
): void {
  db.query(`
    INSERT INTO conversation_summaries (
      conversation_id, parent_conversation_id, nesting_depth, workspace_uris, status, source, last_modified_time
    ) VALUES (?1, ?2, ?3, ?4, 'CASCADE_RUN_STATUS_IDLE', ?5, ?6)
  `).run(
    row.id,
    row.parentId ?? '',
    row.depth ?? 0,
    row.workspaceDir ? JSON.stringify([pathToFileURL(row.workspaceDir).href]) : '',
    row.source ?? 'cli',
    row.lastModified ?? '2026-12-04 04:00:00+00:00',
  );
}

export function writeTranscript(dataDir: string, id: string, text = 'hello'): void {
  const path = antigravityChildTranscriptPath(dataDir, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T04:00:00.000Z',
      content: text,
    })}\n`,
    { mode: 0o600 },
  );
}

export function createFakeAgyBinary(
  root: string,
  opts: { version?: string; failLoad?: boolean; logPath: string },
): string {
  const binPath = join(root, 'bin', 'agy');
  mkdirSync(dirname(binPath), { recursive: true });
  const script = `#!/usr/bin/env bun
import { appendFileSync, closeSync, openSync, renameSync, writeFileSync } from 'node:fs';

const logPath = ${JSON.stringify(opts.logPath)};
const version = ${JSON.stringify(opts.version ?? '1.5.18')};
const failLoad = ${JSON.stringify(opts.failLoad ?? false)};

if (process.argv.includes('--version')) {
  console.log(version);
  process.exit(0);
}

// Non-ACP fake CLI mode: hold specified files open rw (or ro with --hold-readonly) until SIGTERM.
if (process.argv.includes('--hold-files') || process.argv.includes('--hold-readonly')) {
  const readonly = process.argv.includes('--hold-readonly');
  const fds = [];
  const holdIdx = process.argv.indexOf(readonly ? '--hold-readonly' : '--hold-files');
  const readyFile = process.argv[holdIdx + 1];
  for (const p of process.argv.slice(holdIdx + 2)) {
    fds.push(openSync(p, readonly ? 'r' : 'r+'));
  }
  if (readyFile) {
    const tmp = readyFile + '.tmp.' + process.pid;
    writeFileSync(tmp, String(process.pid) + '\\n');
    renameSync(tmp, readyFile);
  }
  const cleanup = () => {
    for (const fd of fds) {
      try { closeSync(fd); } catch {}
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  const watchPid = Number(process.env.STITCHMUX_TEST_WATCH_PID);
  const startedAt = Date.now();
  setInterval(() => {
    if (Date.now() - startedAt > 60_000) {
      cleanup();
      return;
    }
    if (Number.isInteger(watchPid) && watchPid > 1) {
      try {
        process.kill(watchPid, 0);
      } catch {
        cleanup();
      }
    }
  }, 250);
} else {
  const envSnapshot = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('STITCHMUX_') || k.startsWith('ANTIGRAVITY_') || k === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE') {
      envSnapshot[k] = v;
    }
  }
  appendFileSync(logPath, JSON.stringify({ event: 'spawn', argv: process.argv.slice(2), env: envSnapshot }) + '\\n');

  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  let sessionId = '';
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\\n');
      if (nl < 0) break;
      const raw = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      const { id, method, params } = msg;
      appendFileSync(logPath, JSON.stringify({ event: 'rpc', method, params }) + '\\n');
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'antigravity-cli', version },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: { load: {}, resume: {}, close: {} },
            },
          },
        });
      } else if (method === 'session/load' || method === 'session/resume') {
        if (failLoad) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'simulated session/load failure' } });
        } else {
          sessionId = params.sessionId;
          send({
            jsonrpc: '2.0',
            id,
            result: {
              configOptions: [
                { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
                { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
              ],
            },
          });
        }
      } else if (method === 'session/prompt') {
        const text = (params.prompt ?? []).filter((p) => p.type === 'text').map((p) => p.text).join(' ');
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACK:' + text } } },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } } });
      } else if (method === 'session/close') {
        send({ jsonrpc: '2.0', id, result: {} });
      }
    }
  });
}
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

export function writeMachineConfigFile(root: string, m: MachineConfig): string {
  const configPath = join(root, 'machine.json');
  writeFileSync(configPath, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
  return configPath;
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await Bun.sleep(40);
  }
  return await predicate();
}

export interface DetachedHolder {
  readonly pid: number;
  kill: (sig?: number | NodeJS.Signals) => void;
}

/**
 * Spawn a fake external `agy` holder reparented to init/launchd via double-fork so it does not
 * inherit the test runner's process ancestry (e.g. `stitchmux _bootstrap`, desktop apps, or editor
 * hosts). A `STITCHMUX_TEST_WATCH_PID` liveness guard ensures the detached process exits on its own
 * if the test process dies before `harness.cleanup()`.
 */
export async function spawnDetachedExternalHolder(
  harness: AdoptHarness,
  agyBin: string,
  readyFile: string,
  files: readonly string[],
  opts: { readonly?: boolean } = {},
): Promise<DetachedHolder> {
  const modeFlag = opts.readonly ? '--hold-readonly' : '--hold-files';
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !k.startsWith('STITCHMUX_') &&
      !k.startsWith('ANTIGRAVITY_') &&
      k !== 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'
    ) {
      env[k] = v;
    }
  }
  env.STITCHMUX_TEST_WATCH_PID = String(process.pid);
  const launcherScript = `
    import { spawn } from 'node:child_process';
    const [bin, ...args] = JSON.parse(process.argv[1]);
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.unref();
  `;
  const launcher = Bun.spawn(
    [
      process.execPath,
      '-e',
      launcherScript,
      JSON.stringify([agyBin, modeFlag, readyFile, ...files]),
    ],
    { env, stdout: 'ignore', stderr: 'pipe' },
  );
  const [stderr, code] = await Promise.all([
    new Response(launcher.stderr).text(),
    launcher.exited,
  ]);
  if (code !== 0) {
    throw new Error(`detached holder launcher failed (${code}): ${stderr.trim()}`);
  }
  const ready = await waitUntil(() => existsSync(readyFile));
  if (!ready) {
    throw new Error(`detached holder did not create readyFile: ${readyFile}`);
  }
  const rawPid = readFileSync(readyFile, 'utf8').trim();
  const pid = Number(rawPid);
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new Error(`detached holder wrote invalid pid: ${rawPid}`);
  }
  const handle: DetachedHolder = {
    pid,
    kill(sig = 'SIGKILL') {
      try {
        process.kill(pid, sig);
      } catch {
        // it may have exited already
      }
    },
  };
  harness.trackChild(handle);
  return handle;
}

export function makeTakeoverExternal(
  threadId: string,
  dataDir: string,
  ws: string,
  overrides: Partial<ExternalSession> = {},
): ExternalSession {
  return ExternalSessionSchema.parse({
    key: `external:antigravity:host-a#${threadId}`,
    plane: 'external',
    provider: 'antigravity',
    host: 'host-a',
    threadId,
    profile: 'default',
    dir: ws,
    path: antigravityChildTranscriptPath(dataDir, threadId),
    origin: 'cli',
    storage: 'stored',
    writerEvidence: 'observed',
    writerRuntime: {
      kind: 'dedicated-cli',
      pid: 4242,
      startTime: 'Fri Dec 4 10:00:00 2026',
      processGroup: 4242,
      reason: 'dedicated Antigravity CLI',
    },
    turnState: unknownTurnState('unsupported', 'unsupported-provider'),
    capabilities: {
      inspect: true,
      attemptAdopt: false,
      fork: false,
      terminateAndAdopt: true,
      releaseAtSource: true,
      reasons: ['Antigravity ACP does not provide non-conflicting conversation fork'],
    },
    lastActivityMs: 1,
    lastModel: null,
    usedTokens: null,
    lastMessage: null,
    ...overrides,
  });
}
