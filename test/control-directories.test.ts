import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  type ReadControlDirectoryOptions,
  readControlDirectory,
} from '../src/control/directories.ts';
import { issueAppGrant, revokeAppGrant } from '../src/control/grants/store.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlDirectoryReadSchema } from '../src/control/schema/directory.ts';
import { createControlClient } from '../src/control/transport/client.ts';
import { createControlServer } from '../src/control/transport/server.ts';
import { controlSocket } from '../src/control/transport/socketPath.ts';
import { makeMachine, shortTempDir } from './helpers.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync('/tmp/stitchmux-directory-test-'));
  roots.push(root);
  mkdirSync(join(root, 'a'));
  writeFileSync(join(root, 'b'), 'not returned');
  writeFileSync(join(root, '.hidden'), 'secret-like-fixture');
  symlinkSync(join(root, 'a'), join(root, 'c'));
  return root;
}
const read = (input: unknown, options?: ReadControlDirectoryOptions) =>
  readControlDirectory(
    ControlDirectoryReadSchema.parse(input),
    AbortSignal.timeout(5000),
    options,
  );
test('directory listing paginates names, omits hidden entries and reports but refuses symlinks', async () => {
  const path = fixture();
  const first = await read({ path, limit: 2 });
  expect(first.entries.map((e) => [e.name, e.kind])).toEqual([
    ['a', 'dir'],
    ['b', 'file'],
  ]);
  const second = await read({ path, limit: 2, cursor: first.nextCursor });
  expect(second.entries.map((e) => [e.name, e.kind])).toEqual([['c', 'symlink']]);
  expect(second.nextCursor).toBeNull();
  expect(JSON.stringify(await read({ path, includeHidden: true }))).not.toContain(
    'secret-like-fixture',
  );
  await expect(read({ path: join(path, 'c') })).rejects.toMatchObject({
    code: 'SYMLINK_REFUSED',
  });
  await expect(read({ path: join(path, 'c', 'child') })).rejects.toMatchObject({
    code: 'SYMLINK_REFUSED',
  });
});
test('directory mutation and different selectors invalidate cursors rather than skip entries', async () => {
  const path = fixture();
  const first = await read({ path, limit: 1 });
  await expect(
    read({ path, cursor: first.nextCursor, includeHidden: true }),
  ).rejects.toMatchObject({ code: 'STALE_CURSOR' });
  writeFileSync(join(path, 'aa'), '');
  await expect(read({ path, cursor: first.nextCursor })).rejects.toMatchObject({
    code: 'STALE_CURSOR',
  });
  await expect(read({ path, cursor: 'invalid' })).rejects.toMatchObject({
    code: 'INVALID_CURSOR',
  });
});
test('an entry added within the same clock tick as the cursor still invalidates it', async () => {
  // Linux stamps a directory's mtime from the kernel's coarse clock: a change made a millisecond
  // after the cursor was issued usually leaves the directory's stat exactly as it was.
  const path = fixture();
  for (let i = 0; i < 50; i++) {
    writeFileSync(join(path, `x${i}`), '');
    const first = await read({ path, limit: 1 });
    writeFileSync(join(path, `y${i}`), '');
    await expect(read({ path, cursor: first.nextCursor })).rejects.toMatchObject({
      code: 'STALE_CURSOR',
    });
  }
});
test('directory errors and bounds stay explicit and contain no file contents', async () => {
  const path = fixture();
  await expect(read({ path: join(path, 'absent') })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(read({ path: join(path, 'b') })).rejects.toMatchObject({
    code: 'NOT_A_DIRECTORY',
  });
  expect(ControlDirectoryReadSchema.safeParse({ limit: 513 }).success).toBe(false);
  const signal = AbortSignal.abort();
  await expect(
    readControlDirectory(ControlDirectoryReadSchema.parse({ path }), signal),
  ).rejects.toBeDefined();
});

test('directory kind filter returns matching entries without skipping past preceding files and reports exact total', async () => {
  const path = fixture();
  for (let i = 0; i < 150; i++) {
    writeFileSync(join(path, `file-${String(i).padStart(3, '0')}`), '');
  }
  mkdirSync(join(path, 'z-dir-1'));
  mkdirSync(join(path, 'z-dir-2'));

  // All three dirs appear on the first page even though >128 files precede z-dir-*.
  const dirsOnly = await read({ path, kind: 'dir', limit: 128 });
  expect(dirsOnly.entries.map((entry) => entry.name)).toEqual([
    'a',
    'z-dir-1',
    'z-dir-2',
  ]);
  expect(dirsOnly.total).toBe(3);
  expect(dirsOnly.nextCursor).toBeNull();

  // `total` reflects all matching entries across pages, not only the current page or remainder.
  const page1 = await read({ path, kind: 'dir', limit: 2 });
  expect(page1.entries.map((entry) => entry.name)).toEqual(['a', 'z-dir-1']);
  expect(page1.total).toBe(3);
  expect(page1.nextCursor).not.toBeNull();
  const page2 = await read({ path, kind: 'dir', limit: 2, cursor: page1.nextCursor });
  expect(page2.entries.map((entry) => entry.name)).toEqual(['z-dir-2']);
  expect(page2.total).toBe(3);
  expect(page2.nextCursor).toBeNull();

  // Changing `kind` between pages invalidates the cursor.
  await expect(
    read({ path, kind: 'file', cursor: page1.nextCursor }),
  ).rejects.toMatchObject({
    code: 'STALE_CURSOR',
  });
  await expect(read({ path, cursor: page1.nextCursor })).rejects.toMatchObject({
    code: 'STALE_CURSOR',
  });

  // `total` respects `includeHidden` and `kind` together (150 generated + `b` + `.hidden`).
  expect((await read({ path, kind: 'file', limit: 1 })).total).toBe(151);
  expect((await read({ path, kind: 'file', includeHidden: true, limit: 1 })).total).toBe(
    152,
  );
  expect(
    (await read({ path, kind: 'symlink', limit: 10 })).entries.map((e) => e.name),
  ).toEqual(['c']);
  expect((await read({ path, limit: 1 })).total).toBe(155);
  expect(ControlDirectoryReadSchema.safeParse({ path, kind: 'socket' }).success).toBe(
    false,
  );
});

test('directory listing confines scoped callers to allowedWorkspaces without existence oracle', async () => {
  const rawBase = mkdtempSync('/tmp/stitchmux-dir-scope-');
  const base = realpathSync(rawBase);
  roots.push(base);
  const allowed = join(base, 'home');
  const siblingPrefix = join(base, 'home2');
  const nested = join(allowed, 'sub');
  const other = join(base, 'other');
  const secondRoot = join(base, 'second');
  mkdirSync(nested, { recursive: true });
  mkdirSync(siblingPrefix);
  mkdirSync(other);
  mkdirSync(secondRoot);
  writeFileSync(join(allowed, 'file.txt'), 'secret');
  symlinkSync(other, join(allowed, 'escape'));
  symlinkSync(nested, join(allowed, 'internal-link'));
  symlinkSync(join(other, 'does-not-exist'), join(allowed, 'dangling'));
  symlinkSync(nested, join(base, 'outside-link-to-sub'));

  const scoped: ReadControlDirectoryOptions = { allowedWorkspaces: [allowed] };

  // Root and nested directory succeed; `parent` is `null` at the allowed root and kept inside it.
  const atRoot = await read({ path: allowed }, scoped);
  expect(atRoot.path).toBe(allowed);
  expect(atRoot.parent).toBeNull();
  const atNested = await read({ path: nested }, scoped);
  expect(atNested.path).toBe(nested);
  expect(atNested.parent).toBe(allowed);

  // Disjoint allowed roots each report `parent: null` at their own boundary.
  expect(
    (await read({ path: secondRoot }, { allowedWorkspaces: [allowed, secondRoot] }))
      .parent,
  ).toBeNull();

  // OS-level ancestor symlink above the root (e.g. `/tmp` -> `/private/tmp` on macOS) works and
  // canonicalizes the returned path while still reporting `parent: null` at the root.
  const viaRawRoot = join(rawBase, 'home');
  const viaRawResult = await read({ path: viaRawRoot }, scoped);
  expect(viaRawResult.path).toBe(allowed);
  expect(viaRawResult.parent).toBeNull();
  const viaRawNested = await read({ path: join(viaRawRoot, 'sub') }, scoped);
  expect(viaRawNested.path).toBe(nested);
  expect(viaRawNested.parent).toBe(allowed);

  // Outside paths, parent, prefix collision (`/home2` vs `/home`), traversal, symlink escapes,
  // non-existent outside paths (no existence oracle), and omitted path when HOME is outside.
  for (const denied of [
    '/',
    base,
    siblingPrefix,
    join(siblingPrefix, 'missing'),
    join(allowed, '..', 'home2'),
    join(base, 'nonexistent-outside'),
    join(allowed, 'escape'),
    join(allowed, 'escape', 'missing'),
  ]) {
    await expect(read({ path: denied }, scoped)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  }
  await expect(read({}, scoped)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(read({ path: allowed }, { allowedWorkspaces: [] })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    read({ path: allowed }, { allowedWorkspaces: [join(base, 'vanished-root')] }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  // Omitted path succeeds when the default directory is inside `allowedWorkspaces`.
  const atDefault = await read(
    {},
    { allowedWorkspaces: [allowed], defaultPath: allowed },
  );
  expect(atDefault.path).toBe(allowed);
  expect(atDefault.parent).toBeNull();

  // Inside the allowed root, symlinks and genuine filesystem errors stay explicit.
  await expect(
    read({ path: join(allowed, 'internal-link') }, scoped),
  ).rejects.toMatchObject({
    code: 'SYMLINK_REFUSED',
  });
  await expect(read({ path: join(allowed, 'dangling') }, scoped)).rejects.toMatchObject({
    code: 'SYMLINK_REFUSED',
  });
  await expect(
    read({ path: join(base, 'outside-link-to-sub') }, scoped),
  ).rejects.toMatchObject({
    code: 'SYMLINK_REFUSED',
  });
  await expect(
    read({ path: join(allowed, 'missing-inside') }, scoped),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(read({ path: join(allowed, 'file.txt') }, scoped)).rejects.toMatchObject({
    code: 'NOT_A_DIRECTORY',
  });
});

test('control IPC directory.list enforces App Grant allowedWorkspaces, revocation, and grant.request guard', async () => {
  const dir = shortTempDir('stitchmux-dir-ipc-');
  roots.push(dir);
  const stateDir = join(dir, 'state');
  const workspace = join(dir, 'ws');
  const sibling = join(dir, 'ws2');
  const child = join(workspace, 'nested');
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling);
  writeFileSync(join(workspace, 'note.txt'), 'hello');
  symlinkSync(sibling, join(workspace, 'escape'));
  const m = makeMachine({ stateDir, rcPrefix: 'host-a' });

  const scopedIssued = await issueAppGrant(m, {
    appId: 'folder-picker',
    scope: 'owned-only',
    operations: ['directory.list'],
    allowedWorkspaces: [workspace],
  });
  const emptyIssued = await issueAppGrant(m, {
    appId: 'empty-picker',
    scope: 'owned-only',
    operations: ['directory.list'],
    allowedWorkspaces: [],
  });
  const allIssued = await issueAppGrant(m, {
    appId: 'all-picker',
    scope: 'all',
    operations: ['directory.list'],
    allowedWorkspaces: null,
  });

  const publisher = new ControlPublisher(m);
  const server = createControlServer(m, publisher);
  const socket = controlSocket(m);
  const owner = createControlClient({ socket });
  const scoped = createControlClient({ socket, grantToken: scopedIssued.token });
  const empty = createControlClient({ socket, grantToken: emptyIssued.token });
  const all = createControlClient({ socket, grantToken: allIssued.token });
  try {
    const listed = await scoped['directory.list']({ path: workspace, kind: 'dir' });
    expect(listed.path).toBe(realpathSync(workspace));
    expect(listed.parent).toBeNull();
    expect(listed.entries.map((entry) => entry.name)).toEqual(['nested']);
    expect(listed.total).toBe(1);

    const listedChild = await scoped['directory.list']({ path: child });
    expect(listedChild.parent).toBe(realpathSync(workspace));

    for (const req of [
      {},
      { path: '/' },
      { path: dir },
      { path: sibling },
      { path: join(workspace, 'escape') },
    ]) {
      await expect(scoped['directory.list'](req)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    }

    await expect(empty['directory.list']({ path: workspace })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    // `scope: 'all'` with `allowedWorkspaces: null` stays unrestricted (using canonical path, since
    // unrestricted `directoryStat` never follows `/tmp` -> `/private/tmp`).
    const unrestricted = await all['directory.list']({ path: realpathSync(sibling) });
    expect(unrestricted.path).toBe(realpathSync(sibling));
    expect(unrestricted.parent).toBe(realpathSync(dir));

    // `grant.request` rejects `directory.list` without `allowedWorkspaces`.
    await expect(
      owner['grant.request']({
        appId: 'picker-req',
        scope: 'owned-only',
        operations: ['directory.list'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', status: 400 });

    // Revoking the grant immediately blocks `directory.list`.
    await revokeAppGrant(m, { grantId: scopedIssued.grant.grantId });
    await expect(scoped['directory.list']({ path: workspace })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
    });
  } finally {
    await Promise.all([owner.close(), scoped.close(), empty.close(), all.close()]);
    server.accounts.close();
    server.grantStreams.close();
    publisher.close();
    await server.server.shutdown({ gracePeriodMs: 200, forceTimeoutMs: 100 });
    await server.observability.close();
  }
});
