import { expect, test } from 'bun:test';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SERVICE_MAX_TIMEOUT_MS } from '@stitchwire/client/contracts';
import { buildAntigravityDriverConfig } from '../src/agent/antigravity/acpMeta.ts';
import {
  type AgentSdk,
  claudeSdkDriverConfig,
} from '../src/agent/claude/native/driver.ts';
import {
  codexImageDir,
  ensureCodexImageDir,
  stageCodexImages,
  stagedCodexImagePointer,
} from '../src/agent/codex/owned/images.ts';
import { ownedCodexSandboxOptions } from '../src/agent/codex/owned/process.ts';
import { resolveMessageAttachments } from '../src/attachments/pins.ts';
import {
  ATTACHMENT_FINALIZE_CLIENT_TIMEOUT_MS,
  ATTACHMENT_FINALIZE_TIMEOUT_MS,
  ATTACHMENT_LIMITS,
} from '../src/attachments/reference.ts';
import { AttachmentBeginSchema } from '../src/attachments/schema.ts';
import { beginAttachmentUpload } from '../src/attachments/service.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { createInjectedControlClient } from '../src/client.ts';
import { historyImageReferences } from '../src/context/history.ts';
import { attachmentOperations } from '../src/control/operations/attachment.ts';
import type { OperationContext } from '../src/control/operations/context.ts';
import { RUNTIME_IMAGE_BYTES, runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { buildSessionProcessSandboxSpec } from '../src/runtime/processSandbox.ts';
import {
  clearProvisionalSessionOverlays,
  clearRemovedRegistrationState,
} from '../src/session/registrationState.ts';
import { updateSessionUuid, writeSessionsUnlocked } from '../src/session/registry.ts';
import { attachmentFixture, digest, pin, upload } from './attachments-fixture.test.ts';
import { instance, standIn } from './helpers/present.ts';
import { makePeer, makeSession } from './helpers.ts';

const SIX_MIB = 6 * 1024 * 1024;

test('finalize is given the whole decoder deadline, not a shorter call bound', async () => {
  let timeoutMs: number | undefined;
  const capture = {
    run: async (_key: unknown, _work: unknown, options?: { timeoutMs?: number }) => {
      timeoutMs = options?.timeoutMs;
      return undefined;
    },
  };
  const operations = attachmentOperations(
    standIn<OperationContext>({
      m: {},
      mutations: capture,
      reads: capture,
    }),
  );
  await operations.attachmentFinalize(
    { target: makePeer(), uploadId: crypto.randomUUID() },
    standIn({}),
  );
  expect(timeoutMs).toBe(ATTACHMENT_FINALIZE_TIMEOUT_MS);
  expect(ATTACHMENT_FINALIZE_TIMEOUT_MS).toBeGreaterThan(
    ATTACHMENT_LIMITS.decodeDeadlineMs,
  );
});

test('every client of the contract waits for finalize longer than the daemon may take', async () => {
  expect(ATTACHMENT_FINALIZE_CLIENT_TIMEOUT_MS).toBeGreaterThan(
    ATTACHMENT_FINALIZE_TIMEOUT_MS,
  );
  // And no longer than the service transport lets any call take.
  expect(ATTACHMENT_FINALIZE_CLIENT_TIMEOUT_MS).toBeLessThanOrEqual(
    SERVICE_MAX_TIMEOUT_MS,
  );
  // A client whose own default is far shorter than a decode still waits for this endpoint: the
  // answer comes after 200 ms against a 50 ms default.
  const reference = {
    id: crypto.randomUUID(),
    digest: 'a'.repeat(64),
    mediaType: 'image/png',
    bytes: 1,
    width: 1,
    height: 1,
  };
  const client = createInjectedControlClient(
    (_input, init) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(reference)), 200);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
    50,
  );
  const target = {
    kind: 'managed' as const,
    source: 'stitchmux' as const,
    machine: 'host-a',
    agent: 'codex' as const,
    session: 'agent-a',
    threadId: crypto.randomUUID(),
  };
  await expect(
    client['attachment.finalize']({ target, uploadId: crypto.randomUUID() }),
  ).resolves.toMatchObject({ id: reference.id });
});

