import { expect, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeRuntimeInput } from '../src/runtime/input.ts';
import { writeRuntimeInterrupt } from '../src/runtime/interrupt.ts';
import { managedRuntimeRoot } from '../src/runtime/status.ts';
import { readPrivateJson } from '../src/runtime/store.ts';
import { makeMachine, makeSession } from './helpers.ts';

test('private snapshots keep callers separate and observe replacement, permissions and links', () => {
  const root = mkdtempSync('/tmp/stitchmux-private-snapshot-');
  const path = join(root, 'command.json');
  const schema = z.object({ value: z.number(), nested: z.unknown() }).strict();
  const put = (value: number) =>
    writeFileSync(path, JSON.stringify({ value, nested: { a: 1 } }), { mode: 0o600 });
  try {
    put(1);
    const first = readPrivateJson(path, schema);
    expect(first?.value).toBe(1);
    first && Object.assign(first.nested ?? {}, { a: 9 });
    expect(readPrivateJson(path, schema)?.nested).toEqual({ a: 1 });
    put(2);
    expect(readPrivateJson(path, schema)?.value).toBe(2);
    writeFileSync(join(root, 'next'), JSON.stringify({ value: 3, nested: {} }), {
      mode: 0o600,
    });
    renameSync(join(root, 'next'), path);
    expect(readPrivateJson(path, schema)?.value).toBe(3);
    expect(readPrivateJson(path, schema, 2)).toBeNull();
    chmodSync(path, 0o644);
    expect(readPrivateJson(path, schema)).toBeNull();
    chmodSync(path, 0o600);
    renameSync(path, join(root, 'target'));
    symlinkSync(join(root, 'target'), path);
    expect(readPrivateJson(path, schema)).toBeNull();
    rmSync(path);
    expect(readPrivateJson(path, schema)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeRuntimeInput creates a 0700 runtime directory and rejects an accessible one', async () => {
  const root = mkdtempSync('/tmp/stitchmux-runtime-input-');
  const machine = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
  const fresh = makeSession({ name: 'fresh', dir: root });
  const exposed = makeSession({ name: 'exposed', dir: root });
  const sample = {
    messageId: crypto.randomUUID(),
    nativeId: 'msg_1',
    text: 'ping',
    phase: 'queued' as const,
  };
  try {
    await writeRuntimeInput(machine, fresh, sample);
    expect(lstatSync(managedRuntimeRoot(machine, fresh)).mode & 0o777).toBe(0o700);
    const exposedDir = managedRuntimeRoot(machine, exposed);
    mkdirSync(exposedDir, { recursive: true });
    chmodSync(exposedDir, 0o755);
    await expect(writeRuntimeInput(machine, exposed, sample)).rejects.toThrow(
      'Runtime directory must be a private directory owned by the current user',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('defineMailbox.write creates a 0700 runtime directory and rejects an accessible one', async () => {
  const root = mkdtempSync('/tmp/stitchmux-runtime-mailbox-');
  const machine = makeMachine({ stateDir: root, rcPrefix: 'host-a' });
  const fresh = makeSession({ name: 'fresh', dir: root });
  const exposed = makeSession({ name: 'exposed', dir: root });
  const sample = {
    generation: crypto.randomUUID(),
    turnId: 'turn-1',
    phase: 'queued' as const,
  };
  try {
    await writeRuntimeInterrupt(machine, fresh, sample);
    expect(lstatSync(managedRuntimeRoot(machine, fresh)).mode & 0o777).toBe(0o700);
    const exposedDir = managedRuntimeRoot(machine, exposed);
    mkdirSync(exposedDir, { recursive: true });
    chmodSync(exposedDir, 0o755);
    await expect(writeRuntimeInterrupt(machine, exposed, sample)).rejects.toThrow(
      'Runtime directory must be a private directory owned by the current user',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
