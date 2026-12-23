import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  metricsPath,
  readMetricsFile,
  writeMetricsFile,
} from '../src/session/metricsFile.ts';
import {
  clearStatus,
  readLifecycle,
  resolveLiveState,
  SUPERVISOR_CLOSED_EVENT,
  writeLifecycle,
} from '../src/session/status.ts';

const lifecycle = (state: 'working' | 'idle', event: string) => ({ state, event, ts: 1 });

// Unique name so the roundtrip never collides with a real managed session; cleaned up after.
const NAME = 'zz-status-selftest';
afterAll(() => clearStatus(NAME));

test('lifecycle roundtrip (single-writer file, zod-validated on read)', async () => {
  await writeLifecycle(NAME, { state: 'working', ts: 1, event: 'UserPromptSubmit' });
  expect(readLifecycle(NAME)).toEqual({
    state: 'working',
    ts: 1,
    event: 'UserPromptSubmit',
  });
});

test('metrics roundtrip persists modelId and reads legacy files without modelId', async () => {
  await writeMetricsFile(NAME, {
    ts: 2,
    usedTokens: 120_000,
    contextSizeTokens: 1_000_000,
    model: 'Fable 5.2',
    modelId: 'claude-fable-5-2',
    costUsd: 1.2,
    renders: 1,
    rendersSince: 7,
    rateLimits: null,
  });
  expect(readMetricsFile(NAME)).toMatchObject({
    usedTokens: 120_000,
    model: 'Fable 5.2',
    modelId: 'claude-fable-5-2',
  });

  // Backwards compatibility: existing .metrics.json without a modelId field parses cleanly.
  const path = metricsPath(NAME);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      ts: 3,
      usedTokens: 50_000,
      contextSizeTokens: 1_000_000,
      model: 'Opus 5.5',
      costUsd: null,
      renders: 1,
      rendersSince: 3,
      rateLimits: null,
    }),
  );
  expect(readMetricsFile(NAME)).toMatchObject({
    ts: 3,
    usedTokens: 50_000,
    model: 'Opus 5.5',
    modelId: null,
  });
});

test('resolveLiveState requires positive or bounded evidence for each transition', () => {
  expect(
    resolveLiveState('working', lifecycle('idle', 'Stop'), {
      settled: true,
      why: 'turn-ended',
    }),
  ).toBe('working');
  expect(
    resolveLiveState('idle', lifecycle('working', 'UserPromptSubmit'), {
      settled: false,
      why: 'working',
    }),
  ).toBe('idle');
  expect(
    resolveLiveState('indeterminate', lifecycle('idle', 'Stop'), {
      settled: false,
      why: 'quiet-unproven',
    }),
  ).toBe('idle');
  expect(
    resolveLiveState('indeterminate', lifecycle('working', 'UserPromptSubmit'), {
      settled: false,
      why: 'quiet-unproven',
    }),
  ).toBe('working');
  expect(
    resolveLiveState('indeterminate', lifecycle('working', 'UserPromptSubmit'), {
      settled: true,
      why: 'idle-after-interrupt',
    }),
  ).toBe('idle');
  expect(resolveLiveState('indeterminate', null, null)).toBe('idle');
});

test('one ready frame without a spinner does not split one working turn', () => {
  const frames = ['working', 'indeterminate', 'working'] as const;
  const evidence = { settled: false, why: 'quiet-unproven' } as const;
  expect(
    frames.map((paneState) =>
      resolveLiveState(paneState, lifecycle('working', 'UserPromptSubmit'), evidence),
    ),
  ).toEqual(['working', 'working', 'working']);
});

test('bounded pane evidence bridges a blank frame without lifecycle identity', () => {
  const frames = ['working', 'indeterminate', 'working'] as const;
  const evidence = { settled: false, why: 'quiet-unproven' } as const;
  for (const status of [lifecycle('idle', SUPERVISOR_CLOSED_EVENT), null] as const) {
    expect(
      frames.map((paneState) => resolveLiveState(paneState, status, evidence)),
    ).toEqual(['working', 'working', 'working']);
  }
});

test('anonymous work expires instead of becoming permanently working', () => {
  const settled = { settled: true, why: 'idle-after-interrupt' } as const;
  expect(resolveLiveState('indeterminate', null, settled)).toBe('idle');
  expect(
    resolveLiveState(
      'indeterminate',
      lifecycle('idle', SUPERVISOR_CLOSED_EVENT),
      settled,
    ),
  ).toBe('idle');
  expect(
    resolveLiveState('indeterminate', lifecycle('idle', 'SessionStart'), {
      settled: false,
      why: 'not-drawn',
    }),
  ).toBe('idle');
});

test('missing / malformed file → null (safeParse guards, never throws)', () => {
  expect(readLifecycle('zz-nonexistent-xyz')).toBeNull();
  expect(readMetricsFile('zz-nonexistent-xyz')).toBeNull();
});

test('clearStatus drops BOTH files (stopped session shows no stale state)', async () => {
  await writeLifecycle(NAME, { state: 'idle', ts: 3, event: 'Stop' });
  await writeMetricsFile(NAME, {
    ts: 3,
    usedTokens: null,
    contextSizeTokens: null,
    model: null,
    costUsd: null,
    renders: 1,
    rendersSince: 7,
    rateLimits: null,
  });
  clearStatus(NAME);
  expect(readLifecycle(NAME)).toBeNull();
  expect(readMetricsFile(NAME)).toBeNull();
});
