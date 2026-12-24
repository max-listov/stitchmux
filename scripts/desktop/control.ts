import type { Handlers } from 'stitchkit/server';
import type { controlContract } from '../../src/control/schema/contract.ts';
import { refusals } from '../../src/control/schema/refusals.ts';
import type { ManagedPeer } from '../../src/types.ts';
import { transcript } from './conversation.ts';
import {
  ago,
  capabilities,
  controlRow,
  digest,
  HERE,
  type Invented,
  isRunning,
  NOW,
  peerOf,
  uuid,
} from './data.ts';
import { faceOf, picture } from './faces.ts';
import { fleet, snapshot } from './fleet.ts';
import { letters } from './letters.ts';
import { accepted, all, at, live, registration, removed, sleepUntil } from './state.ts';
import { pace, usage } from './usage.ts';

const lifecycle = (target: ManagedPeer, change: Partial<Invented>) => {
  live.set(at(target).name, change);
  return accepted(target);
};
const optionsOf = (session: Invented) => {
  const selection = controlRow(session).selection;
  if (!selection)
    throw refusals.errors.UNSUPPORTED({ message: 'This runtime has no selection' });
  return selection;
};
const permission = new Map<
  string,
  'default' | 'plan' | 'acceptEdits' | 'bypassPermissions'
>();
const modes = ['default', 'plan', 'acceptEdits', 'bypassPermissions'] as const;
const permissionOf = (target: ManagedPeer) => ({
  target,
  native: { mode: permission.get(target.session) ?? 'acceptEdits', observedAt: ago(0) },
  supported: [...modes],
});
const servers = new Map<string, 'connected' | 'failed' | 'disabled'>([
  ['browser', 'connected'],
  ['database', 'failed'],
]);
const uploads = new Map<
  string,
  { type: 'image/png' | 'image/jpeg'; total: number; got: number; digest: string }
>();
const uploading = (id: string) => {
  const upload = uploads.get(id);
  if (!upload) throw refusals.errors.NOT_FOUND({ message: 'No such upload' });
  return {
    uploadId: id,
    receivedBytes: upload.got,
    totalBytes: upload.total,
    expiresAt: sleepUntil(10),
    phase: 'uploading' as const,
  };
};
const created = (name: string, agent: Invented['agent'], dir: string) => {
  const session: Invented = {
    name,
    agent,
    dir,
    model: ['claude-opus-5-6', 'Opus 5.6'],
    state: 'idle',
    context: 0,
    minutes: 0,
  };
  live.sessions.set(name, session);
  removed.delete(name);
  live.changed();
  return session;
};

