import { expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractAcpAvailableCommands } from '../src/agent/antigravity/owner.ts';
import { AntigravityProjection } from '../src/agent/antigravity/projection.ts';
import { antigravityTranscriptPath } from '../src/agent/antigravity/transcript.ts';
import { writeClaudeCommands } from '../src/agent/claude/native/commands.ts';
import { managedPeer } from '../src/chat/identity.ts';
import { ContentBuffer } from '../src/content/buffer.ts';
import {
  antigravityCheckpointMarker,
  antigravityContextApi,
  antigravityHasCompactionHistory,
} from '../src/context/antigravity.ts';
import { readControlCommands, runControlCommand } from '../src/control/command.ts';
import { compactControlContext } from '../src/control/context.ts';
import { runtimeCapabilities } from '../src/runtime/capabilities.ts';
import { readRuntimeInput } from '../src/runtime/input.ts';
import { ManagedRuntimeStatusWriter } from '../src/runtime/status.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

async function writeLiveStatus(
  m: MachineConfig,
  session: Session & { nativeSession: NonNullable<Session['nativeSession']> },
  generation: string,
): Promise<void> {
  const buffer = new ContentBuffer(m, session, generation);
  const projection = new AntigravityProjection(m, session, buffer, generation, process.pid);
  projection.ready();
  const writer = new ManagedRuntimeStatusWriter(m, session);
  await writer.write(projection.snapshot());
}

test('Antigravity capabilities advertise commandCatalog and compaction for native sessions and disable both for delegated children', () => {
  const nativeCaps = runtimeCapabilities({ agent: 'antigravity', runtime: 'native' });
  expect(nativeCaps.commandCatalog).toBe(true);
  expect(nativeCaps.compaction).toBe(true);

  const delegatedCaps = runtimeCapabilities({
    agent: 'antigravity',
    runtime: 'native',
    delegation: {
      requestId: crypto.randomUUID(),
      policyDigest: 'a'.repeat(64),
    } as unknown as Session['delegation'],
  });
  expect(delegatedCaps.commandCatalog).toBe(false);
  expect(delegatedCaps.compaction).toBe(false);
});

test('extractAcpAvailableCommands normalizes available_commands_update and feeds command.list / command.run', async () => {
  const f = antigravityFixture();
  try {
    const parsed = extractAcpAvailableCommands({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: '/plan', description: 'Plan carefully before coding' },
        { name: 'plan', description: 'Duplicate skill name ignored' },
        { name: 'goal', description: 'Run until finished', input: { hint: '<goal>' } },
      ],
    });
    expect(parsed).toEqual([
      { name: 'plan', description: 'Plan carefully before coding', argumentHint: '', aliases: [] },
      { name: 'goal', description: 'Run until finished', argumentHint: '<goal>', aliases: [] },
    ]);
    expect(
      extractAcpAvailableCommands({ sessionUpdate: 'usage_update', used: 10, size: 100 }),
    ).toBeNull();

    const session = {
      ...f.session,
      nativeSession: {
        runtime: 'antigravity' as const,
        id: crypto.randomUUID(),
        version: '1.5.18',
      },
    };
    const generation = session.registrationGeneration as string;
    await appendSession(f.m, session);
    await writeLiveStatus(f.m, session, generation);
    await writeClaudeCommands(f.m, session, parsed ?? []);

    const target = managedPeer(f.m.rcPrefix, session);
    const listed = readControlCommands(f.m, target);
    expect(listed.data.map((c) => c.name)).toEqual(['plan', 'goal']);

    const opId = crypto.randomUUID();
    const receipt = await runControlCommand(
      f.m,
      { target, command: 'plan', args: 'add tests', operationId: opId },
      AbortSignal.timeout(5_000),
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.text).toBe('/plan add tests');
    const mailbox = readRuntimeInput(f.m, session);
    expect(mailbox?.kind).toBe('command');
    expect(mailbox?.text).toBe('/plan add tests');

    // Negative control: undeclared command is rejected with UNSUPPORTED.
    await expect(
      runControlCommand(
        f.m,
        { target, command: 'nonexistent', operationId: crypto.randomUUID() },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('Antigravity compaction reads CHECKPOINT markers and refuses empty conversations before dispatching', async () => {
  const f = antigravityFixture();
  try {
    const nativeId = crypto.randomUUID();
    const session = {
      ...f.session,
      nativeSession: { runtime: 'antigravity' as const, id: nativeId, version: '1.5.18' },
    };
    const generation = session.registrationGeneration as string;
    await appendSession(f.m, session);
    await writeLiveStatus(f.m, session, generation);
    const transcriptPath = antigravityTranscriptPath(session, f.m);
    expect(transcriptPath).not.toBeNull();
    mkdirSync(join(transcriptPath as string, '..'), { recursive: true });
    const target = managedPeer(f.m.rcPrefix, session);

    expect(antigravityCheckpointMarker(undefined)).toBeNull();
    expect(
      antigravityCheckpointMarker(JSON.stringify({ type: 'USER_INPUT', status: 'DONE' })),
    ).toBeNull();
    expect(
      antigravityCheckpointMarker(
        JSON.stringify({
          type: 'CHECKPOINT',
          status: 'DONE',
          step_index: 3,
          created_at: '2026-11-29T15:14:42Z',
        }),
      ),
    ).toBe('3:2026-11-29T15:14:42Z');

    // Negative control: empty transcript refuses compaction before touching the model.
    expect(antigravityHasCompactionHistory(transcriptPath)).toBe(false);
    await expect(
      compactControlContext(
        f.m,
        {
          target,
          registrationGeneration: generation,
          operationId: crypto.randomUUID(),
          generation,
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    let compactCalls = 0;
    const api = antigravityContextApi(f.m, session, async () => {
      compactCalls += 1;
    });
    expect(await api.compactionMarker(AbortSignal.timeout(1_000))).toBeNull();
    await expect(api.compact(AbortSignal.timeout(1_000))).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(compactCalls).toBe(0);

    // Positive control: transcript with PLANNER_RESPONSE allows compact and tracks CHECKPOINT markers.
    writeFileSync(
      transcriptPath as string,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'hi' })}\n${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' })}\n`,
    );
    expect(antigravityHasCompactionHistory(transcriptPath)).toBe(true);
    await api.compact(AbortSignal.timeout(1_000));
    expect(compactCalls).toBe(1);

    writeFileSync(
      transcriptPath as string,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE' })}\n${JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE', created_at: '2026-11-29T15:14:42Z' })}\n`,
    );
    expect(await api.compactionMarker(AbortSignal.timeout(1_000))).toBe('3:2026-11-29T15:14:42Z');
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
