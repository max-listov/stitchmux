import {
  type ProcessSnapshot,
  processAncestors,
  processSnapshotAsync,
} from '../external/processes.ts';
import {
  type HeldProcess,
  holdProcess,
  matchesInstance,
  pidExists,
  terminateProcesses,
} from '../external/terminate.ts';
import { log } from '../util/log.ts';

/** Strict ancestry before shutdown is the ownership proof. Neither argv nor a shared log is one. */
export function descendantRows(
  rows: readonly ProcessSnapshot[],
  root: number,
): ProcessSnapshot[] {
  if (root <= 1 || !rows.some((r) => r.pid === root)) return [];
  const children = new Map<number, ProcessSnapshot[]>();
  for (const row of rows) {
    if (row.pid <= 1) continue;
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row);
    else children.set(row.ppid, [row]);
  }
  const result: ProcessSnapshot[] = [];
  const seen = new Set([root]);
  const stack = [root];
  for (const parent of stack) {
    for (const row of children.get(parent) ?? []) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      result.push(row);
      stack.push(row.pid);
    }
  }
  return result;
}

interface SessionTree {
  group: number;
  owner: HeldProcess;
  children: Array<HeldProcess & { group: number }>;
}

/**
 * A monitor can have a separate process group, then become a child of init on terminal hangup.
 * Read the tree while the host still owns it and confirm ancestry after taking the identity pins.
 * A restart issued from inside the tree must not signal its own control path.
 */
export async function captureSessionTree(pid: number): Promise<SessionTree | null> {
  const owner = await holdProcess(pid);
  if (!owner) return null;
  const rows = await processSnapshotAsync();
  const root = rows?.find((row) => row.pid === pid);
  if (!rows || !root) {
    if (!rows) log.warn({ msg: 'session process tree unavailable', pid });
    return null;
  }
  const protectedPids = new Set(
    processAncestors(rows, process.pid).map((row) => row.pid),
  );
  if (protectedPids.has(pid)) {
    for (const row of descendantRows(rows, process.pid)) protectedPids.add(row.pid);
  }
  const candidates = descendantRows(rows, pid).filter(
    (row) => !protectedPids.has(row.pid),
  );
  const pins = await Promise.all(candidates.map((row) => holdProcess(row.pid)));
  const confirmed = candidates.length ? await processSnapshotAsync() : rows;
  const current = await holdProcess(pid);
  if (!confirmed || !current || !matchesInstance(current.instance, owner.instance))
    return null;
  const members = new Map(descendantRows(confirmed, pid).map((row) => [row.pid, row]));
  const children = pins.flatMap((held) => {
    if (!held) return [];
    const member = members.get(held.pid);
    return member ? [{ ...held, group: member.processGroup }] : [];
  });
  return { owner, group: root.processGroup, children };
}

async function reapChildren(tree: SessionTree, detached: boolean, deadline: number) {
  const targets = tree.children.filter(
    (child) => (child.group !== tree.group) === detached,
  );
  if (!targets.length) return null;
  // Let the pane leader finish its shutdown protocol. Detached groups have no such owner.
  if (!detached) {
    while (pidExists(tree.owner.pid) && Date.now() < deadline) await Bun.sleep(50);
    if (pidExists(tree.owner.pid)) {
      const leader = await holdProcess(tree.owner.pid);
      if (!leader || matchesInstance(leader.instance, tree.owner.instance))
        return tree.group;
    }
  }
  const { remainingPids } = await terminateProcesses(targets);
  if (remainingPids.length === 0) return null;
  log.warn({
    msg: 'session descendants survived shutdown',
    pid: tree.owner.pid,
    remainingPids,
  });
  return targets.find((child) => remainingPids.includes(child.pid))?.group ?? null;
}

export async function reapSessionTree(tree: SessionTree | null, deadline = Date.now()) {
  if (!tree || tree.children.length === 0) return null;
  const [detached, original] = await Promise.all([
    reapChildren(tree, true, deadline),
    reapChildren(tree, false, deadline),
  ]);
  return detached ?? original;
}