export const control: Partial<Handlers<typeof controlContract.endpoints>> = {
  'fleet.list': fleet,
  'session.list': snapshot,
  'session.get': ({ input }) => controlRow(at(input.target)),
  'identity.list': () => ({
    sessions: all().map((session) => ({
      address: `${session.machine ?? HERE}:${session.name}`,
      machine: session.machine ?? HERE,
      name: session.name,
      provider: session.agent,
      title: session.name,
      dir: session.dir,
      repository: session.project ? `example/${session.project}` : null,
      ...(session.project
        ? {
            project: session.project,
            ...faceOf(session.project),
            checkouts: [
              {
                dir: session.dir,
                repository: `example/${session.project}`,
                role: 'primary',
                current: true,
              },
            ],
          }
        : {}),
      archived: session.archived === true,
      running: isRunning(session),
      conversation: peerOf(session).threadId,
      conversations: [
        {
          id: peerOf(session).threadId,
          current: true,
          firstAt: ago(20_000),
          lastAt: ago(3),
        },
      ],
      createdAt: ago(20_000),
      lastActivityAt: ago(3),
    })),
    machines: [],
  }),
  'project.picture': ({ input }) => picture(input.sha256),
  'transcript.read': ({ input }) => transcript(at(input.target), input),
  'native.read': ({ input }) =>
    live.native(at(input.target), input.cursor?.sequence ?? 0),
  'terminal.prompt': ({ input }) => {
    const waits = at(input.target).state === 'prompt';
    return {
      target: input.target,
      observationId: waits ? uuid('observation') : null,
      expiresAt: waits ? sleepUntil(1) : null,
      menu: waits
        ? {
            kind: 'unrecognised',
            title: 'Do you want to proceed?',
            options: [
              { id: '1', label: 'Yes' },
              { id: '2', label: 'No' },
            ],
            selected: 0,
            detail:
              'bun run tiles:build --zoom 14\nrm -rf $OUT/*; ls tiles | tail -3\n\nDangerous rm operation on possibly-empty variable path: $OUT/*',
            permission: { hiddenLines: 4, autoDenySeconds: 96 },
          }
        : null,
    };
  },
  'terminal.respond': ({ input }) => {
    live.set(at(input.target).name, { state: 'idle', ask: '' });
    return {
      target: input.target,
      observationId: input.observationId,
      optionId: input.optionId,
      outcome: 'submitted',
    };
  },
  'terminal.model': ({ input }) => {
    const session = at(input.target);
    live.set(session.name, {
      model: [session.model[0], input.model],
      effort: input.effort ?? session.effort ?? 'high',
    });
    return { ...input, said: `Set model to ${input.model} for this session only` };
  },
  'terminal.interrupt': ({ input }) => {
    live.set(at(input.target).name, { state: 'idle' });
    return { target: input.target, outcome: 'interrupted' };
  },
  'message.send': ({ input }) => {
    const session = at(input.target);
    void live.reply(session.name, input.body ?? '', input.messageId);
    return {
      messageId: input.messageId,
      origin: {
        ingress: 'local-control',
        actor: 'human',
        assurance: 'application-attested',
        application: null,
      },
      notification: 'conversation',
      registrationGeneration: input.registrationGeneration ?? null,
      accepted: true,
      duplicate: false,
      turnOptions: null,
      ...(session.name === 'atlas-routes'
        ? {
            deliveryHold: {
              messageId: input.messageId,
              kind: 'rate-limited' as const,
              reason: 'The plan window is used up',
              since: ago(20),
            },
          }
        : {}),
    };
  },
  'message.pending': ({ input }) => ({
    items:
      at(input.target).name === 'checkout-flow'
        ? [
            {
              messageId: uuid('pending'),
              ts: ago(2),
              from: `stitchmux/claude@${HERE}:storefront-docs`,
              body: 'The guide is updated. Is the coupon field still called “Promo code”?',
              defer: true,
              task: 'search-guide',
              notBefore: null,
              cancellable: true,
              hurryable: true,
            },
          ]
        : [],
  }),
  'message.now': ({ input }) => ({ messageId: input.messageId, outcome: 'now' }),
  'message.cancel': ({ input }) => ({ messageId: input.messageId, outcome: 'cancelled' }),
  'session.keys': ({ input }) => {
    void live.reply(at(input.target).name, input.text, null);
    return accepted(input.target);
  },
  'turn.steer': ({ input }) => {
    void live.reply(at(input.target).name, input.body ?? '', null);
    return {
      protocol: 1,
      operationId: input.operationId,
      registrationGeneration: input.registrationGeneration,
      generation: input.generation,
      turnId: input.expectedTurnId,
      clientUserMessageId: `steer:${input.operationId}`,
      state: 'submitted',
      observedAt: ago(0),
      target: input.target,
    };
  },
  'turn.interrupt': ({ input }) => lifecycle(input.target, { state: 'idle' }),
  'native.respond': ({ input }) => {
    live.answer(input.requestId);
    live.changed();
    return {
      operationId: input.operationId,
      requestId: input.requestId,
      outcome: 'submitted',
    };
  },
  'attachment.begin': ({ input }) => {
    uploads.set(input.uploadId, {
      type: input.mediaType,
      total: input.totalBytes,
      got: 0,
      digest: input.digest,
    });
    return uploading(input.uploadId);
  },
  'attachment.chunk': ({ input }) => {
    const upload = uploads.get(input.uploadId);
    if (upload?.got !== input.offset)
      throw refusals.errors.VALIDATION_ERROR({
        message: 'The part does not continue the upload',
      });
    upload.got += Buffer.from(input.data, 'base64').length;
    return uploading(input.uploadId);
  },
  'attachment.finalize': ({ input }) => {
    const upload = uploads.get(input.uploadId);
    if (!upload || upload.got !== upload.total)
      throw refusals.errors.VALIDATION_ERROR({ message: 'The upload is not complete' });
    return {
      id: input.uploadId,
      digest: upload.digest,
      mediaType: upload.type,
      bytes: upload.total,
      width: 1,
      height: 1,
    };
  },
  'attachment.cancel': ({ input }) => ({ uploadId: input.uploadId, cancelled: true }),
  'session.start': ({ input }) =>
    lifecycle(input.target, { state: 'idle', sleeping: false, archived: false }),
  'session.restart': ({ input }) =>
    lifecycle(input.target, { state: 'idle', sleeping: false }),
  'session.stop': ({ input }) => ({
    ...lifecycle(input.target, { state: 'stopped' }),
    stopped: true,
    lingering: null,
    remainingBackgroundPids: [4242],
  }),
  'session.archive': ({ input }) => {
    lifecycle(input.target, { state: 'stopped', archived: true });
    return { target: input.target, archived: true, duplicate: false, stopped: true };
  },
  'session.remove': ({ input }) => {
    removed.add(at(input.target).name);
    live.changed();
    return { ...accepted(input.target), stopped: true, lingering: null };
  },
  'session.idle': ({ input }) => {
    const session = at(input.target);
    return {
      target: input.target,
      registrationGeneration: registration(session),
      revision: digest(session.name),
      generation: null,
      observedAt: ago(0),
      eligible: session.state === 'idle',
      reason: session.state === 'idle' ? null : 'A turn is running',
      run: 'idle',
      queue: 0,
      approvals: 0,
      children: 0,
      background: 0,
      processes: [],
    };
  },
  'session.sleep': ({ input }) => {
    const session = at(input.target);
    if (session.pinned && !input.forcePolicy)
      throw refusals.errors.PINNED_SESSION({ message: 'The session is pinned awake' });
    if (session.state !== 'idle')
      throw refusals.errors.NOT_IDLE({ message: 'A turn is running' });
    live.set(session.name, { sleeping: true });
    return {
      target: input.target,
      registrationGeneration: registration(session),
      operationId: input.operationId,
      state: 'sleeping',
      release: 'processReleased',
      nativeId: null,
      duplicate: false,
    };
  },
  'session.wake': ({ input }) => {
    const session = live.set(at(input.target).name, { sleeping: false, state: 'idle' });
    return {
      target: input.target,
      registrationGeneration: registration(session),
      operationId: input.operationId,
      state: 'awake',
      release: 'unsupported',
      nativeId: null,
      duplicate: false,
    };
  },
  'session.sleep-idle': ({ input }) => ({
    machine: HERE,
    dryRun: input.dryRun === true,
    receipts: all()
      .filter((session) => (session.machine ?? HERE) === HERE && isRunning(session))
      .map((session) => ({
        target: peerOf(session),
        outcome:
          session.state === 'idle' ? (input.dryRun ? 'would-sleep' : 'slept') : 'skipped',
        code: session.state === 'idle' ? null : 'NOT_IDLE',
        reason: session.state === 'idle' ? null : 'A turn is running',
      })),
  }),
  'session.pin': ({ input }) => {
    live.set(at(input.target).name, { pinned: input.pinned });
    return { target: input.target, pinned: input.pinned };
  },
  'session.chat': ({ input }) => ({
    target: at(input.target) && input.target,
    override: input.enabled,
    chatEnabled: input.enabled === true,
  }),
  'session.rename': ({ input }) => {
    const session = at(input.target);
    const target = { ...input.target, session: input.newName };
    // A renamed session keeps its conversation; here the thread follows from the name.
    live.sessions.delete(session.name);
    live.sessions.set(input.newName, { ...session, name: input.newName });
    live.changed();
    return { previousTarget: input.target, target, restarted: false };
  },
  'session.create': ({ input }) => {
    if (live.sessions.has(input.name) && !removed.has(input.name))
      throw refusals.errors.VALIDATION_ERROR({
        message: `Session '${input.name}' already exists`,
      });
    const session = created(input.name, input.runtime ?? 'claude', input.workspace);
    return {
      requestId: input.requestId,
      target: peerOf(session),
      workspace: session.dir,
      registrationGeneration: registration(session),
      duplicate: false,
    };
  },
  'session.fork': ({ input }) => {
    const session = created(input.name, input.target.agent, at(input.target).dir);
    return {
      requestId: input.requestId,
      target: peerOf(session),
      source: input.target,
      workspace: session.dir,
      registrationGeneration: registration(session),
      duplicate: false,
    };
  },
  'session.rewind': ({ input }) => {
    const files = at(input.target).name === 'checkout-flow';
    return {
      target: input.target,
      dryRun: input.dryRun === true,
      result: {
        canRewind: files,
        error: files ? null : 'No file was changed after this message',
        filesChanged: files ? ['/Users/user/code/storefront/cart/totals.ts'] : [],
        insertions: files ? 14 : null,
        deletions: files ? 6 : null,
        skippedLinks: null,
      },
    };
  },
  'context.compact': ({ input }) => ({
    target: input.target,
    registrationGeneration: input.registrationGeneration,
    operation: {
      operationId: input.operationId,
      generation: input.generation,
      state: 'queued',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
  }),
  'model.list': ({ input }) => {
    const model = (
      id: string,
      displayName: string,
      description: string,
      isDefault = false,
    ) => ({
      provider: 'anthropic',
      id,
      displayName,
      description,
      hidden: false,
      isDefault,
      inputModalities: ['text', 'image'],
      serviceTiers: [],
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max'].map(
        (reasoningEffort) => ({
          reasoningEffort,
          description: '',
        }),
      ),
      defaultReasoningEffort: 'high',
      variants: ['standard', 'fast'],
    });
    const first = !input.cursor;
    return {
      ...(input.target ? { target: input.target } : {}),
      source: {
        kind: 'session',
        machine: HERE,
        provider: 'anthropic',
        providerLabel: null,
        runtime: 'claude',
        observedAt: ago(1),
        freshness: 'live',
      },
      data: first
        ? [
            model('claude-opus-5-6', 'Opus 5.6', 'For the hardest work', true),
            model('claude-sonnet-5-5', 'Sonnet 5.5', 'Fast and capable'),
          ]
        : [model('claude-haiku-5-5', 'Haiku 5.5', 'For small tasks')],
      agents: ['build', 'plan'],
      nextCursor: first ? 'page-2' : null,
    };
  },
  'selection.read': ({ input }) => ({
    protocol: 1,
    registrationGeneration: input.registrationGeneration,
    current: optionsOf(at(input.target)),
  }),
  'selection.update': ({ input }) => {
    const options = input.options;
    live.set(at(input.target).name, {
      model: [options.model.model, options.model.model],
    });
    return {
      protocol: 1,
      registrationGeneration: input.registrationGeneration,
      current: { revision: input.expectedRevision + 1, options },
    };
  },
  'permission.read': ({ input }) => permissionOf(at(input.target) && input.target),
  'permission.update': ({ input }) => {
    permission.set(at(input.target).name, input.mode);
    return permissionOf(input.target);
  },
  'command.list': ({ input }) => ({
    target: input.target,
    data: [
      {
        name: 'compact',
        description: 'Summarise the conversation to free context',
        argumentHint: '[what to keep]',
        aliases: [],
      },
      {
        name: 'review',
        description: 'Review the changes in the working tree',
        argumentHint: '[path]',
        aliases: [],
      },
      {
        name: 'release-notes',
        description: 'Write notes for the next release',
        argumentHint: '',
        aliases: [],
      },
    ],
  }),
  'command.run': ({ input }) => {
    void live.reply(
      at(input.target).name,
      `/${input.command} ${input.args ?? ''}`.trim(),
      null,
    );
    return {
      target: input.target,
      accepted: true,
      turnId: 'turn-command',
      text: `/${input.command}`,
    };
  },
  'mcp.list': ({ input }) => ({
    target: input.target,
    data: [...servers].map(([name, status]) => ({
      name,
      status,
      scope: 'project',
      tools: status === 'connected' ? 14 : null,
      error: status === 'failed' ? 'Connection refused' : null,
    })),
  }),
  'mcp.control': ({ input }) => {
    servers.set(input.server, input.action === 'disable' ? 'disabled' : 'connected');
    return {
      target: input.target,
      server: input.server,
      status: servers.get(input.server) ?? 'unknown',
    };
  },
  'background.stop': ({ input }) => ({
    target: input.target,
    operationId: input.operationId,
    callId: input.callId ?? null,
    taskId: null,
    stopped: true,
    killedPids: [4242],
    remainingPids: [],
  }),
  'chat.log': ({ input }) => {
    const rows = letters(input);
    return {
      machines: [{ machine: HERE, ok: true, error: null }],
      rows,
      cursor: 'cursor-1',
      more: rows.length === input.limit,
    };
  },
  'letter.send': ({ input }) => ({
    ref: null,
    state: input.to.startsWith('laptop') ? 'undelivered' : 'accepted',
    id: uuid(input.body),
    thread: null,
    to: input.to,
    task: input.task ?? null,
    ts: ago(0),
    preview: input.body.slice(0, 60),
    from: HERE,
    notBefore: null,
    note: input.to.startsWith('laptop') ? 'The machine did not answer' : null,
  }),
  'usage.summary': ({ input }) => usage(input),
  'usage.pace': ({ input }) => pace(input.machine ?? HERE),
  'directory.list': ({ input }) => ({
    path: input.path ?? '/Users/user',
    parent: '/Users',
    entries: ['code', 'notes', 'tmp'].map((name) => ({
      name,
      kind: 'dir',
      path: `${input.path ?? '/Users/user'}/${name}`,
    })),
    nextCursor: 'more',
    total: 4,
  }),
  'runtime.list': () => ({
    runtimes: (
      [
        ['claude', 'native'],
        ['claude', 'tui'],
        ['codex', 'app-server'],
        ['antigravity', 'native'],
        ['opencode', 'native'],
      ] as const
    ).map(([runtime, mode]) => ({
      runtime,
      mode,
      availability: runtime === 'opencode' ? 'unavailable' : 'configured',
      reason: runtime === 'opencode' ? 'The opencode program was not found' : null,
      capabilities: capabilities(runtime),
    })),
  }),
  'external.discover': () => ({
    machine: HERE,
    observedAt: ago(0),
    truncated: true,
    omitted: 12,
    sessions: [
      {
        key: 'claude:1',
        provider: 'claude',
        host: HERE,
        threadId: uuid('outside 1'),
        profile: 'personal',
        dir: '/Users/user/code/recipes',
        title: 'Import the old recipe book',
        updatedAt: ago(50),
        storage: 'stored',
        origin: 'cli',
        writerEvidence: 'observed',
        writerRuntime: {
          kind: 'dedicated-cli',
          pid: 4321,
          startTime: 'Mon Dec 21 10:00:00 2026',
          processGroup: 4321,
          reason: 'It is open in a terminal',
        },
        capabilities: {
          inspect: true,
          attemptAdopt: false,
          fork: true,
          terminateAndAdopt: true,
          releaseAtSource: false,
          reasons: ['It is open in a terminal'],
        },
      },
      {
        key: 'codex:2',
        provider: 'codex',
        host: HERE,
        threadId: uuid('outside 2'),
        dir: '/Users/user/code/garden',
        title: 'Plan the watering schedule',
        updatedAt: ago(3000),
        storage: 'stored',
        origin: 'desktop',
        writerEvidence: 'none-observed',
        writerRuntime: null,
        capabilities: {
          inspect: true,
          attemptAdopt: true,
          fork: true,
          terminateAndAdopt: false,
          releaseAtSource: false,
          reasons: [],
        },
      },
    ],
  }),
  'external.history': ({ input }) => ({
    target: input.target,
    outcome: 'available',
    revision: digest('outside'),
    observedAt: ago(0),
    entries: [
      {
        id: '1',
        role: 'user',
        text: 'Read the scanned pages and make one file per recipe.',
        truncated: false,
      },
      {
        id: '2',
        role: 'assistant',
        text: 'There are 214 pages. I will start with the index, it names 180 recipes.',
        truncated: false,
      },
    ],
    nextCursor: 'more',
    truncated: false,
    omittedRecords: 0,
    earlierFiles: 0,
    sourceWindow: null,
  }),
  'external.adopt': ({ input }) => {
    const session = created('recipes', input.provider, '/Users/user/code/recipes');
    return {
      session: {
        target: peerOf(session),
        workspace: session.dir,
        registrationGeneration: registration(session),
      },
      provider: input.provider,
      threadId: input.threadId,
      mode: input.mode ?? 'cold',
      terminatedPid: input.confirmWriterPid ?? null,
      chatEnabled: true,
    };
  },
  'daemon.performance': () => ({
    basis: 'exclusive-operation-windows-and-sync-spans',
    enabled: true,
    since: ago(600),
    elapsedMs: 36_000_000,
    cpu: { userUs: 220_000_000, systemUs: 70_000_000 },
    unattributed: { userUs: 0, systemUs: 0 },
    producers: {},
    scopes: [],
  }),
};
