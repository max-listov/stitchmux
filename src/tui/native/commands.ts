import { randomUUID } from 'node:crypto';
import type { ControlCommand } from '../../agent/claude/native/commandSchema.ts';
import type { ControlModel, ControlModelCatalog } from '../../control/schema/model.ts';
import { type PermissionMode, PermissionModeSchema } from '../../runtime/projectionSchema.ts';
import {
  type AcceptedTurnOptions,
  modelSelectionLabel,
  type NativeModelSelection,
  type NativeTurnOptions,
} from '../../runtime/selectionSchema.ts';
import type { ParsedSlashCommand } from './composer.ts';
import type { DetailMode, NativeClientState, NativeClientTransport } from './types.ts';

export const CLIENT_SLASH_COMMANDS = new Set([
  'help',
  'detach',
  'sleep',
  'wake',
  'model',
  'effort',
  'mode',
  'compact',
  'chat',
  'subagents',
  'detail',
  'verbose',
  'reasoning',
  'plan',
  'cmd',
]);

export interface SlashCommandActions {
  readonly detach: () => void;
  readonly addNotice: (text: string, level?: 'info' | 'warn' | 'error') => void;
  readonly setDetail: (detail: DetailMode) => void;
  readonly setShowReasoning: (show: boolean) => void;
  readonly togglePlan: () => void;
  readonly onWakeRequested: () => void;
  readonly onSlept: () => void;
  readonly onSelectionUpdated: (selection: AcceptedTurnOptions) => void;
  readonly onPermissionUpdated: (mode: PermissionMode) => void;
  readonly onChatUpdated: (enabled: boolean) => void;
  readonly setCompacting: (active: boolean) => void;
}

export interface SlashCommandContext {
  readonly transport: NativeClientTransport;
  readonly state: NativeClientState;
  readonly nativeCommands: readonly ControlCommand[];
  readonly actions: SlashCommandActions;
}

async function requireRegGen(ctx: SlashCommandContext, op: string): Promise<string | null> {
  if (ctx.state.registrationGeneration !== null) return ctx.state.registrationGeneration;
  try {
    const reg = (await ctx.transport.getSession()).registrationGeneration;
    if (reg !== null) return reg;
  } catch {
    /* fall through */
  }
  ctx.actions.addNotice(`Cannot ${op}: missing registrationGeneration.`, 'error');
  return null;
}

function matchCatalogModel(catalog: ControlModelCatalog, query: string): ControlModel | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  for (const item of catalog.data) {
    const mk = (item.model ?? item.id).toLowerCase();
    const prov = (item.provider ?? catalog.source.provider ?? '').toLowerCase();
    if (item.id.toLowerCase() === q || mk === q || (prov && `${prov}/${mk}` === q)) return item;
  }
  return (
    catalog.data.find(
      (i) =>
        i.displayName.toLowerCase() === q ||
        i.id.toLowerCase().includes(q) ||
        (i.model ?? '').toLowerCase().includes(q),
    ) ?? null
  );
}

function buildRuntimeOptions(
  current: NativeTurnOptions,
  model: NativeModelSelection,
  ov: { readonly effort?: string | undefined; readonly variant?: string | undefined } = {},
): NativeTurnOptions {
  if (current.runtime === 'custom') return { runtime: 'custom', model };
  if (current.runtime === 'opencode') {
    const variant = ov.variant !== undefined ? ov.variant : current.variant;
    return {
      runtime: 'opencode',
      model,
      ...(current.agent !== undefined ? { agent: current.agent } : {}),
      ...(variant !== undefined ? { variant } : {}),
    };
  }
  const effort = ov.effort !== undefined ? ov.effort : current.effort;
  if (current.runtime === 'codex') {
    return {
      runtime: 'codex',
      model,
      mode: current.mode,
      ...(effort !== undefined ? { effort } : {}),
    };
  }
  return { runtime: current.runtime, model, ...(effort !== undefined ? { effort } : {}) };
}

