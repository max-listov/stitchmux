import { stepKind } from '../agent/transcript/step.ts';
import { toolDisplayName } from '../agent/transcript/toolMeta.ts';
import type { TranscriptMessage } from '../types.ts';

// Unified, agent-agnostic activity status — derived from the last transcript message +
// whether the agent is actively working. Same vocabulary for Claude, Codex and any
// future provider, so the fleet reads consistently. This is the foundation the upcoming
// agent-command features build on.

export type StatusKey =
  | 'thinking'
  | 'writing'
  | 'reading'
  | 'editing'
  | 'running'
  | 'tool'
  | 'background'
  | 'idle'
  | 'sleeping'
  | 'stopped'
  | 'archived'
  | 'blocked'
  | 'prompt';

/** What a person can do about a session, whatever its agent is busy with: the groups a fleet is
 *  counted, ordered and searched by. */
export type Presence =
  'asks' | 'blocked' | 'working' | 'idle' | 'sleeping' | 'stopped' | 'archived';

export interface AgentStatus {
  key: StatusKey;
  presence: Presence;
  label: string;
  color: string;
  icon: string; // distinct per-status glyph (single-width)
  active: boolean; // true → also show a spinner (the agent is doing something right now)
}

const ICON: Record<StatusKey, string> = {
  thinking: '✦',
  writing: '✎',
  reading: '◉',
  editing: '✐',
  running: '▸',
  tool: '✱',
  background: '◔',
  idle: '●',
  sleeping: '◌',
  stopped: '○',
  archived: '▫',
  blocked: '✖',
  prompt: '?',
};

const RESTING: Partial<Record<StatusKey, Presence>> = {
  idle: 'idle',
  sleeping: 'sleeping',
  stopped: 'stopped',
  archived: 'archived',
  blocked: 'blocked',
  prompt: 'asks',
};

function st(key: StatusKey, label: string, color: string, active: boolean): AgentStatus {
  return {
    key,
    presence: RESTING[key] ?? 'working',
    label,
    color,
    icon: ICON[key],
    active,
  };
}

function fromTool(name: string): AgentStatus {
  const kind = stepKind(name);
  if (kind === 'read' || kind === 'search' || kind === 'web')
    return st('reading', 'reading', 'blue', true);
  if (kind === 'edit') return st('editing', 'editing', 'yellow', true);
  if (kind === 'command') return st('running', 'running', 'cyan', true);
  return st('tool', toolDisplayName(name) || 'tool', 'cyan', true);
}

function working(lm: TranscriptMessage | null): AgentStatus {
  if (!lm) return st('running', 'working', 'green', true);
  if (lm.kind === 'thinking') return st('thinking', 'thinking', 'magenta', true);
  if (lm.kind === 'tool_call') return fromTool(lm.toolName ?? '');
  if (lm.kind === 'tool_result') return st('running', 'running', 'cyan', true);
  if (lm.role === 'assistant') return st('writing', 'writing', 'green', true);
  return st('thinking', 'thinking', 'magenta', true); // user just spoke → agent will respond
}

/** Derive the unified status. `isWorking` = agent active right now (pane spinner for
 *  managed, recent file activity for external). */
export function deriveStatus(opts: {
  running: boolean;
  isWorking: boolean;
  lastMessage: TranscriptMessage | null;
  blocked?: boolean;
  archived?: boolean;
  sleeping?: boolean;
  atPrompt?: string | null;
  /** What it started and waits for, in a word or two. */
  ongoing?: string | null;
}): AgentStatus {
  // Out of service first: why it was blocked when somebody parked it needs nobody's attention now.
  if (opts.archived === true && !opts.running)
    return st('archived', 'archived', 'gray', false);
  if (opts.blocked === true) return st('blocked', 'blocked', 'red', false);
  // Before anything else that could read as calm: a session at a menu looks idle to every other
  // signal and is the opposite of it. The label carries the QUESTION, so the fleet says what it
  // needs rather than only that it needs something.
  if (opts.atPrompt != null && opts.atPrompt !== '')
    return st('prompt', `needs answer: ${opts.atPrompt}`, 'yellow', false);
  if (!opts.running && opts.sleeping === true)
    return st('sleeping', 'sleeping', 'blue', false);
  if (!opts.running) return st('stopped', 'stopped', 'gray', false);
  if (opts.isWorking) return working(opts.lastMessage);
  // Its turn is over and its tests are not: that is not a session with nothing to do.
  if (opts.ongoing) return st('background', opts.ongoing, 'cyan', true);
  return st('idle', 'idle', 'green', false);
}
