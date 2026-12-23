import { expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createBoundedAdmission } from 'stitchkit/application';
import { HostCatalogCache } from '../src/control/modelCatalogCache.ts';
import { readControlModels } from '../src/control/models.ts';
import { sessionOperations } from '../src/control/operations/session.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ControlModelsReadSchema } from '../src/control/schema/model.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { makeMachine } from './helpers.ts';

function fixture() {
  const root = mkdtempSync('/tmp/stitchmux-catalog-test-');
  const bin = join(root, 'codex');
  copyFileSync(join(import.meta.dir, 'fixtures/catalog-server.ts'), bin);
  chmodSync(bin, 0o700);
  const machine = makeMachine({
    codexBin: bin,
    codexHome: root,
    stateDir: join(root, 'state'),
  });
  return { root, machine };
}

test('the host catalog operation answers from the daemon read, dated when it was observed', async () => {
  const f = fixture();
  const control = createControlOperations(
    f.machine,
    new ControlPublisher(f.machine),
    new ExternalStatusPublisher(f.machine.rcPrefix),
  );
  try {
    const input = ControlModelsReadSchema.parse({ runtime: 'codex' });
    const first = await control.operations.models(input);
    // A read computed on the spot carries no observation instant; one served from the host read does.
    expect(first.source.observedAt).not.toBeNull();
    expect(first.source.freshness).toBe('live');
    expect(first.data[0]).toMatchObject({ id: 'preset-a', model: 'model-a' });
    const second = await control.operations.models(input);
    expect(second.source.observedAt).toBe(first.source.observedAt);
  } finally {
    control.catalog.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('model.list refreshes an expired host catalog entry and returns live on the first call', async () => {
  const f = fixture();
  const clock = { now: 1_700_000_000_000 };
  const catalog = new HostCatalogCache(
    (input, signal) => readControlModels(f.machine, input, signal),
    {
      liveMs: 1_000,
      readMs: 60_000,
      waitMs: 7_000,
      now: () => clock.now,
    },
  );
  const operations = sessionOperations({
    m: f.machine,
    publisher: new ControlPublisher(f.machine),
    external: new ExternalStatusPublisher(f.machine.rcPrefix),
    mutations: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
    waits: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
    reads: createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
    catalog,
    dependencies: {},
  });
  try {
    const input = ControlModelsReadSchema.parse({ runtime: 'codex' });
    const initial = await operations.models(input);
    expect(initial.source.freshness).toBe('live');
    expect(initial.source.observedAt).toBe(new Date(clock.now).toISOString());

    // Advance past liveMs: the very first model.list call after TTL expiry must wait for the live
    // probe and return freshness: 'live' with a new observedAt instead of a false 'stale'.
    clock.now += 15 * 60_000;
    const afterExpiry = await operations.models(input);
    expect(afterExpiry.source.freshness).toBe('live');
    expect(afterExpiry.source.observedAt).toBe(new Date(clock.now).toISOString());
    expect(afterExpiry.data[0]).toMatchObject({ id: 'preset-a', model: 'model-a' });
  } finally {
    catalog.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
