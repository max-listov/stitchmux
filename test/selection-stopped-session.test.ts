import { expect, test } from 'bun:test';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from 'stitchkit/contract';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { managedPeer } from '../src/chat/identity.ts';
import {
  changedTurnOptions,
  describeTurnDefaultsChange,
} from '../src/commands/restartModel.ts';
import { SelectionUpdateSchema } from '../src/control/schema/selection.ts';
import { updateControlSelection } from '../src/control/selection.ts';
import type { NativeTurnOptions } from '../src/runtime/selectionSchema.ts';
import {
  managedRuntimeRoot,
  nativeOwnerLockPath,
  readManagedRuntimeStatus,
} from '../src/runtime/status.ts';
import { privateRuntimeDirectory } from '../src/runtime/store.ts';
import { appendSession } from '../src/session/registry.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { withLock } from '../src/util/lock.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';

// The fake agent offers gemini-4-neon, claude-opus-5-5 and gpt-oss-120b-medium; this one is gone.
const RETIRED = { provider: 'antigravity', model: 'gemini-3.8-flash' } as const;

/** A registered session that once ran, as a blocked one is: it has its provider conversation. */
function retiredSession(f: ReturnType<typeof antigravityFixture>): Session {
  return {
    ...f.session,
    modelSelection: RETIRED,
    nativeSession: {
      runtime: 'antigravity',
      id: '11111111-1111-4111-8111-111111111111',
      version: '1.5.14',
    },
  };
}

function update(m: MachineConfig, s: Session, model: string, expectedRevision = 0) {
  return updateControlSelection(
    m,
    SelectionUpdateSchema.parse({
      target: managedPeer(m.rcPrefix, s),
      registrationGeneration: s.registrationGeneration,
      operationId: crypto.randomUUID(),
      expectedRevision,
      options: { runtime: 'antigravity', model: { provider: 'antigravity', model } },
    }),
    AbortSignal.timeout(15_000),
  );
}

async function refusal(
  run: Promise<unknown>,
): Promise<{ code: string; message: string }> {
  const error = await run.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!AppError.is(error)) throw new Error(`expected a refusal, got ${String(error)}`);
  return { code: error.code, message: error.message };
}

test('a stopped session whose provider retired its model takes a new one and opens with it', async () => {
  const f = antigravityFixture();
  const session = retiredSession(f);
  try {
    await appendSession(f.m, session);
    // Nothing runs it: the status is not live, which used to refuse every change as NOT_IDLE.
    expect(readManagedRuntimeStatus(f.m, session).status).not.toBe('live');

    const changed = await update(f.m, session, 'claude-opus-5-5');
    expect(changed.current).toEqual({
      revision: 1,
      options: {
        runtime: 'antigravity',
        model: { provider: 'antigravity', model: 'claude-opus-5-5' },
      },
    });

    // The next owner opens the conversation with the stored selection, not the retired model.
    const owner = new AntigravityOwner(f.m, session, async () => undefined);
    try {
      await owner.open();
      const live = readManagedRuntimeStatus(f.m, owner.identity);
      expect(live.status).toBe('live');
      expect(live.snapshot?.nativeSelection?.model.model).toBe('claude-opus-5-5');
    } finally {
      await owner.close();
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a stopped session is checked against its host catalog, and revision CAS still holds', async () => {
  const f = antigravityFixture();
  const session = retiredSession(f);
  try {
    await appendSession(f.m, session);
    expect(await refusal(update(f.m, session, 'gemini-3.8-flash'))).toEqual({
      code: 'UNSUPPORTED',
      message: "Model antigravity/gemini-3.8-flash is absent from this runtime's catalog",
    });
    expect((await refusal(update(f.m, session, 'gemini-4-neon', 7))).code).toBe(
      'REVISION_CONFLICT',
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an owner holding the session refuses a change made without the live path', async () => {
  const f = antigravityFixture();
  const session = retiredSession(f);
  try {
    await appendSession(f.m, session);
    // An owner that is opening (or failing) holds the owner lock before its status is live; like
    // the owner, the test makes the runtime directory private before taking it.
    privateRuntimeDirectory(managedRuntimeRoot(f.m, session));
    const outcome = await withLock(
      nativeOwnerLockPath(f.m, session),
      () => refusal(update(f.m, session, 'claude-opus-5-5')),
      'test owner',
    );
    expect(outcome).toEqual({
      code: 'NOT_IDLE',
      message: 'Native session owner is running but not between turns',
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 20_000);

test('a stopped session reads its host catalog without holding the owner lock', async () => {
  const f = antigravityFixture();
  // A session its owner can open: the model it remembers is still offered.
  const session: Session = {
    ...retiredSession(f),
    modelSelection: { provider: 'antigravity', model: 'gemini-4-neon' },
  };
  const gate = join(f.dir, 'probe-gate');
  try {
    await appendSession(f.m, session);
    writeFileSync(gate, '');
    const change = refusal(update(f.m, session, 'claude-opus-5-5'));
    await waitFor(() => existsSync(join(f.dir, 'probe-started')), 15_000);
    // While the probe is still running, an owner starting now (a heal, `start`) takes the session
    // the way `runAntigravityProcess` does: the owner lock with the owner's own wait, then open.
    privateRuntimeDirectory(managedRuntimeRoot(f.m, session));
    const outcome = await withLock(
      nativeOwnerLockPath(f.m, session),
      async () => {
        const owner = new AntigravityOwner(f.m, session, async () => undefined);
        try {
          await owner.open();
          const live = readManagedRuntimeStatus(f.m, owner.identity).status;
          rmSync(gate);
          return { live, change: await change };
        } finally {
          await owner.close();
        }
      },
      'native runtime owner',
    );
    // The owner held the session, so the change made without it is refused, not applied.
    expect(outcome).toEqual({
      live: 'live',
      change: {
        code: 'NOT_IDLE',
        message: 'Native session owner is running but not between turns',
      },
    });
  } finally {
    rmSync(gate, { force: true });
    rmSync(f.dir, { recursive: true, force: true });
  }
}, 30_000);

async function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`not observed within ${timeoutMs} ms`);
    await Bun.sleep(20);
  }
}

test('restart --model drops the old effort unless one is named, and names what changed', () => {
  const current: NativeTurnOptions = {
    runtime: 'antigravity',
    model: { provider: 'antigravity', model: 'gemini-3.8-flash' },
    effort: 'high',
  };
  const modelOnly = changedTurnOptions(current, { model: 'claude-opus-5-5' });
  expect(modelOnly).toEqual({
    runtime: 'antigravity',
    model: { provider: 'antigravity', model: 'claude-opus-5-5' },
  });
  expect(
    changedTurnOptions(current, { model: 'claude-opus-5-5', effort: 'medium' }),
  ).toEqual({
    runtime: 'antigravity',
    model: { provider: 'antigravity', model: 'claude-opus-5-5' },
    effort: 'medium',
  });
  expect(changedTurnOptions(current, { effort: 'low' })).toEqual({
    runtime: 'antigravity',
    model: { provider: 'antigravity', model: 'gemini-3.8-flash' },
    effort: 'low',
  });
  expect(() =>
    changedTurnOptions(
      { runtime: 'custom', model: { provider: 'openai', model: 'a' } },
      { effort: 'high' },
    ),
  ).toThrow(/do not fit a custom session/);
  expect(
    describeTurnDefaultsChange(
      { revision: 0, options: current },
      { revision: 1, options: modelOnly },
    ),
  ).toBe(
    'model antigravity/gemini-3.8-flash → antigravity/claude-opus-5-5, effort high → model default',
  );
});
