import { describe, expect, test } from 'bun:test';
import { executeSlashCommand } from '../src/tui/native/commands.ts';
import { createInitialNativeClientState } from '../src/tui/native/state.ts';
import type {
  ManagedPeerTarget,
  NativeClientState,
  NativeClientTransport,
} from '../src/tui/native/types.ts';
import {
  createMockTransport,
  GEN_1,
  makeCmdContext,
  NOW,
  REG_1,
  REG_C,
  REG_O,
  REMOTE_TARGET,
  TARGET,
} from './helpers/nativeClientStateFixture.ts';

describe('slash commands — /model & /effort selection (src/tui/native/commands.ts)', () => {
  test('/model and /effort enforce runtime-specific NativeTurnOptions and CAS expectedRevision', async () => {
    const updates: Array<Parameters<NativeClientTransport['updateSelection']>[0]> = [];
    const makeCatalog = (runtime: ManagedPeerTarget['agent']) => ({
      source: {
        kind: 'host' as const,
        machine: 'host-a',
        provider: 'openai',
        providerLabel: null,
        runtime,
        observedAt: NOW,
        freshness: 'live' as const,
      },
      data: [
        {
          id: 'gpt-5',
          model: 'gpt-5',
          provider: 'openai',
          displayName: 'GPT-5',
          description: 'Model',
          hidden: false,
          isDefault: true,
          inputModalities: ['text'],
          serviceTiers: [],
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: '' },
            { reasoningEffort: 'high', description: '' },
          ],
          defaultReasoningEffort: 'low',
          variants: ['fast', 'deep'],
        },
      ],
      nextCursor: null,
    });

    const codexState = createInitialNativeClientState({
      target: REMOTE_TARGET,
      isRemote: false,
      registrationGeneration: REG_C,
    });
    const codexTransport = createMockTransport({
      listModels: async () => makeCatalog('codex'),
      readSelection: async () => ({
        protocol: 1,
        registrationGeneration: REG_C,
        current: {
          revision: 7,
          options: {
            runtime: 'codex',
            model: { provider: 'openai', model: 'gpt-5' },
            mode: 'plan',
            effort: 'low',
          },
        },
      }),
      updateSelection: async (inp) => {
        updates.push(inp);
        return {
          protocol: 1,
          registrationGeneration: REG_C,
          current: { revision: 8, options: inp.options },
        };
      },
    });
    await executeSlashCommand(
      { name: 'effort', args: 'high' },
      makeCmdContext(codexState, codexTransport).ctx,
    );
    expect(updates[0]?.expectedRevision).toBe(7);
    expect(updates[0]?.options).toEqual({
      runtime: 'codex',
      model: { provider: 'openai', model: 'gpt-5' },
      mode: 'plan',
      effort: 'high',
    });

    const ocTarget: ManagedPeerTarget = { ...TARGET, agent: 'opencode' };
    const ocState = createInitialNativeClientState({
      target: ocTarget,
      isRemote: false,
      registrationGeneration: REG_O,
    });
    const ocTransport = createMockTransport({
      listModels: async () => makeCatalog('opencode'),
      readSelection: async () => ({
        protocol: 1,
        registrationGeneration: REG_O,
        current: {
          revision: 3,
          options: {
            runtime: 'opencode',
            model: { provider: 'openai', model: 'gpt-5' },
            agent: 'coder',
            variant: 'fast',
          },
        },
      }),
      updateSelection: async (inp) => {
        updates.push(inp);
        return {
          protocol: 1,
          registrationGeneration: REG_O,
          current: { revision: 4, options: inp.options },
        };
      },
    });
    await executeSlashCommand(
      { name: 'effort', args: 'deep' },
      makeCmdContext(ocState, ocTransport).ctx,
    );
    expect(updates[1]?.options).toEqual({
      runtime: 'opencode',
      model: { provider: 'openai', model: 'gpt-5' },
      agent: 'coder',
      variant: 'deep',
    });

    const customTarget: ManagedPeerTarget = { ...TARGET, agent: 'custom' };
    const customCtx = makeCmdContext(
      createInitialNativeClientState({
        target: customTarget,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      createMockTransport(),
    );
    await executeSlashCommand({ name: 'effort', args: 'high' }, customCtx.ctx);
    expect(customCtx.notices[0]?.level).toBe('warn');
    expect(customCtx.notices[0]?.text).toContain('custom');
  });

  test('/model lists catalog and matches by provider/model, displayName, and substring, warning on unknown', async () => {
    const modelUpdates: Array<Parameters<NativeClientTransport['updateSelection']>[0]> =
      [];
    const catalog = {
      source: {
        kind: 'host' as const,
        machine: 'host-a',
        provider: 'anthropic',
        providerLabel: null,
        runtime: 'claude' as const,
        observedAt: NOW,
        freshness: 'live' as const,
      },
      data: [
        {
          id: 'claude-sonnet-4',
          model: 'claude-sonnet-4',
          provider: 'anthropic',
          displayName: 'Claude Sonnet 4',
          description: 'Balanced',
          hidden: false,
          isDefault: true,
          inputModalities: ['text'],
          serviceTiers: [],
          supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }],
          defaultReasoningEffort: 'low',
        },
        {
          id: 'claude-opus-4',
          model: 'claude-opus-4',
          provider: 'anthropic',
          displayName: 'Claude Opus 4',
          description: 'Flagship',
          hidden: false,
          isDefault: false,
          inputModalities: ['text'],
          serviceTiers: [],
          supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }],
          defaultReasoningEffort: 'high',
        },
      ],
      nextCursor: null,
    };

    const transport = createMockTransport({
      listModels: async () => catalog,
      readSelection: async () => ({
        protocol: 1,
        registrationGeneration: REG_1,
        current: {
          revision: 4,
          options: {
            runtime: 'claude',
            model: { provider: 'anthropic', model: 'claude-sonnet-4' },
            effort: 'low',
          },
        },
      }),
      updateSelection: async (inp) => {
        modelUpdates.push(inp);
        return {
          protocol: 1,
          registrationGeneration: REG_1,
          current: { revision: inp.expectedRevision + 1, options: inp.options },
        };
      },
    });

    const baseState: NativeClientState = {
      ...createInitialNativeClientState({
        target: TARGET,
        isRemote: false,
        registrationGeneration: REG_1,
      }),
      generation: GEN_1,
    };

    const mCtx = makeCmdContext(baseState, transport);
    await executeSlashCommand({ name: 'model', args: '' }, mCtx.ctx);
    expect(mCtx.notices[0]?.text).toContain('anthropic/claude-opus-4');

    await executeSlashCommand(
      { name: 'model', args: 'anthropic/claude-opus-4' },
      mCtx.ctx,
    );
    expect(modelUpdates[0]?.expectedRevision).toBe(4);
    expect(modelUpdates[0]?.options).toEqual({
      runtime: 'claude',
      model: { provider: 'anthropic', model: 'claude-opus-4' },
      effort: 'high',
    });

    await executeSlashCommand({ name: 'model', args: 'Claude Opus 4' }, mCtx.ctx);
    expect(modelUpdates).toHaveLength(2);

    await executeSlashCommand({ name: 'model', args: 'opus' }, mCtx.ctx);
    expect(modelUpdates).toHaveLength(3);

    await executeSlashCommand({ name: 'model', args: 'does-not-exist' }, mCtx.ctx);
    expect(mCtx.notices.at(-1)?.level).toBe('warn');
    expect(mCtx.notices.at(-1)?.text).toContain('not found in catalog');
  });
});