test('each runtime declares one image bound, and the store never takes more than any runtime', () => {
  for (const agent of ['claude', 'codex', 'opencode', 'custom', 'antigravity'] as const) {
    const declared = runtimeCapabilities({ agent, runtime: 'native' }).imageMaxBytes;
    expect(declared).toBe(RUNTIME_IMAGE_BYTES[agent]);
    expect(declared).toBeLessThanOrEqual(ATTACHMENT_LIMITS.imageBytes);
  }
  // The two inline drivers are narrower than the store: the case the bound exists for.
  expect(RUNTIME_IMAGE_BYTES.claude).toBeLessThan(SIX_MIB);
  expect(RUNTIME_IMAGE_BYTES.antigravity).toBeLessThan(SIX_MIB);
  expect(RUNTIME_IMAGE_BYTES.codex).toBeGreaterThan(SIX_MIB);
});

test('the Claude and Antigravity drivers are handed the bound admission enforces', async () => {
  const f = await attachmentFixture();
  const claude = makeSession({
    agent: 'claude',
    runtime: 'native',
    name: 'claude-agent',
    dir: f.root,
    nativeSession: {
      runtime: 'claude',
      id: crypto.randomUUID(),
      version: 'claude-agent-sdk',
    },
  });
  const sdk: AgentSdk = { query: () => standIn({}) };
  expect(
    claudeSdkDriverConfig({ m: f.machine, session: claude, sdk }).maxImageBytes,
  ).toBe(runtimeCapabilities(claude).imageMaxBytes);
  const antigravity = makeSession({
    agent: 'antigravity',
    runtime: 'native',
    name: 'antigravity-agent',
    dir: f.root,
  });
  const config = buildAntigravityDriverConfig({
    m: f.machine,
    session: antigravity,
    executable: '/bin/true',
    dirFlags: [],
    dataDir: join(f.root, 'antigravity'),
    extraEnv: {},
    delegated: null,
    sandboxProfile: undefined,
    resolveFile: async () => new Uint8Array(),
  });
  expect(config.maxImageBytes).toBe(runtimeCapabilities(antigravity).imageMaxBytes);
});

test('attachment.begin refuses an image the target runtime cannot take, and only that', async () => {
  const f = await attachmentFixture();
  const claude = makeSession({
    agent: 'claude',
    runtime: 'native',
    name: 'claude-agent',
    dir: f.root,
    registrationGeneration: crypto.randomUUID(),
    nativeSession: {
      runtime: 'claude',
      id: crypto.randomUUID(),
      version: 'claude-agent-sdk',
    },
  });
  await writeSessionsUnlocked(f.machine, [f.session, claude]);
  const begin = (target: typeof f.target, totalBytes: number) =>
    beginAttachmentUpload(
      f.machine,
      f.principal,
      {
        target,
        uploadId: crypto.randomUUID(),
        mediaType: 'image/png',
        totalBytes,
        digest: 'a'.repeat(64),
      },
      f.signal,
    );
  const claudeTarget = managedPeer(f.machine.rcPrefix, claude);
  await expect(begin(claudeTarget, SIX_MIB)).rejects.toMatchObject({ code: 'TOO_LARGE' });
  // Positive controls: the same size for a runtime that takes it, and the largest size Claude takes.
  await expect(begin(f.target, SIX_MIB)).resolves.toMatchObject({ totalBytes: SIX_MIB });
  await expect(begin(claudeTarget, RUNTIME_IMAGE_BYTES.claude)).resolves.toMatchObject({
    totalBytes: RUNTIME_IMAGE_BYTES.claude,
  });
  // Past the largest image any runtime takes, the request still parses and the answer is the same
  // TOO_LARGE naming both sizes, not a validation error.
  const nine = 9 * 1024 * 1024;
  const wire = AttachmentBeginSchema.parse({
    target: f.target,
    uploadId: crypto.randomUUID(),
    mediaType: 'image/png',
    totalBytes: nine,
    digest: 'a'.repeat(64),
  });
  const refusal = await beginAttachmentUpload(
    f.machine,
    f.principal,
    wire,
    f.signal,
  ).catch((error: unknown) => error);
  expect(refusal).toMatchObject({ code: 'TOO_LARGE', status: 413 });
  expect(instance(refusal, Error).message).toContain(`${nine} bytes`);
  expect(instance(refusal, Error).message).toContain(
    `${RUNTIME_IMAGE_BYTES.codex} bytes`,
  );
});

