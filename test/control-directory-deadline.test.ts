import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryRefusal, readControlDirectory } from '../src/control/directories.ts';
import { readControlDirectoryWithin } from '../src/control/directoryDeadline.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { HOME } from '../src/util/home.ts';
import { instance } from './helpers/present.ts';
import { makeMachine } from './helpers.ts';

const listing = (path: string) => ({
  path,
  cursor: null,
  limit: 16,
  includeHidden: false,
});

/** A listing blocked in the kernel, as `opendir` is while macOS waits on its permission dialog. */
function blockedListing() {
  const started: string[] = [];
  const pending: Promise<unknown>[] = [];
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read: typeof readControlDirectory = (input, signal, options) => {
    started.push(input.path ?? '');
    const task = (async () => {
      await released;
      return readControlDirectory(input, signal, options);
    })();
    pending.push(task);
    return task;
  };
  return {
    read,
    started,
    release,
    settled: async () => {
      await Promise.allSettled(pending);
      // Let directoryDeadline's own finally block clear inFlight on the next microtask.
      await Promise.resolve();
    },
  };
}

test('a listing blocked in the kernel ends its call and frees its read slot', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-directory-deadline-')));
  const blocked = blockedListing();
  try {
    const m = makeMachine({ stateDir: root });
    const control = createControlOperations(
      m,
      new ControlPublisher(m),
      new ExternalStatusPublisher(m.rcPrefix),
      undefined,
      { readDirectory: blocked.read },
    );
    // Four blocked listings: as many as there are read slots.
    const calls = ['a', 'b', 'c', 'd'].map((name) =>
      control.operations
        .directories(listing(join(root, name)))
        .catch((error: unknown) => error),
    );
    const refusals = await Promise.all(calls);
    for (const refusal of refusals)
      expect(refusal).toMatchObject({ code: 'DIRECTORY_UNRESPONSIVE' });
    // Every slot is free again although no listing has returned: another read is admitted at once.
    expect(await control.reads.run(undefined, () => 'admitted', { timeoutMs: 100 })).toBe(
      'admitted',
    );
    // A blocked path, or a fifth one past the bound, is refused without a new system call.
    await expect(
      control.operations.directories(listing(join(root, 'a'))),
    ).rejects.toMatchObject({
      code: 'DIRECTORY_UNRESPONSIVE',
    });
    await expect(
      control.operations.directories(listing(join(root, 'e'))),
    ).rejects.toMatchObject({
      code: 'DIRECTORY_UNRESPONSIVE',
    });
    expect(blocked.started).toHaveLength(4);
    // Once the kernel answers, the same folder lists again.
    blocked.release();
    await blocked.settled();
    await expect(control.operations.directories(listing(root))).resolves.toMatchObject({
      path: root,
    });
  } finally {
    blocked.release();
    await blocked.settled();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test('the refusal says which folder is waiting on macOS permission and which is just slow', async () => {
  const signal = new AbortController().signal;
  const blocked = blockedListing();
  try {
    const downloads = await readControlDirectoryWithin(
      listing(join(HOME, 'Downloads', 'deadline-probe')),
      signal,
      {},
      blocked.read,
      20,
    ).catch((error: unknown) => error);
    expect(downloads).toMatchObject({ code: 'DIRECTORY_UNRESPONSIVE', status: 504 });
    const elsewhere = await readControlDirectoryWithin(
      listing(join(tmpdir(), `deadline-probe-${crypto.randomUUID()}`)),
      signal,
      {},
      blocked.read,
      20,
    ).catch((error: unknown) => error);
    expect(elsewhere).toMatchObject({ code: 'DIRECTORY_UNRESPONSIVE' });
    expect(instance(elsewhere, Error).message).toContain('slow or unreachable');
    expect(instance(downloads, Error).message).toContain(
      process.platform === 'darwin' ? 'macOS' : 'slow or unreachable',
    );
  } finally {
    blocked.release();
    await blocked.settled();
  }
});

test('a folder macOS refuses outright is PERMISSION_DENIED naming Privacy & Security', async () => {
  const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  expect(directoryRefusal(eperm, 'darwin')).toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(directoryRefusal(eperm, 'darwin').message).toContain('Privacy & Security');
  expect(directoryRefusal(eperm, 'linux').message).toBe('Directory is not accessible');
  // The real kernel answer for an unreadable folder reaches the caller the same way.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-directory-denied-')));
  try {
    chmodSync(root, 0o000);
    await expect(
      readControlDirectoryWithin(listing(root), new AbortController().signal),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});
