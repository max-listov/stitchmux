import { describe, expect, test } from 'bun:test';
import {
  executeSlashCommand,
  type SlashCommandContext,
} from '../src/tui/native/commands.ts';
import { createInitialNativeClientState } from '../src/tui/native/state.ts';
import type { NativeClientState } from '../src/tui/native/types.ts';
import {
  createMockTransport,
  fullCapabilities,
  GEN_1,
  IDLE_REV,
  makeCmdContext,
  makeTranscript,
  NOW,
  REG_1,
  SUB_ID,
  TARGET,
} from './helpers/nativeClientStateFixture.ts';

describe('slash commands — lifecycle, controls & capabilities (src/tui/native/commands.ts)', () => {
  test('/sleep checks checkIdle first (blocks when ineligible; passes 64-hex revision when eligible)', async () => {
    const sleepCalls: Array<{
      revision: string;
      registrationGeneration: string;
      operationId: string;
    }> = [];
    const baseState: NativeClientState = {
      ...createInitialNativeClientState({
        target: TARGET,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      generation: GEN_1,
    };

    const tIneligible = createMockTransport({
      checkIdle: async () => ({
        target: TARGET,
        registrationGeneration: REG_1,
        revision: IDLE_REV,
        generation: GEN_1,
        observedAt: NOW,
        eligible: false,
        reason: 'active turn in progress',
        run: 'active',
        queue: 0,
        approvals: 0,
        children: 0,
        background: 0,
        processes: [],
      }),
      sleepSession: async (inp) => {
        sleepCalls.push(inp);
        return {
          target: TARGET,
          registrationGeneration: REG_1,
          operationId: inp.operationId,
          state: 'sleeping',
          release: 'processReleased',
          nativeId: 'native-1',
          duplicate: false,
        };
      },
    });
    const r1 = makeCmdContext(baseState, tIneligible);
    await executeSlashCommand({ name: 'sleep', args: '' }, r1.ctx);
    expect(sleepCalls).toHaveLength(0);
    expect(r1.notices[0]?.text).toContain('active turn in progress');

    const tEligible = createMockTransport({
      checkIdle: async () => ({
        target: TARGET,
        registrationGeneration: REG_1,
        revision: IDLE_REV,
        generation: GEN_1,
        observedAt: NOW,
        eligible: true,
        reason: null,
        run: 'idle',
        queue: 0,
        approvals: 0,
        children: 0,
        background: 0,
        processes: [],
      }),
      sleepSession: async (inp) => {
        sleepCalls.push(inp);
        return {
          target: TARGET,
          registrationGeneration: REG_1,
          operationId: inp.operationId,
          state: 'sleeping',
          release: 'processReleased',
          nativeId: 'native-1',
          duplicate: false,
        };
      },
    });
    const r2 = makeCmdContext(baseState, tEligible);
    await executeSlashCommand({ name: 'sleep', args: '' }, r2.ctx);
    expect(sleepCalls).toEqual([
      {
        registrationGeneration: REG_1,
        revision: IDLE_REV,
        operationId: expect.any(String),
      },
    ]);
    expect(r2.slept()).toBe(true);
  });

  test('/mode, /compact, /chat, /subagents, /wake, and /cmd escape honor capabilities and CAS', async () => {
    const calls: string[] = [];
    const baseState: NativeClientState = {
      ...createInitialNativeClientState({
        target: TARGET,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      generation: GEN_1,
      driverCapabilities: fullCapabilities('claude'),
      subagents: [
        {
          conversationId: SUB_ID,
          parentSessionId: TARGET.threadId,
          role: 'Explorer',
          typeName: 'research',
          agentName: null,
          state: 'working',
          stepCount: 2,
          nestingDepth: 1,
          directInput: false,
          activeStep: null,
        },
      ],
    };

    const transport = createMockTransport({
      readPermission: async () => ({
        target: TARGET,
        supported: ['default', 'plan', 'acceptEdits'],
        native: { mode: 'default', observedAt: NOW },
      }),
      updatePermission: async (inp) => {
        calls.push(`mode:${inp.expectedMode}->${inp.mode}`);
        return {
          target: TARGET,
          supported: ['default', 'plan', 'acceptEdits'],
          native: { mode: inp.mode, observedAt: NOW },
        };
      },
      compactContext: async (inp) => {
        calls.push(`compact:${inp.generation}`);
        return {
          target: TARGET,
          registrationGeneration: REG_1,
          operation: {
            operationId: inp.operationId,
            generation: inp.generation,
            state: 'completed',
            revision: 1,
            createdAt: 1,
            updatedAt: 2,
          },
        };
      },
      setChatEnabled: async (enabled) => {
        calls.push(`chat:${String(enabled)}`);
        return { target: TARGET, override: enabled, chatEnabled: enabled ?? false };
      },
      wakeSession: async (inp) => {
        calls.push(`wake:${inp.registrationGeneration}`);
        return {
          target: TARGET,
          registrationGeneration: REG_1,
          operationId: inp.operationId,
          state: 'awake',
          release: 'processReleased',
          nativeId: 'native-1',
          duplicate: false,
        };
      },
      readTranscript: async (inp) => {
        calls.push(`sub-tr:${inp.agent ?? ''}`);
        return makeTranscript([]);
      },
      runCommand: async (inp) => {
        calls.push(`cmd:${inp.command}:${inp.args ?? ''}`);
        return {
          target: TARGET,
          accepted: true,
          text: `/${inp.command}`,
          turnId: 'turn-99',
        };
      },
    });

    const r = makeCmdContext(baseState, transport, [
      { name: 'help', description: 'Native help', argumentHint: '', aliases: [] },
      { name: 'review', description: 'Review', argumentHint: '[path]', aliases: ['rev'] },
    ]);
    await executeSlashCommand({ name: 'mode', args: 'plan' }, r.ctx);
    await executeSlashCommand({ name: 'compact', args: '' }, r.ctx);
    await executeSlashCommand({ name: 'chat', args: 'on' }, r.ctx);
    await executeSlashCommand({ name: 'chat', args: 'off' }, r.ctx);
    await executeSlashCommand({ name: 'chat', args: 'default' }, r.ctx);
    await executeSlashCommand({ name: 'wake', args: '' }, r.ctx);
    await executeSlashCommand({ name: 'subagents', args: '12345678' }, r.ctx);
    await executeSlashCommand({ name: 'cmd', args: 'help --full' }, r.ctx);
    await executeSlashCommand({ name: 'rev', args: 'src' }, r.ctx);

    expect(calls).toEqual([
      'mode:default->plan',
      `compact:${GEN_1}`,
      'chat:true',
      'chat:false',
      'chat:null',
      `wake:${REG_1}`,
      `sub-tr:${SUB_ID}`,
      'cmd:help:--full',
      'cmd:review:src',
    ]);
    expect(r.woke()).toBe(true);
  });

  test('view toggles (/detail, /verbose, /reasoning, /plan, /help, /detach) dispatch actions and list native commands', async () => {
    const baseState: NativeClientState = {
      ...createInitialNativeClientState({
        target: TARGET,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      generation: GEN_1,
    };
    const transport = createMockTransport();
    const baseCtx = makeCmdContext(baseState, transport);

    const detailLog: Array<'compact' | 'verbose'> = [];
    const reasoningLog: boolean[] = [];
    let planToggled = 0;
    let detached = 0;
    const viewNotices: string[] = [];
    const viewCtx: SlashCommandContext = {
      transport,
      state: baseState,
      nativeCommands: [
        { name: 'review', description: 'Review', argumentHint: '', aliases: [] },
      ],
      actions: {
        ...baseCtx.ctx.actions,
        addNotice: (t) => viewNotices.push(t),
        setDetail: (d) => {
          detailLog.push(d);
        },
        setShowReasoning: (v) => {
          reasoningLog.push(v);
        },
        togglePlan: () => {
          planToggled += 1;
        },
        detach: () => {
          detached += 1;
        },
      },
    };
    await executeSlashCommand({ name: 'detail', args: 'verbose' }, viewCtx);
    await executeSlashCommand({ name: 'detail', args: 'compact' }, viewCtx);
    await executeSlashCommand({ name: 'verbose', args: '' }, viewCtx);
    expect(detailLog).toEqual(['verbose', 'compact', 'verbose']);
    await executeSlashCommand({ name: 'reasoning', args: 'on' }, viewCtx);
    await executeSlashCommand({ name: 'reasoning', args: 'off' }, viewCtx);
    await executeSlashCommand({ name: 'reasoning', args: '' }, viewCtx);
    expect(reasoningLog).toEqual([true, false, true]);
    await executeSlashCommand({ name: 'plan', args: '' }, viewCtx);
    expect(planToggled).toBe(1);
    await executeSlashCommand({ name: 'help', args: '' }, viewCtx);
    expect(viewNotices.at(-1)).toContain('/model');
    expect(viewNotices.at(-1)).toContain('/review');
    await executeSlashCommand({ name: 'detach', args: '' }, viewCtx);
    expect(detached).toBe(1);
  });

  test('capability-false refusals execute zero transport calls and emit warnings', async () => {
    const baseState: NativeClientState = {
      ...createInitialNativeClientState({
        target: TARGET,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      generation: GEN_1,
    };

    let unexpectedCalls = 0;
    const strictTransport = createMockTransport({
      readPermission: async () => {
        unexpectedCalls += 1;
        throw new Error('must not call');
      },
      compactContext: async () => {
        unexpectedCalls += 1;
        throw new Error('must not call');
      },
      readTranscript: async () => {
        unexpectedCalls += 1;
        throw new Error('must not call');
      },
      runCommand: async () => {
        unexpectedCalls += 1;
        throw new Error('must not call');
      },
    });
    const noCapsState: NativeClientState = {
      ...baseState,
      driverCapabilities: {
        ...fullCapabilities('claude'),
        permissionModes: false,
        compaction: false,
        commandCatalog: false,
        subagents: { observe: false, transcript: false, directInput: false },
      },
    };
    const capCtx = makeCmdContext(noCapsState, strictTransport);
    await executeSlashCommand({ name: 'mode', args: 'plan' }, capCtx.ctx);
    await executeSlashCommand({ name: 'compact', args: '' }, capCtx.ctx);
    await executeSlashCommand({ name: 'subagents', args: SUB_ID }, capCtx.ctx);
    await executeSlashCommand({ name: 'cmd', args: 'review' }, capCtx.ctx);
    await executeSlashCommand({ name: 'review', args: '' }, capCtx.ctx);
    expect(unexpectedCalls).toBe(0);
    expect(capCtx.notices).toHaveLength(5);
    expect(capCtx.notices.every((n) => n.level === 'warn')).toBe(true);
  });
});