test('Codex is handed a staged copy outside the state directory that its sandbox mounts', async () => {
  const f = await attachmentFixture();
  const sandboxed = { ...f.session, sandbox: 'workspace-strict' as const };
  await writeSessionsUnlocked(f.machine, [sandboxed]);
  const reference = await upload(f);
  const messageId = crypto.randomUUID();
  await pin(f, messageId, [reference], async () => true);
  const resolved = await resolveMessageAttachments(
    f.machine,
    sandboxed,
    messageId,
    [reference],
    f.signal,
  );
  const [path] = await stageCodexImages(sandboxed, resolved);
  if (path === undefined) throw new Error('No staged image');
  const state = realpathSync(f.machine.stateDir);
  expect(realpathSync(path).startsWith(`${state}/`)).toBe(false);
  expect(digest(readFileSync(path))).toBe(reference.digest);
  expect(lstatSync(path).mode & 0o077).toBe(0);
  // The options the owned App Server is really started with.
  const spec = buildSessionProcessSandboxSpec(
    f.machine,
    sandboxed,
    ownedCodexSandboxOptions(f.machine, sandboxed, {
      profile: 'workspace-strict',
      executable: process.execPath,
      socket: join(f.root, 'codex.sock'),
      envKeys: [],
    }),
  );
  expect(spec.denyPaths).toContain(state);
  expect(spec.readOnlyPaths).toContain(realpathSync(codexImageDir(sandboxed)));
  // A history entry naming the staged file maps back to the reference, also from another
  // session's directory (a fork), but only for references this session's pins reach.
  expect(stagedCodexImagePointer(path)).toBe(`${reference.id}.png`);
  const forkPath = join(
    codexImageDir({ uuid: crypto.randomUUID() }),
    `${reference.id}.png`,
  );
  expect(
    (await historyImageReferences(f.machine, sandboxed, [path, forkPath], f.signal)).map(
      (row) => row.id,
    ),
  ).toEqual([reference.id, reference.id]);
  expect(
    stagedCodexImagePointer(join(f.machine.stateDir, `${reference.id}.png`)),
  ).toBeNull();
});

test('a promoted Codex session stages where its sandbox mounted before promotion, and leaves no directory', async () => {
  const f = await attachmentFixture();
  const generation = f.session.registrationGeneration;
  if (generation === undefined)
    throw new Error('The fixture session has no registration');
  // Bootstrap starts the App Server under a provisional uuid equal to the generation, and the row
  // is promoted to the thread id Codex assigned once admitted.
  const sandboxed = { ...f.session, sandbox: 'workspace-strict' as const };
  const provisional = { ...sandboxed, uuid: generation };
  const promoted = { ...sandboxed, uuid: crypto.randomUUID() };
  const mounted = ownedCodexSandboxOptions(f.machine, provisional, {
    profile: 'workspace-strict',
    executable: process.execPath,
    socket: join(f.root, 'codex.sock'),
    envKeys: [],
  }).readOnlyPaths;
  const reference = await upload(f);
  const messageId = crypto.randomUUID();
  await pin(f, messageId, [reference], async () => true);
  const resolved = await resolveMessageAttachments(
    f.machine,
    f.session,
    messageId,
    [reference],
    f.signal,
  );
  await writeSessionsUnlocked(f.machine, [promoted]);
  const [path] = await stageCodexImages(promoted, resolved);
  if (path === undefined) throw new Error('No staged image');
  expect(mounted).toEqual([dirname(path)]);
  const root = dirname(dirname(path));
  const leftovers = () =>
    readdirSync(root).filter((key) => key === generation || key === promoted.uuid);

  // Following a fork re-pins the same registration: the directory its running process mounted stays.
  await updateSessionUuid(f.machine, promoted.name, crypto.randomUUID());
  expect(existsSync(path)).toBe(true);
  // Removing the session leaves neither the registration's nor the thread's directory.
  clearRemovedRegistrationState(f.machine, promoted);
  expect(leftovers()).toEqual([]);

  // A start rolled back before promotion: the cleanup names only the provisional uuid.
  ensureCodexImageDir(provisional);
  clearProvisionalSessionOverlays(f.machine, {
    name: provisional.name,
    uuid: generation,
    agent: 'codex',
    sandbox: provisional.sandbox,
  });
  expect(leftovers()).toEqual([]);

  // A row older than generations staged under its uuid; heal then gave it a generation.
  const { registrationGeneration: _, ...legacy } = promoted;
  const [legacyPath] = await stageCodexImages(legacy, resolved);
  if (legacyPath === undefined) throw new Error('No staged image');
  clearRemovedRegistrationState(f.machine, promoted);
  expect(existsSync(dirname(legacyPath))).toBe(false);
});
