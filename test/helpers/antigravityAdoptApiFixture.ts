import { expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from 'stitchkit/contract';
import type { ControlPublisher } from '../../src/control/publisher.ts';
import { unknownTurnState } from '../../src/external/turnSchema.ts';
import { MonitoringSnapshotSchema } from '../../src/monitoring/schema.ts';
import type { ExternalSession, MachineConfig, Session } from '../../src/types.ts';
import { VERSION } from '../../src/util/version.ts';
import { makeMachine } from '../helpers.ts';

export function makeApiTestEnv() {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-ag-adopt-api-'));
  const stateDir = join(root, 'state');
  const allowedDir = join(root, 'allowed');
  const outsideDir = join(root, 'outside');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const escapeLink = join(allowedDir, 'escape-link');
  symlinkSync(outsideDir, escapeLink);
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    chatEnabled: false,
    externalInventory: false,
    fleet: {},
  });
  return {
    allowedDir,
    outsideDir,
    escapeLink,
    m,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function makeCliTestEnv(chatEnabled = false) {
  const root = mkdtempSync(join(tmpdir(), 'stitchmux-ag-cli-e2e-'));
  const stateDir = join(root, 'state');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true });
  const m = makeMachine({
    rcPrefix: 'host-a',
    stateDir,
    chatEnabled,
    externalInventory: false,
    fleet: {},
  });
  return {
    root,
    stateDir,
    workspaceDir,
    m,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function makeExternal(overrides: Partial<ExternalSession> = {}): ExternalSession {
  const threadId = overrides.threadId ?? crypto.randomUUID();
  const provider = overrides.provider ?? 'antigravity';
  const host = overrides.host ?? 'host-a';
  return {
    key: overrides.key ?? `external:${provider}:${host}#${threadId}`,
    plane: 'external',
    provider,
    host,
    threadId,
    ...(overrides.profile === undefined ? {} : { profile: overrides.profile }),
    dir: overrides.dir === undefined ? '/Users/user/work/demo' : overrides.dir,
    path:
      overrides.path === undefined
        ? '/Users/user/.gemini/ag/transcript.jsonl'
        : overrides.path,
    origin: overrides.origin ?? 'cli',
    storage: overrides.storage ?? 'stored',
    writerEvidence: overrides.writerEvidence ?? 'none-observed',
    writerRuntime: overrides.writerRuntime ?? null,
    turnState:
      overrides.turnState ?? unknownTurnState('unsupported', 'unsupported-provider'),
    capabilities: overrides.capabilities ?? {
      inspect: true,
      attemptAdopt: true,
      fork: false,
      terminateAndAdopt: false,
      releaseAtSource: false,
      reasons: [],
    },
    lastActivityMs:
      overrides.lastActivityMs === undefined ? Date.now() : overrides.lastActivityMs,
    lastModel: overrides.lastModel ?? null,
    usedTokens: overrides.usedTokens ?? null,
    lastMessage: overrides.lastMessage ?? null,
    ...(overrides.title === undefined ? {} : { title: overrides.title }),
  };
}

export function makeAntigravityProfile(
  name: string,
  dataDir?: string,
): Session['profile'] {
  if (name === 'default') {
    return {
      agent: 'antigravity',
      source: 'default',
      name: 'default',
      dataDir: null,
      storage: 'default',
    };
  }
  return {
    agent: 'antigravity',
    source: 'machine',
    name,
    dataDir: dataDir ?? `/Users/user/.gemini/profiles/${name}`,
    storage: 'file',
  };
}

export function makeAntigravitySession(
  dir: string,
  threadId: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    name: overrides.name ?? 'ag-demo',
    dir,
    uuid: overrides.uuid ?? crypto.randomUUID(),
    registrationGeneration: overrides.registrationGeneration ?? crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'antigravity',
    runtime: 'native',
    nativeSession: { runtime: 'antigravity', id: threadId, version: '1.22.0' },
    promptModules: [],
    chatEnabled: overrides.chatEnabled ?? true,
    ...(overrides.profile === undefined ? {} : { profile: overrides.profile }),
    ...(overrides.appNamespace === undefined
      ? {}
      : { appNamespace: overrides.appNamespace }),
    ...(overrides.sandbox === undefined ? {} : { sandbox: overrides.sandbox }),
    ...(overrides.resourceLimits === undefined
      ? {}
      : { resourceLimits: overrides.resourceLimits }),
  };
}

export function makeClaudeSession(
  dir: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    name: overrides.name ?? 'agent-a',
    dir,
    uuid: overrides.uuid ?? crypto.randomUUID(),
    registrationGeneration: overrides.registrationGeneration ?? crypto.randomUUID(),
    flags: [],
    archived: false,
    resumeText: 'continue',
    agent: 'claude',
    promptModules: [],
    chatEnabled: overrides.chatEnabled ?? true,
  };
}

export async function expectRefusal(
  fn: () => Promise<unknown>,
  code: string,
): Promise<AppError> {
  try {
    await fn();
  } catch (error) {
    expect(AppError.is(error)).toBe(true);
    if (AppError.is(error)) {
      expect(error.code).toBe(code);
      return error;
    }
  }
  throw new Error(`Expected refusal ${code}, but call resolved`);
}

export function publishLiveSnapshot(
  m: MachineConfig,
  publisher: ControlPublisher,
  sessions: Session[],
  sequence = 1,
): void {
  const now = new Date().toISOString();
  publisher.publish(
    m,
    MonitoringSnapshotSchema.parse({
      protocol: 1,
      version: VERSION,
      generation: crypto.randomUUID(),
      sequence,
      pid: process.pid,
      rcPrefix: m.rcPrefix,
      scope: 'managed',
      observedAt: now,
      generatedAt: now,
      refreshDurationMs: 1,
      maxAgeMs: 10_000,
      limits: { items: 256, bytes: 512 * 1024 },
      omitted: 0,
      idleSleep: {
        enabled: false,
        idleAfterMinutes: 60,
        minAwakePerProfile: 1,
        checkIntervalSeconds: 60,
      },
      sessions: sessions.map((s) => ({
        plane: 'managed',
        name: s.name,
        agent: s.agent,
        uuid: s.uuid,
        rc: `${m.rcPrefix}-${s.name}`,
        address: `${m.rcPrefix}:${s.name}`,
        dir: s.dir,
        archived: s.archived,
        running: true,
        state: 'idle',
        model: null,
        modelReason: null,
        contextPercent: 10,
        statusLineRendersPerMinute: 0,
        uptimeSeconds: 5,
        startedAt: now,
        lastActivityAt: now,
        turnStartedAt: null,
        step: null,
        atPrompt: null,
        waitingFor: null,
        sleeping: false,
        pinned: false,
        memoryBytes: 1024,
        registrationGeneration: s.registrationGeneration ?? null,
        boundary: null,
        profile: { name: 'default', source: 'default' },
        observedAt: now,
      })),
    }),
  );
}