function supportedLevels(
  catalog: ControlModelCatalog,
  current: NativeTurnOptions,
): readonly string[] {
  const item =
    catalog.data.find(
      (m) =>
        (m.model ?? m.id) === current.model.model &&
        (!m.provider || m.provider === current.model.provider),
    ) ?? catalog.data.find((m) => m.id === current.model.model);
  if (!item) return [];
  return current.runtime === 'opencode'
    ? (item.variants ?? [])
    : (item.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
}

async function handleModel(args: string, ctx: SlashCommandContext): Promise<void> {
  const catalog = await ctx.transport.listModels();
  if (!args) {
    const active = ctx.state.selection?.options.model ?? ctx.state.nativeSelection?.model ?? null;
    const activeLabel = active ? modelSelectionLabel(active) : 'unknown';
    const list = catalog.data
      .filter((m) => !m.hidden)
      .slice(0, 12)
      .map((m) => {
        const key = m.provider ? `${m.provider}/${m.model ?? m.id}` : (m.model ?? m.id);
        const eff = m.supportedReasoningEfforts?.map((e) => e.reasoningEffort).join(',');
        return `${key === activeLabel ? '*' : ' '} ${key}${eff ? ` [${eff}]` : ''}`;
      });
    ctx.actions.addNotice(
      `Current model: ${activeLabel}\nAvailable (${catalog.data.length}):\n${list.join('\n')}\nUsage: /model <id>`,
    );
    return;
  }
  const matched = matchCatalogModel(catalog, args);
  if (!matched) {
    ctx.actions.addNotice(
      `Model '${args}' not found in catalog. Run /model to list models.`,
      'warn',
    );
    return;
  }
  const reg = await requireRegGen(ctx, 'change model');
  if (!reg) return;
  const read = await ctx.transport.readSelection(reg);
  const current = read.current.options;
  const nextModel: NativeModelSelection = {
    provider: matched.provider ?? catalog.source.provider ?? current.model.provider,
    model: matched.model ?? matched.id,
  };
  const efforts = (matched.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
  const nextEffort =
    'effort' in current && current.effort !== undefined
      ? !efforts.length || efforts.includes(current.effort)
        ? current.effort
        : matched.defaultReasoningEffort
      : matched.defaultReasoningEffort;
  const updated = await ctx.transport.updateSelection({
    registrationGeneration: reg,
    operationId: randomUUID(),
    expectedRevision: read.current.revision,
    options: buildRuntimeOptions(current, nextModel, { effort: nextEffort }),
  });
  ctx.actions.onSelectionUpdated(updated.current);
  ctx.actions.addNotice(`Model updated to ${modelSelectionLabel(updated.current.options.model)}.`);
}

async function handleEffort(args: string, ctx: SlashCommandContext): Promise<void> {
  if (ctx.state.target.agent === 'custom') {
    ctx.actions.addNotice("Runtime 'custom' does not support reasoning effort.", 'warn');
    return;
  }
  const reg = await requireRegGen(ctx, 'change effort');
  if (!reg) return;
  const [catalog, read] = await Promise.all([
    ctx.transport.listModels(),
    ctx.transport.readSelection(reg),
  ]);
  const current = read.current.options;
  const supported = supportedLevels(catalog, current);
  const isOc = current.runtime === 'opencode';
  if (!args) {
    const cur = isOc
      ? (current.variant ?? 'default')
      : 'effort' in current
        ? (current.effort ?? 'default')
        : 'unsupported';
    ctx.actions.addNotice(
      `Current ${isOc ? 'variant' : 'effort'}: ${cur}${supported.length ? ` · supported: ${supported.join(', ')}` : ''}`,
    );
    return;
  }
  if (supported.length > 0 && !supported.includes(args)) {
    ctx.actions.addNotice(
      `Unsupported value '${args}'. Supported: ${supported.join(', ')}`,
      'warn',
    );
    return;
  }
  const updated = await ctx.transport.updateSelection({
    registrationGeneration: reg,
    operationId: randomUUID(),
    expectedRevision: read.current.revision,
    options: buildRuntimeOptions(
      current,
      current.model,
      isOc ? { variant: args } : { effort: args },
    ),
  });
  ctx.actions.onSelectionUpdated(updated.current);
  ctx.actions.addNotice(`${isOc ? 'Variant' : 'Effort'} updated to '${args}'.`);
}

async function handleMode(args: string, ctx: SlashCommandContext): Promise<void> {
  if (ctx.state.driverCapabilities?.permissionModes === false) {
    ctx.actions.addNotice('This runtime does not support changing permission modes.', 'warn');
    return;
  }
  const reg = await requireRegGen(ctx, 'update mode');
  if (!reg) return;
  const current = await ctx.transport.readPermission(reg);
  const observed = current.native?.mode ?? ctx.state.permissionMode;
  if (!args) {
    ctx.actions.addNotice(
      `Permission mode: ${observed ?? 'unknown'}${current.supported.length ? ` · supported: ${current.supported.join(', ')}` : ''}`,
    );
    return;
  }
  const parsed = PermissionModeSchema.safeParse(args);
  if (
    !parsed.success ||
    (current.supported.length > 0 && !current.supported.includes(parsed.data))
  ) {
    const valid =
      current.supported.length > 0
        ? current.supported.join(', ')
        : PermissionModeSchema.options.join(', ');
    ctx.actions.addNotice(`Invalid or unsupported mode '${args}'. Valid: ${valid}`, 'warn');
    return;
  }
  if (observed === null) {
    ctx.actions.addNotice(
      'Cannot update permission mode while current mode is unobserved.',
      'warn',
    );
    return;
  }
  const updated = await ctx.transport.updatePermission({
    registrationGeneration: reg,
    operationId: randomUUID(),
    expectedMode: observed,
    mode: parsed.data,
  });
  const mode = updated.native?.mode ?? parsed.data;
  ctx.actions.onPermissionUpdated(mode);
  ctx.actions.addNotice(`Permission mode updated to '${mode}'.`);
}

async function handleSleep(ctx: SlashCommandContext): Promise<void> {
  const reg = await requireRegGen(ctx, 'sleep');
  if (!reg) return;
  const proof = await ctx.transport.checkIdle(reg);
  if (!proof.eligible) {
    ctx.actions.addNotice(`Cannot sleep: ${proof.reason ?? 'session is not idle'}.`, 'warn');
    return;
  }
  await ctx.transport.sleepSession({
    registrationGeneration: reg,
    operationId: randomUUID(),
    revision: proof.revision,
  });
  ctx.actions.onSlept();
  ctx.actions.addNotice('Session is now sleeping.');
}

async function handleWake(ctx: SlashCommandContext): Promise<void> {
  const reg = await requireRegGen(ctx, 'wake');
  if (!reg) return;
  await ctx.transport.wakeSession({ registrationGeneration: reg, operationId: randomUUID() });
  ctx.actions.onWakeRequested();
  ctx.actions.addNotice('Waking session…');
}

async function handleCompact(ctx: SlashCommandContext): Promise<void> {
  if (ctx.state.driverCapabilities?.compaction === false) {
    ctx.actions.addNotice('This runtime does not support context compaction.', 'warn');
    return;
  }
  const reg = await requireRegGen(ctx, 'compact');
  if (!reg || !ctx.state.generation) {
    if (reg) ctx.actions.addNotice('Cannot compact: session is not live.', 'warn');
    return;
  }
  ctx.actions.setCompacting(true);
  try {
    const res = await ctx.transport.compactContext({
      registrationGeneration: reg,
      generation: ctx.state.generation,
      operationId: randomUUID(),
    });
    ctx.actions.addNotice(`Context compaction ${res.operation?.state ?? 'accepted'}.`);
  } finally {
    ctx.actions.setCompacting(false);
  }
}

async function handleChat(args: string, ctx: SlashCommandContext): Promise<void> {
  const val = args.toLowerCase();
  if (!val) {
    const cur = ctx.state.chatEnabled === null ? 'unknown' : ctx.state.chatEnabled ? 'on' : 'off';
    ctx.actions.addNotice(`Inter-agent chat: ${cur}. Usage: /chat on|off|default`);
    return;
  }
  if (!['on', 'off', 'default'].includes(val)) {
    ctx.actions.addNotice('Usage: /chat on|off|default', 'warn');
    return;
  }
  const enabled = val === 'default' ? null : val === 'on';
  const receipt = await ctx.transport.setChatEnabled(enabled);
  ctx.actions.onChatUpdated(receipt.chatEnabled);
  ctx.actions.addNotice(
    `Chat setting updated to '${val}' (effective: ${receipt.chatEnabled ? 'on' : 'off'}).`,
  );
}

async function handleSubagents(args: string, ctx: SlashCommandContext): Promise<void> {
  if (!args) {
    if (!ctx.state.subagents.length) {
      ctx.actions.addNotice('No subagents reported for this session.');
      return;
    }
    const rows = ctx.state.subagents.map((s) => {
      const label = s.role ?? s.typeName ?? s.agentName ?? 'subagent';
      const step = s.activeStep?.summary ?? s.activeStep?.toolName ?? s.activeStep?.kind ?? '';
      return `${s.conversationId.slice(0, 8)} · ${label} [${s.state}]${step ? ` — ${step}` : ''}`;
    });
    ctx.actions.addNotice(`Subagents (${ctx.state.subagents.length}):\n${rows.join('\n')}`);
    return;
  }
  if (ctx.state.driverCapabilities?.subagents?.transcript === false) {
    ctx.actions.addNotice('Subagent transcript reading is unsupported on this runtime.', 'warn');
    return;
  }
  const match = ctx.state.subagents.find(
    (s) => s.conversationId === args || s.conversationId.startsWith(args),
  );
  const agentId = match?.conversationId ?? args;
  const tr = await ctx.transport.readTranscript({ agent: agentId, tail: 20 });
  if (!tr.messages.length) {
    ctx.actions.addNotice(`Subagent ${agentId.slice(0, 8)}: no transcript messages yet.`);
    return;
  }
  const preview = tr.messages
    .slice(-8)
    .map(
      (m) =>
        `[${m.role}/${m.kind}] ${(m.text ?? m.title ?? '').replace(/\s+/g, ' ').slice(0, 120)}`,
    )
    .join('\n');
  ctx.actions.addNotice(`Subagent ${agentId.slice(0, 8)}:\n${preview}`);
}

async function runNativeCmd(name: string, args: string, ctx: SlashCommandContext): Promise<void> {
  if (ctx.state.driverCapabilities?.commandCatalog === false) {
    ctx.actions.addNotice(
      `Unknown command '/${name}'. Native command catalog is unsupported.`,
      'warn',
    );
    return;
  }
  const r = await ctx.transport.runCommand({
    command: name,
    ...(args ? { args } : {}),
    operationId: randomUUID(),
  });
  ctx.actions.addNotice(`Ran native command ${r.text} (turn ${r.turnId.slice(0, 12)}).`);
}

function formatHelp(nativeCommands: readonly ControlCommand[]): string {
  const base =
    'Commands: /model [id], /effort [level], /mode [name], /compact, /sleep, /wake, /chat on|off|default, /subagents [id], /detail [compact|verbose], /verbose, /reasoning [on|off], /plan, /cmd <name> [args], /detach';
  if (!nativeCommands.length) return base;
  return `${base}\nNative (${nativeCommands.length}): ${nativeCommands
    .slice(0, 16)
    .map((c) => `/${c.name}`)
    .join(', ')}`;
}

/** Dispatch a parsed slash command against client controls or native `command.run`. */
export async function executeSlashCommand(
  cmd: ParsedSlashCommand,
  ctx: SlashCommandContext,
): Promise<void> {
  const { actions, state, nativeCommands } = ctx;
  try {
    switch (cmd.name) {
      case 'help':
        actions.addNotice(formatHelp(nativeCommands));
        return;
      case 'detach':
        actions.detach();
        return;
      case 'sleep':
        await handleSleep(ctx);
        return;
      case 'wake':
        await handleWake(ctx);
        return;
      case 'model':
        await handleModel(cmd.args, ctx);
        return;
      case 'effort':
        await handleEffort(cmd.args, ctx);
        return;
      case 'mode':
        await handleMode(cmd.args, ctx);
        return;
      case 'compact':
        await handleCompact(ctx);
        return;
      case 'chat':
        await handleChat(cmd.args, ctx);
        return;
      case 'subagents':
        await handleSubagents(cmd.args, ctx);
        return;
      case 'detail':
      case 'verbose': {
        const arg = cmd.args.toLowerCase();
        const next: DetailMode =
          cmd.name === 'detail' && (arg === 'compact' || arg === 'verbose')
            ? arg
            : state.detail === 'compact'
              ? 'verbose'
              : 'compact';
        actions.setDetail(next);
        actions.addNotice(`Detail level set to ${next}.`);
        return;
      }
      case 'reasoning': {
        const arg = cmd.args.toLowerCase();
        const next = arg === 'on' ? true : arg === 'off' ? false : !state.showReasoning;
        actions.setShowReasoning(next);
        actions.addNotice(`Reasoning display: ${next ? 'on' : 'off'}.`);
        return;
      }
      case 'plan':
        actions.togglePlan();
        actions.addNotice(`Plan panel: ${!state.showPlan ? 'shown' : 'hidden'}.`);
        return;
      case 'cmd': {
        const m = /^\/?([^\s]+)(?:\s+([\s\S]*))?$/.exec(cmd.args);
        if (!m?.[1]) {
          actions.addNotice('Usage: /cmd <native-command> [args]', 'warn');
          return;
        }
        await runNativeCmd(m[1], (m[2] ?? '').trim(), ctx);
        return;
      }
      default: {
        if (state.driverCapabilities?.commandCatalog) {
          const known = nativeCommands.find(
            (c) =>
              c.name.toLowerCase() === cmd.name ||
              c.aliases.some((a) => a.toLowerCase() === cmd.name),
          );
          if (known || !nativeCommands.length) {
            await runNativeCmd(known?.name ?? cmd.name, cmd.args, ctx);
            return;
          }
        }
        actions.addNotice(
          `Unknown command '/${cmd.name}'. Type /help for available commands.`,
          'warn',
        );
      }
    }
  } catch (error) {
    actions.addNotice(
      `/${cmd.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
  }
}
