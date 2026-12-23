import { lstatSync } from 'node:fs';
import {
  type RuntimeSubagent,
  RuntimeSubagentSchema,
  type RuntimeSubagentState,
} from '../../runtime/projectionSchema.ts';
import { isRecord } from '../../util/record.ts';
import { str } from '../transcript/normalize.ts';
import { antigravityManagedPath, readManagedFileUtf8 } from './managedPath.ts';
import { ANTIGRAVITY_UUID_RE, MAX_SUBAGENTS } from './subagentDb.ts';

const MAX_SWARM_MEMBERS_BYTES = 1024 * 1024;

const TERMINAL_IDLE_PHASES = new Set([
  'STOPPED',
  'COMPLETED',
  'DONE',
  'EXITED',
  'FAILED',
  'CANCELLED',
  'CANCELED',
  'FINISHED',
  'ERROR',
]);

/** Map one raw Antigravity swarm roster entry onto StitchMux's `RuntimeSubagentState`. */
export function mapSwarmMemberState(
  entry: Record<string, unknown>,
): RuntimeSubagentState {
  const killed = entry.killed === true;
  const desired = (str(entry.desired_state) ?? '').trim().toUpperCase();
  const phase = (str(entry.phase) ?? '').trim().toUpperCase();
  const wakeMode = (str(entry.wake_mode) ?? '').trim().toLowerCase();

  if (killed || desired === 'KILLED' || phase === 'KILLED') {
    return 'killed';
  }
  if (TERMINAL_IDLE_PHASES.has(desired) || TERMINAL_IDLE_PHASES.has(phase)) {
    return 'idle';
  }
  if (phase === 'WORKING' || phase === 'RUNNING') {
    return 'working';
  }
  if (
    phase === 'IDLE' ||
    phase === 'WAITING' ||
    phase === 'PARKED' ||
    desired === 'IDLE' ||
    desired === 'WAITING' ||
    desired === 'PARKED' ||
    wakeMode === 'mentions' ||
    wakeMode === 'anything'
  ) {
    return 'idle';
  }
  return 'working';
}

/**
 * Resolve the managed path to a parent conversation's native swarm roster (`members.json`).
 * Returns `null` when the parent ID is invalid, the file is absent, or any segment is a symlink.
 */
export function swarmMembersPath(
  dataDir: string,
  parentConversationId: string,
): string | null {
  const normalizedParent = parentConversationId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalizedParent)) return null;
  return antigravityManagedPath(
    dataDir,
    ['brain', normalizedParent, '.system_generated', 'swarm', 'members.json'],
    'file',
  );
}

/** Fast filesystem stamp (`mtimeMs:size` or `'absent'`) for a parent session's swarm roster. */
export function swarmMembersStamp(dataDir: string, parentConversationId: string): string {
  const filePath = swarmMembersPath(dataDir, parentConversationId);
  if (filePath === null) return 'absent';
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return 'absent';
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'absent';
  }
}

/**
 * Read native Antigravity swarm workers from `brain/<parentId>/.system_generated/swarm/members.json`.
 *
 * Fails open (`[]`) when the file is absent, symlinked, over 1 MiB, or malformed. Skips the
 * coordinator entry and any member whose `conversation_id` is not a valid UUID.
 */
export function readAntigravitySwarmMembers(
  dataDir: string,
  parentConversationId: string,
): RuntimeSubagent[] {
  const normalizedParent = parentConversationId.trim().toLowerCase();
  if (!ANTIGRAVITY_UUID_RE.test(normalizedParent)) return [];
  const filePath = swarmMembersPath(dataDir, normalizedParent);
  if (filePath === null) return [];
  const raw = readManagedFileUtf8(filePath, MAX_SWARM_MEMBERS_BYTES);
  if (raw === null || raw.trim() === '') return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.members)) return [];

  const out: RuntimeSubagent[] = [];
  const seen = new Set<string>();
  for (const [rawName, value] of Object.entries(parsed.members)) {
    if (out.length >= MAX_SUBAGENTS) break;
    if (!isRecord(value)) continue;

    const convId = str(value.conversation_id)?.trim().toLowerCase() ?? '';
    if (
      !ANTIGRAVITY_UUID_RE.test(convId) ||
      convId === normalizedParent ||
      seen.has(convId)
    ) {
      continue;
    }

    const rawRole = str(value.role)?.trim() ?? '';
    if (rawRole.toLowerCase() === 'coordinator') continue;

    const memberName = rawName.trim();
    const agentName = memberName.length > 0 ? memberName.slice(0, 128) : null;
    const role =
      rawRole.length > 0
        ? rawRole.slice(0, 256)
        : memberName.length > 0
          ? memberName.slice(0, 256)
          : null;

    const candidate = RuntimeSubagentSchema.safeParse({
      conversationId: convId,
      parentSessionId: normalizedParent,
      role,
      typeName: 'swarm',
      agentName,
      state: mapSwarmMemberState(value),
      stepCount: null,
      nestingDepth: 1,
      directInput: false,
    });
    if (!candidate.success) continue;
    seen.add(convId);
    out.push(candidate.data);
  }
  return out;
}
