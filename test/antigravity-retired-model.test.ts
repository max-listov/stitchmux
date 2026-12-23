import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { AppError } from 'stitchkit/contract';
import { retiredModelRefusal } from '../src/agent/antigravity/catalog.ts';
import { AntigravityOwner } from '../src/agent/antigravity/owner.ts';
import { runAntigravityProcess } from '../src/agent/antigravity/process.ts';
import { antigravityFixture } from './fixtures/antigravity.ts';
import { instance } from './helpers/present.ts';

// The fake agent offers gemini-4-neon, claude-opus-5-5 and gpt-oss-120b-medium; this one is gone.
const RETIRED = { provider: 'antigravity', model: 'gemini-3.8-flash' } as const;

test('a remembered model the agent no longer offers refuses the open as MODEL_UNAVAILABLE, naming what is offered', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(
    f.m,
    { ...f.session, modelSelection: RETIRED },
    async () => undefined,
  );
  try {
    const failure = await owner.open().then(
      () => null,
      (error: unknown) => error,
    );
    expect(AppError.is(failure)).toBe(true);
    if (!AppError.is(failure)) throw new Error('expected a refusal');
    expect(failure.code).toBe('MODEL_UNAVAILABLE');
    expect(failure.message).toBe(
      'Model antigravity/gemini-3.8-flash is no longer offered by Antigravity, so the session cannot resume on it (offered: gemini-4-neon, claude-opus-5-5, gpt-oss-120b-medium)',
    );
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('the runtime names the refusal in its failure instead of only pointing at the log', async () => {
  const f = antigravityFixture();
  try {
    const failure = await runAntigravityProcess(f.m, {
      ...f.session,
      modelSelection: RETIRED,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(instance(failure, Error).message).toStartWith(
      'Antigravity runtime refused: Model antigravity/gemini-3.8-flash is no longer offered by Antigravity',
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an offered model opens, and any other failure is left as it was', async () => {
  const f = antigravityFixture();
  const owner = new AntigravityOwner(
    f.m,
    {
      ...f.session,
      modelSelection: { provider: 'antigravity', model: 'claude-opus-5-5' },
    },
    async () => undefined,
  );
  try {
    await owner.open();
    expect(owner.identity.nativeSession?.runtime).toBe('antigravity');
  } finally {
    await owner.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
  expect(retiredModelRefusal(new Error('ACP session/resume failed'))).toBeNull();
  expect(retiredModelRefusal('model option has no value x (offered: y)')).toBeNull();
});
