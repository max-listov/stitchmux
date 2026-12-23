import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeDir } from '../src/agent/claude/resume.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { appendMessage } from '../src/chat/ledger.ts';
import { chatOverrideLabel } from '../src/config/chat.ts';
import { MachineConfigSchema } from '../src/config/machineSchema.ts';
import { transcriptJson } from '../src/context/transcriptJson.ts';
import { TranscriptJsonSchema } from '../src/context/transcriptJsonSchema.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlTranscriptReadSchema } from '../src/control/schema/native.ts';
import {
  SessionChatRequestSchema,
  SessionChatResponseSchema,
} from '../src/control/schema/sessionChat.ts';
import { readControlTranscript } from '../src/control/transcript.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import {
  appendSession,
  loadSessions,
  setSessionChatEnabled,
  writeSessionsUnlocked,
} from '../src/session/registry.ts';
import { recordSentKeys } from '../src/session/sentKeys.ts';
import type { MachineConfig } from '../src/types.ts';
import {
  createBackendTestScope,
  makeHeadlessHumanMsg,
} from './helpers/nativeClientBackendFixture.ts';
import { present } from './helpers/present.ts';
import { makeChatMessage, makeMachine, makePeer, makeSession } from './helpers.ts';

const { mkRoot } = createBackendTestScope();

