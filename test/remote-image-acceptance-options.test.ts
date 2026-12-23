import { expect, test } from 'bun:test';
import { remoteImageAcceptance } from '../scripts/remote-image-acceptance.ts';
import type { ImageService } from '../scripts/remote-image-operations.ts';
import { standIn } from './helpers/present.ts';

/** A service that lists `catalog` and records the create request, then stops the run there. */
function recordingService(catalog: { id: string; provider: string }[]) {
  const creates: unknown[] = [];
  const service = standIn<ImageService>({
    'model.list': async () => ({
      data: catalog.map((row) => ({
        ...row,
        model: row.id,
        inputModalities: ['text', 'image'],
      })),
      nextCursor: null,
    }),
    'session.create': async (request: unknown) => {
      creates.push(request);
      throw Object.assign(new Error('stop after create'), { code: 'STOP' });
    },
  });
  return { service, creates };
}

const base = {
  workspace: '/tmp',
  namePrefix: 'image-accept-abcd1234',
  runtimes: ['opencode'] as const,
};

test('the OpenCode image model is the first the catalog has, and environment reaches create', async () => {
  // A catalog without the first preference: the next one it lists is taken.
  const { service, creates } = recordingService([
    { id: 'google/gemini-3.1-flash-lite', provider: 'openrouter' },
    { id: 'google/gemini-3-flash-preview', provider: 'openrouter' },
  ]);
  const environment = [{ name: 'OPENROUTER_API_KEY', value: 'test-key' }];
  await expect(
    remoteImageAcceptance(service, { ...base, environment }),
  ).rejects.toThrow();
  expect(creates).toEqual([
    expect.objectContaining({
      modelSelection: { provider: 'openrouter', model: 'google/gemini-3-flash-preview' },
      environment,
    }),
  ]);
});

test('a named model is used, and one the catalog does not list stops the run before create', async () => {
  const listed = recordingService([
    { id: 'google/gemini-3.1-flash-lite', provider: 'openrouter' },
  ]);
  await expect(
    remoteImageAcceptance(listed.service, {
      ...base,
      models: { opencode: 'google/gemini-3.1-flash-lite' },
    }),
  ).rejects.toThrow();
  expect(listed.creates).toEqual([
    expect.objectContaining({
      modelSelection: { provider: 'openrouter', model: 'google/gemini-3.1-flash-lite' },
    }),
  ]);
  const missing = recordingService([
    { id: 'google/gemini-3.1-flash-lite', provider: 'openrouter' },
  ]);
  await expect(
    remoteImageAcceptance(missing.service, {
      ...base,
      models: { opencode: 'absent/model' },
    }),
  ).rejects.toThrow();
  expect(missing.creates).toEqual([]);
});
