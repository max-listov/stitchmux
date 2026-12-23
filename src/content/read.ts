import { type FSWatcher, mkdirSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { type BoundedChannel, createBoundedChannel } from 'stitchkit/application';
import { ownedCodexStatusPath } from '../agent/codex/owned/paths.ts';
import { STATUS_DIR } from '../config/paths.ts';
import { refusals } from '../control/schema/refusals.ts';
import { readManagedRuntimeStatus } from '../runtime/status.ts';
import { readPrivateJson } from '../runtime/store.ts';
import { chatHoldFilename } from '../session/status.ts';
import type { MachineConfig, Session } from '../types.ts';
import {
  type AtomicWatchController,
  classifyAtomicWatchEvent,
  createAtomicWatchController,
} from '../util/atomicWatch.ts';
import {
  CONTENT_FILE_MAX_BYTES,
  CONTENT_MAX_READERS,
  type ContentCursor,
  type ContentRead,
  type ContentSnapshot,
  ContentSnapshotSchema,
} from './schema.ts';
import { contentPath } from './store.ts';

export function contentFrame(
  snapshot: ContentSnapshot,
  cursor: ContentCursor | null,
): ContentRead {
  const { droppedThrough, contextBoundary, ...frame } = snapshot;
  const reset =
    cursor === null
      ? 'initial'
      : cursor.generation !== snapshot.generation
        ? 'generation'
        : cursor.sequence < contextBoundary
          ? 'context'
          : cursor.sequence < droppedThrough || cursor.sequence > snapshot.sequence
            ? 'gap'
            : null;
  return {
    ...frame,
    reset,
    records:
      reset === null
        ? snapshot.records.filter((item) => item.sequence > (cursor?.sequence ?? 0))
        : [],
    baseline: reset === null ? [] : snapshot.baseline,
  };
}

export function readContent(
  m: MachineConfig,
  session: Session,
  cursor: ContentCursor | null = null,
): ContentRead {
  const snapshot = readPrivateJson(
    contentPath(m, session),
    ContentSnapshotSchema,
    CONTENT_FILE_MAX_BYTES,
  );
  if (
    snapshot === null ||
    snapshot.target.machine !== m.rcPrefix ||
    snapshot.target.session !== session.name ||
    snapshot.target.threadId !== session.uuid ||
    snapshot.target.agent !== session.agent ||
    snapshot.registrationGeneration !== (session.registrationGeneration ?? null) ||
    snapshot.nativeId !== (session.nativeSession?.id ?? session.uuid)
  )
    throw refusals.errors.UNAVAILABLE({ message: 'Native content is unavailable' });
  const runtime = readManagedRuntimeStatus(m, session);
  const live =
    runtime.status === 'live' && runtime.snapshot?.generation === snapshot.generation;
  const frame = contentFrame(snapshot, cursor);
  return live ? frame : { ...frame, status: 'unavailable', records: [], baseline: [] };
}

type WatchGroup = {
  watchers: FSWatcher[];
  controllers: AtomicWatchController[];
  readers: Set<BoundedChannel<number>>;
  expiry: ReturnType<typeof setInterval>;
};
const groups = new Map<string, WatchGroup>();
let readers = 0;

const matchesHoldTarget = (name: string, holdFile: string): boolean =>
  name.startsWith(holdFile);
const matchesContentDirTarget = (name: string, contentFile: string): boolean =>
  name === contentFile ||
  name.startsWith(`${contentFile}.notice`) ||
  name.startsWith('status.json') ||
  name.startsWith('selection.json') ||
  name.startsWith('sleep.json');
const matchesStatusFileTarget = (name: string, statusFile: string): boolean =>
  name.startsWith(statusFile);

/** True when a `STATUS_DIR` watch event could reflect a write or removal of `holdFile`. */
export function isHoldWatchEvent(
  file: string | Buffer | null,
  holdFile: string,
): boolean {
  return (
    classifyAtomicWatchEvent(file, (name) => matchesHoldTarget(name, holdFile)) !==
    'ignore'
  );
}

/** True when a runtime directory watch event could reflect a content or status file update. */
export function isContentDirWatchEvent(
  file: string | Buffer | null,
  contentFile: string,
): boolean {
  return (
    classifyAtomicWatchEvent(file, (name) =>
      matchesContentDirTarget(name, contentFile),
    ) !== 'ignore'
  );
}

/** True when a status directory watch event could reflect a write or atomic rename of `statusFile`. */
export function isStatusFileWatchEvent(
  file: string | Buffer | null,
  statusFile: string,
): boolean {
  return (
    classifyAtomicWatchEvent(file, (name) =>
      matchesStatusFileTarget(name, statusFile),
    ) !== 'ignore'
  );
}

/** Notifications and a shared lease-expiry check retain notices, never queued content copies. */
export async function* subscribeContent(
  m: MachineConfig,
  session: Session,
  cursor: ContentCursor | null,
  signal: AbortSignal,
  opts?: { expiryMs?: number },
): AsyncIterable<ContentRead> {
  signal.throwIfAborted();
  if (readers >= CONTENT_MAX_READERS)
    throw refusals.errors.BUSY({ message: 'Native content subscriber limit reached' });
  const path = contentPath(m, session);
  let group = groups.get(path);
  if (group === undefined) {
    const peers = new Set<BoundedChannel<number>>();
    const notify = () => {
      for (const peer of peers) peer.offer(1);
    };
    const watchers: FSWatcher[] = [];
    const controllers: AtomicWatchController[] = [];
    try {
      const contentDir = dirname(path);
      const contentFile = basename(path);
      const contentDirController = createAtomicWatchController(notify, {
        watchedPaths: [
          path,
          `${path}.notice`,
          join(contentDir, 'status.json'),
          join(contentDir, 'selection.json'),
          join(contentDir, 'sleep.json'),
        ],
      });
      controllers.push(contentDirController);
      watchers.push(
        watch(contentDir, (_event, file) => {
          contentDirController.handle(
            classifyAtomicWatchEvent(file, (name) =>
              matchesContentDirTarget(name, contentFile),
            ),
          );
        }),
      );
      watchers.push(watch(`${path}.notice`, notify));
      if (session.agent === 'codex') {
        const statusPath = ownedCodexStatusPath(m, session.name);
        const statusFile = basename(statusPath);
        const statusController = createAtomicWatchController(notify, {
          watchedPaths: [statusPath],
        });
        controllers.push(statusController);
        watchers.push(
          watch(dirname(statusPath), (_event, file) => {
            statusController.handle(
              classifyAtomicWatchEvent(file, (name) =>
                matchesStatusFileTarget(name, statusFile),
              ),
            );
          }),
        );
      }
    } catch {
      for (const controller of controllers) controller.clear();
      for (const watcher of watchers) watcher.close();
      throw refusals.errors.UNAVAILABLE({
        message: 'Native content notifications unavailable',
      });
    }
    group = {
      watchers,
      controllers,
      readers: peers,
      expiry: setInterval(notify, opts?.expiryMs ?? 1_000),
    };
    groups.set(path, group);
    for (const active of watchers)
      active.on('error', () => {
        for (const peer of peers)
          peer.fail(
            refusals.errors.UNAVAILABLE({
              message: 'Native content notifications unavailable',
            }),
          );
      });
    // Cross-process delivery holds live in STATUS_DIR (lazily created). Watching it is best-effort:
    // an error or unavailable directory falls back to the 1 s group timer rather than breaking the
    // live content stream.
    const holdFile = chatHoldFilename(session.name);
    try {
      mkdirSync(STATUS_DIR, { recursive: true });
      const holdController = createAtomicWatchController(notify, {
        watchedPaths: [join(STATUS_DIR, holdFile)],
      });
      const holdWatcher = watch(STATUS_DIR, (_event, file) => {
        holdController.handle(
          classifyAtomicWatchEvent(file, (name) => matchesHoldTarget(name, holdFile)),
        );
      });
      holdWatcher.on('error', () => {
        holdController.clear();
        holdWatcher.close();
      });
      controllers.push(holdController);
      watchers.push(holdWatcher);
    } catch {
      // Best-effort hold watcher; the 1 s interval above still observes deliveryHold changes.
    }
  }
  const channel = createBoundedChannel<number>({
    policy: 'latest',
    maxItems: 1,
    maxBytes: 8,
    sizeOf: () => 8,
    signal,
  });
  group.readers.add(channel);
  readers++;
  channel.offer(1);
  let next = cursor;
  try {
    for await (const _notice of channel) {
      const frame = readContent(m, session, next);
      // Prepared native lease/settings can change without a content sequence. The public
      // projection deduplicates the combined frame after adding that metadata.
      yield frame;
      if (frame.status === 'live')
        next = { generation: frame.generation, sequence: frame.sequence };
    }
  } finally {
    channel.close({ mode: 'discard' });
    group.readers.delete(channel);
    readers--;
    if (group.readers.size === 0) {
      clearInterval(group.expiry);
      for (const controller of group.controllers) controller.clear();
      for (const watcher of group.watchers) watcher.close();
      groups.delete(path);
    }
  }
}