describe('3. sender in transcriptJson and readControlTranscript', () => {
  test('populates sender on user messages, omits sender on non-user messages, and isolates subagent sentKeys', async () => {
    const root = mkRoot('stitchmux-native-transcript-');
    const dir = join(root, 'proj');
    const projectsDir = join(root, 'projects');
    const projDir = join(projectsDir, encodeDir(dir));
    mkdirSync(projDir, { recursive: true });
    mkdirSync(dir, { recursive: true });

    const uuid = crypto.randomUUID();
    const m = makeMachine({
      projectsDir,
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
    });
    const session = makeSession({ name: 'agent-a', dir, uuid, agent: 'claude' });
    await appendSession(m, session);

    const letterId = crypto.randomUUID();
    const routedId = crypto.randomUUID();
    const target = managedPeer(m.rcPrefix, session);
    appendMessage(
      m,
      makeChatMessage({
        id: letterId,
        from: makePeer({ machine: 'host-a', session: 'agent-b' }),
        to: target,
        body: 'peer hello',
      }),
    );
    appendMessage(m, makeHeadlessHumanMsg(m, session, 'routed hello', { id: routedId }));

    const ts = new Date().toISOString();
    const lines = [
      {
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'direct person message' }],
        },
      },
      {
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `[chat from host-a:agent-b · id: ${letterId}] peer hello`,
            },
          ],
        },
      },
      {
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `[application input via service · application: stitchmux-terminal · channel: attach · attributed author: human · id: ${routedId}] routed hello`,
            },
          ],
        },
      },
      {
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'assistant reply' }],
        },
      },
    ];
    writeFileSync(
      join(projDir, `${uuid}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
    );

    const view = await transcriptJson(m, session, { tail: 20 });
    expect(TranscriptJsonSchema.safeParse(view).success).toBe(true);
    expect(view.messages).toHaveLength(4);
    expect(view.messages[0]?.sender?.verdict).toBe('person');
    expect(view.messages[1]?.sender?.verdict).toBe('session-letter');
    expect(view.messages[2]?.sender?.verdict).toBe('routed-input');
    expect('sender' in (view.messages[3] ?? {})).toBe(false);

    const overService = await readControlTranscript(
      m,
      ControlTranscriptReadSchema.parse({ target, tail: 20 }),
    );
    expect(overService.messages).toEqual(view.messages);

    // Subagent transcript passes '' (not parent session name) to senderJudge so parent sentKeys do not taint subagent user prompt
    const subagentDir = join(projDir, uuid, 'subagents');
    mkdirSync(subagentDir, { recursive: true });
    const promptText = 'subagent task text';
    recordSentKeys(m, session.name, promptText, 'cli');
    writeFileSync(
      join(subagentDir, 'agent-a1b2c3d4.jsonl'),
      `${JSON.stringify({
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: promptText }] },
      })}\n`,
    );
    const subView = await transcriptJson(m, session, { tail: 20, agent: 'a1b2c3d4' });
    expect(subView.source.available).toBe(true);
    expect(subView.messages[0]?.sender?.verdict).toBe('person');
    // Positive control: the exact same text in the parent transcript IS classified as stitchmux-keys
    writeFileSync(
      join(projDir, `${uuid}.jsonl`),
      `${JSON.stringify({
        uuid: crypto.randomUUID(),
        timestamp: ts,
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: promptText }] },
      })}\n`,
    );
    const parentKeysView = await transcriptJson(m, session, { tail: 20 });
    expect(parentKeysView.messages[0]?.sender?.verdict).toBe('stitchmux-keys');
  });
});

describe('4. terminalClient machine config schema', () => {
  test('provides strict defaults and validates remoteOrigin tokens', () => {
    const base = {
      projectsDir: '/tmp/projects',
      rcPrefix: 'host-a',
      stateDir: '/tmp/state',
      bootLabel: 'stitchmux-test',
    };
    const defaults = MachineConfigSchema.parse(base);
    expect(defaults.terminalClient).toEqual({
      autoWake: true,
      detail: 'compact',
      showReasoning: false,
      remoteOrigin: null,
    });

    const partial = MachineConfigSchema.parse({
      ...base,
      terminalClient: {
        detail: 'verbose',
        showReasoning: true,
        remoteOrigin: { applicationId: 'app-a', channelId: 'attach-1' },
      },
    });
    expect(partial.terminalClient).toEqual({
      autoWake: true,
      detail: 'verbose',
      showReasoning: true,
      remoteOrigin: { applicationId: 'app-a', channelId: 'attach-1' },
    });

    // Strictness and token validation
    expect(
      MachineConfigSchema.safeParse({
        ...base,
        terminalClient: { extra: true },
      }).success,
    ).toBe(false);
    expect(
      MachineConfigSchema.safeParse({
        ...base,
        terminalClient: { detail: 'full' },
      }).success,
    ).toBe(false);
    expect(
      MachineConfigSchema.safeParse({
        ...base,
        terminalClient: {
          remoteOrigin: { applicationId: 'bad space', channelId: 'attach' },
        },
      }).success,
    ).toBe(false);
    expect(
      MachineConfigSchema.safeParse({
        ...base,
        terminalClient: {
          remoteOrigin: { applicationId: 'app-a', channelId: 'attach', actor: 'human' },
        },
      }).success,
    ).toBe(false);
  });
});

describe('5. session.chat operation, schema, and setSessionChatEnabled AbortSignal', () => {
  test('SessionChatRequestSchema is strict, SessionChatResponseSchema strips additive keys, and both are browser-safe', async () => {
    const target = makePeer({ machine: 'host-a', session: 'agent-a' });
    expect(SessionChatRequestSchema.parse({ target, enabled: true })).toEqual({
      target,
      enabled: true,
    });
    expect(SessionChatRequestSchema.parse({ target, enabled: null })).toEqual({
      target,
      enabled: null,
    });
    expect(
      SessionChatRequestSchema.safeParse({ target, enabled: true, extra: 1 }).success,
    ).toBe(false);
    expect(
      SessionChatResponseSchema.parse({ target, override: null, chatEnabled: false }),
    ).toEqual({ target, override: null, chatEnabled: false });
    const stripped = SessionChatResponseSchema.safeParse({
      target,
      override: true,
      chatEnabled: true,
      extra: 1,
    });
    expect(stripped.success).toBe(true);
    if (stripped.success) {
      expect(stripped.data).toEqual({ target, override: true, chatEnabled: true });
      expect('extra' in stripped.data).toBe(false);
    }

    // Verify browser bundle succeeds with zero Node imports
    const built = await Bun.build({
      entrypoints: [
        join(import.meta.dir, '..', 'src', 'control', 'schema', 'sessionChat.ts'),
      ],
      target: 'browser',
      format: 'esm',
    });
    expect(built.success).toBe(true);
  });

  test('setSessionChatEnabled honors AbortSignal and operations.chat updates override, wakes observation/delivery, and refuses archived/mismatched targets', async () => {
    const root = mkRoot('stitchmux-native-session-chat-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
    });
    const active = makeSession({
      name: 'agent-a',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      registrationGeneration: crypto.randomUUID(),
    });
    const archived = makeSession({
      name: 'agent-archived',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      archived: true,
      registrationGeneration: crypto.randomUUID(),
    });
    await writeSessionsUnlocked(m, [active, archived]);

    // AbortSignal forwarded to updateSession
    const aborted = new AbortController();
    aborted.abort(new Error('aborted-test'));
    await expect(
      setSessionChatEnabled(m, active.name, true, aborted.signal),
    ).rejects.toThrow('aborted-test');
    expect(
      chatOverrideLabel(present(loadSessions(m)[0], 'loadSessions(m)[0]')),
    ).toBeNull();

    let obsWakes = 0;
    let deliveryWakes = 0;
    const publisher = new ControlPublisher(m);
    const external = new ExternalStatusPublisher(m.rcPrefix);
    const { operations } = createControlOperations(m, publisher, external, undefined, {
      wakeObservation: () => {
        obsWakes += 1;
      },
      wakeDelivery: () => {
        deliveryWakes += 1;
      },
    });

    const target = managedPeer(m.rcPrefix, active);
    const onResp = await operations.chat({ target, enabled: true });
    expect(SessionChatResponseSchema.parse(onResp)).toEqual({
      target,
      override: true,
      chatEnabled: true,
    });
    expect(obsWakes).toBe(1);
    expect(deliveryWakes).toBe(1);
    expect(chatOverrideLabel(present(loadSessions(m)[0], 'loadSessions(m)[0]'))).toBe(
      'chat override on',
    );

    const offResp = await operations.chat({ target, enabled: false });
    expect(SessionChatResponseSchema.parse(offResp)).toEqual({
      target,
      override: false,
      chatEnabled: false,
    });
    expect(obsWakes).toBe(2);
    expect(chatOverrideLabel(present(loadSessions(m)[0], 'loadSessions(m)[0]'))).toBe(
      'chat override off',
    );

    const defaultResp = await operations.chat({ target, enabled: null });
    expect(SessionChatResponseSchema.parse(defaultResp)).toEqual({
      target,
      override: null,
      chatEnabled: false,
    });
    expect(obsWakes).toBe(3);
    expect(
      chatOverrideLabel(present(loadSessions(m)[0], 'loadSessions(m)[0]')),
    ).toBeNull();

    // Inheriting machine default = true returns chatEnabled: true when override cleared
    const mDefaultOn: MachineConfig = { ...m, chatEnabled: true };
    const { operations: opsDefaultOn } = createControlOperations(
      mDefaultOn,
      new ControlPublisher(mDefaultOn),
      new ExternalStatusPublisher(mDefaultOn.rcPrefix),
    );
    expect(await opsDefaultOn.chat({ target, enabled: null })).toEqual({
      target,
      override: null,
      chatEnabled: true,
    });

    // Archived session refuses with ARCHIVED
    await expect(
      operations.chat({ target: managedPeer(m.rcPrefix, archived), enabled: true }),
    ).rejects.toMatchObject({ code: 'ARCHIVED' });

    // Mismatched threadId refuses with IDENTITY_MISMATCH
    await expect(
      operations.chat({
        target: { ...target, threadId: crypto.randomUUID() },
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
  });

  test('session.chat forwards to remote peer via runPeer and enforces App Grant default-deny FORBIDDEN', async () => {
    const root = mkRoot('stitchmux-native-chat-srv-');
    const m = makeMachine({
      stateDir: join(root, 'state'),
      rcPrefix: 'host-a',
      chatEnabled: false,
      fleet: { 'host-b': 'ssh-host-b' },
    });
    const localSession = makeSession({
      name: 'agent-local',
      dir: root,
      agent: 'antigravity',
      runtime: 'native',
      nativeSession: { runtime: 'antigravity', id: crypto.randomUUID(), version: '1' },
      registrationGeneration: crypto.randomUUID(),
      appNamespace: 'app-chat-test',
    });
    await writeSessionsUnlocked(m, [localSession]);

    const forwarded: Array<{ machine: string; argv: readonly string[]; input: unknown }> =
      [];
    const remoteTarget = makePeer({ machine: 'host-b', session: 'agent-remote' });
    const publisher = new ControlPublisher(m);
    const owned = createControlServer(m, publisher, undefined, () => m, undefined, {
      runPeer: async (_machineConfig, machine, _alias, argv, opts) => {
        const envelope = opts?.stdin ? JSON.parse(opts.stdin) : null;
        forwarded.push({ machine, argv, input: envelope?.input });
        return {
          code: 0,
          stdout: `${JSON.stringify({
            ok: true,
            result: { target: remoteTarget, override: true, chatEnabled: true },
          })}\n`,
          stderr: '',
          transportFailed: false,
          delivery: 'received' as const,
        };
      },
    });
    const sock = controlSocket(m);
    const ownerClient = createControlClient({ socket: sock });
    try {
      // 1. Peer forwarding through atTarget -> runPeer
      const fwdResp = await ownerClient['session.chat']({
        target: remoteTarget,
        enabled: true,
      });
      expect(SessionChatResponseSchema.parse(fwdResp)).toEqual({
        target: remoteTarget,
        override: true,
        chatEnabled: true,
      });
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0]).toMatchObject({
        machine: 'host-b',
        argv: ['stitchmux', '_peer-operation', 'session.chat'],
        input: { target: remoteTarget, enabled: true },
      });

      // 2. App Grant default-deny (session.chat not in default grant operations -> 403 FORBIDDEN)
      const issued = await ownerClient['grant.issue']({
        appId: 'app-chat-test',
        allowedWorkspaces: [root],
      });
      const grantClient = createControlClient({ socket: sock, grantToken: issued.token });
      try {
        await expect(
          grantClient['session.chat']({
            target: managedPeer(m.rcPrefix, localSession),
            enabled: true,
          }),
        ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
        expect(
          chatOverrideLabel(present(loadSessions(m)[0], 'loadSessions(m)[0]')),
        ).toBeNull();
      } finally {
        await grantClient.close();
      }
    } finally {
      await ownerClient.close();
      await owned.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    }
  });
});
