import { expect, test } from 'bun:test';
import { AppError } from 'stitchkit';
import {
  HOST_CATALOG_WAIT_MS,
  HostCatalogCache,
} from '../src/control/modelCatalogCache.ts';
import { CONTROL_MODELS_CALL_BUDGET_MS } from '../src/control/operations/session.ts';
import { controlContract } from '../src/control/schema/contract.ts';
import {
  type ControlModelCatalog,
  ControlModelsReadSchema,
} from '../src/control/schema/model.ts';
import { instance } from './helpers/present.ts';

const input = ControlModelsReadSchema.parse({});

function catalog(id: string): ControlModelCatalog {
  return {
    source: {
      kind: 'host',
      machine: 'host-a',
      provider: 'openai',
      providerLabel: null,
      runtime: 'codex',
      observedAt: null,
      freshness: null,
    },
    data: [
      {
        id,
        displayName: id,
        description: '',
        hidden: false,
        isDefault: true,
        inputModalities: ['text'],
        serviceTiers: [],
      },
    ],
    nextCursor: null,
  };
}

/** A read the test finishes by hand, standing in for a metadata App Server's cold start. */
function controlledRead() {
  const calls: Array<{
    signal: AbortSignal;
    resolve: (value: ControlModelCatalog) => void;
    reject: (e: unknown) => void;
  }> = [];
  const read = (_input: unknown, signal: AbortSignal) =>
    new Promise<ControlModelCatalog>((resolve, reject) =>
      calls.push({ signal, resolve, reject }),
    );
  return { read, calls };
}

function cache(
  read: (_input: unknown, signal: AbortSignal) => Promise<ControlModelCatalog>,
  clock: { now: number },
) {
  return new HostCatalogCache(read, {
    liveMs: 1_000,
    readMs: 60_000,
    waitMs: 30,
    now: () => clock.now,
  });
}

test('a caller with no copy is told the read is still running, and the read carries on', async () => {
  const clock = { now: 10_000 };
  const { read, calls } = controlledRead();
  const hosts = cache(read, clock);
  const refusal = await hosts.get(input).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(AppError);
  expect(instance(refusal, AppError).code).toBe('UNAVAILABLE');
  expect(calls.length).toBe(1);
  calls[0]?.resolve(catalog('model-a'));
  await Bun.sleep(0);
  const served = await hosts.get(input);
  expect(calls.length).toBe(1);
  expect(served.data.map((row) => row.id)).toEqual(['model-a']);
  expect(served.source.observedAt).toBe(new Date(10_000).toISOString());
  expect(served.source.freshness).toBe('live');
});

test('a read that finishes within the wait is answered directly', async () => {
  const clock = { now: 0 };
  const hosts = cache(async () => catalog('model-a'), clock);
  expect((await hosts.get(input)).data[0]?.id).toBe('model-a');
});

test('an old copy is served as stale while exactly one fresh read runs', async () => {
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = cache(read, clock);
  void hosts.refresh(input);
  calls[0]?.resolve(catalog('old'));
  await Bun.sleep(0);
  clock.now = 5_000;
  const first = await hosts.get(input);
  const second = await hosts.get(input);
  expect(first.source.freshness).toBe('stale');
  expect(second.data[0]?.id).toBe('old');
  expect(calls.length).toBe(2);
  calls[1]?.resolve(catalog('new'));
  await Bun.sleep(0);
  const renewed = await hosts.get(input);
  expect(renewed.data[0]?.id).toBe('new');
  expect(renewed.source.freshness).toBe('live');
});

test('a failed read keeps the last good copy and the next caller retries', async () => {
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = cache(read, clock);
  void hosts.refresh(input);
  calls[0]?.resolve(catalog('good'));
  await Bun.sleep(0);
  clock.now = 5_000;
  await hosts.get(input);
  calls[1]?.reject(new Error('provider went away'));
  await Bun.sleep(0);
  expect((await hosts.get(input)).data[0]?.id).toBe('good');
  expect(calls.length).toBe(3);
});

test('a read that fails before any copy exists fails the caller waiting on it', async () => {
  const clock = { now: 0 };
  const hosts = cache(async () => {
    throw new AppError('UNAVAILABLE', {
      message: 'Model catalog is unavailable',
      status: 503,
    });
  }, clock);
  const error = await hosts.get(input).catch((e: unknown) => e);
  expect(instance(error, AppError).message).toBe('Model catalog is unavailable');
});

test('closing the cache cancels a read in flight', async () => {
  let seen: AbortSignal | undefined;
  const hosts = new HostCatalogCache(
    (_input, signal) => {
      seen = signal;
      return new Promise(() => {});
    },
    { liveMs: 1_000, readMs: 60_000, waitMs: 5, now: () => 0 },
  );
  await hosts.get(input).catch(() => {
    // the wait ends before the read does, which is the case under test
  });
  expect(seen?.aborted).toBe(false);
  hosts.close();
  expect(seen?.aborted).toBe(true);
});

test('named profiles keep separate host catalog cache entries', async () => {
  const seenProfiles: Array<string | undefined> = [];
  const hosts = new HostCatalogCache(
    async (req) => {
      seenProfiles.push(req.profile);
      return catalog(`model-${req.profile ?? 'default'}`);
    },
    { liveMs: 10_000, readMs: 60_000, waitMs: 100, now: () => 0 },
  );
  const def = await hosts.get(ControlModelsReadSchema.parse({ runtime: 'antigravity' }));
  const second = await hosts.get(
    ControlModelsReadSchema.parse({ runtime: 'antigravity', profile: '2' }),
  );
  expect(def.data[0]?.id).toBe('model-default');
  expect(second.data[0]?.id).toBe('model-2');
  expect(seenProfiles).toEqual([undefined, '2']);
});

test('an expired copy waits boundedly for a live refresh and returns live on the first call', async () => {
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = new HostCatalogCache(read, {
    liveMs: 1_000,
    readMs: 60_000,
    waitMs: 500,
    now: () => clock.now,
  });
  void hosts.refresh(input);
  calls[0]?.resolve(catalog('old'));
  await Bun.sleep(0);
  clock.now = 5_000;

  const firstPromise = hosts.get(input);
  const secondPromise = hosts.get(input);
  expect(calls.length).toBe(2);
  clock.now = 5_050;
  calls[1]?.resolve(catalog('fresh'));
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  expect(first.data[0]?.id).toBe('fresh');
  expect(first.source.freshness).toBe('live');
  expect(first.source.observedAt).toBe(new Date(5_050).toISOString());
  expect(second.data[0]?.id).toBe('fresh');
  expect(second.source.freshness).toBe('live');
});

test('an expired copy degrades immediately to stale when the live refresh fails and next caller retries', async () => {
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = new HostCatalogCache(read, {
    liveMs: 1_000,
    readMs: 60_000,
    waitMs: 5_000,
    now: () => clock.now,
  });
  void hosts.refresh(input);
  calls[0]?.resolve(catalog('good'));
  await Bun.sleep(0);
  clock.now = 5_000;

  const startedAt = Date.now();
  const degradedPromise = hosts.get(input);
  calls[1]?.reject(new Error('provider unreachable'));
  const degraded = await degradedPromise;
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  expect(degraded.data[0]?.id).toBe('good');
  expect(degraded.source.freshness).toBe('stale');

  const retryPromise = hosts.get(input);
  expect(calls.length).toBe(3);
  clock.now = 5_100;
  calls[2]?.resolve(catalog('recovered'));
  const recovered = await retryPromise;
  expect(recovered.data[0]?.id).toBe('recovered');
  expect(recovered.source.freshness).toBe('live');
});

test('caller abort on expired or cold read rejects without cancelling background refresh or starting on pre-aborted signal', async () => {
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = new HostCatalogCache(read, {
    liveMs: 1_000,
    readMs: 60_000,
    waitMs: 5_000,
    now: () => clock.now,
  });

  const preAborted = new AbortController();
  preAborted.abort(new Error('already-aborted'));
  await expect(hosts.get(input, preAborted.signal)).rejects.toThrow('already-aborted');
  expect(calls.length).toBe(0);

  // Mid-wait abort on a cold read rejects the caller while keeping the single background read alive.
  const coldCaller = new AbortController();
  const coldWaiting = hosts
    .get(input, coldCaller.signal)
    .catch((error: unknown) => error);
  expect(calls.length).toBe(1);
  coldCaller.abort(new Error('cold-caller-gone'));
  const coldError = await coldWaiting;
  expect(coldError).toBeInstanceOf(Error);
  expect(instance(coldError, Error).message).toBe('cold-caller-gone');
  expect(calls[0]?.signal.aborted).toBe(false);
  calls[0]?.resolve(catalog('old'));
  await Bun.sleep(0);
  expect((await hosts.get(input)).data[0]?.id).toBe('old');

  clock.now = 5_000;
  await expect(hosts.get(input, preAborted.signal)).rejects.toThrow('already-aborted');
  expect(calls.length).toBe(1);

  const caller = new AbortController();
  const waiting = hosts.get(input, caller.signal).catch((error: unknown) => error);
  expect(calls.length).toBe(2);
  caller.abort(new Error('caller-gone'));
  const abortedError = await waiting;
  expect(abortedError).toBeInstanceOf(Error);
  expect(instance(abortedError, Error).message).toBe('caller-gone');
  expect(calls[1]?.signal.aborted).toBe(false);

  clock.now = 5_200;
  calls[1]?.resolve(catalog('refreshed-after-abort'));
  await Bun.sleep(0);
  const next = await hosts.get(input);
  expect(next.data[0]?.id).toBe('refreshed-after-abort');
  expect(next.source.freshness).toBe('live');
});

test('closing the cache immediately rejects cold and expired waiters with UNAVAILABLE and ignores late resolutions', async () => {
  // Cold waiter closes immediately with UNAVAILABLE and aborts the in-flight read signal.
  {
    const { read, calls } = controlledRead();
    const hosts = new HostCatalogCache(read, {
      liveMs: 1_000,
      readMs: 60_000,
      waitMs: 5_000,
      now: () => 0,
    });
    const startedAt = Date.now();
    const coldWaiter = hosts.get(input).catch((error: unknown) => error);
    hosts.close();
    const closedError = await coldWaiter;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(closedError).toBeInstanceOf(AppError);
    expect(instance(closedError, AppError).code).toBe('UNAVAILABLE');
    expect(calls[0]?.signal.aborted).toBe(true);
  }

  // Expired waiter closes immediately with UNAVAILABLE and rejects later reads.
  const clock = { now: 0 };
  const { read, calls } = controlledRead();
  const hosts = new HostCatalogCache(read, {
    liveMs: 1_000,
    readMs: 60_000,
    waitMs: 5_000,
    now: () => clock.now,
  });
  void hosts.refresh(input);
  calls[0]?.resolve(catalog('old'));
  await Bun.sleep(0);
  clock.now = 5_000;

  const startedAt = Date.now();
  const waiter = hosts.get(input).catch((error: unknown) => error);
  hosts.close();
  const closedError = await waiter;
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  expect(closedError).toBeInstanceOf(AppError);
  expect(instance(closedError, AppError).code).toBe('UNAVAILABLE');
  expect(calls[1]?.signal.aborted).toBe(true);

  calls[1]?.resolve(catalog('late'));
  await Bun.sleep(0);
  const afterClose = await hosts.get(input).catch((error: unknown) => error);
  expect(afterClose).toBeInstanceOf(AppError);
  expect(instance(afterClose, AppError).code).toBe('UNAVAILABLE');
});

test('synchronous throw from read cleans up inflight on cold and expired paths and allows retry', async () => {
  const clock = { now: 0 };
  let attempt = 0;
  const hosts = new HostCatalogCache(
    () => {
      attempt++;
      if (attempt === 1) throw new Error('sync-cold-boom');
      if (attempt === 2) return Promise.resolve(catalog('good'));
      if (attempt === 3) throw new Error('sync-expired-boom');
      return Promise.resolve(catalog('recovered'));
    },
    { liveMs: 1_000, readMs: 60_000, waitMs: 5_000, now: () => clock.now },
  );

  await expect(hosts.get(input)).rejects.toThrow('sync-cold-boom');
  const first = await hosts.get(input);
  expect(first.data[0]?.id).toBe('good');
  expect(first.source.freshness).toBe('live');

  clock.now = 5_000;
  const degraded = await hosts.get(input);
  expect(degraded.data[0]?.id).toBe('good');
  expect(degraded.source.freshness).toBe('stale');

  clock.now = 5_100;
  const recovered = await hosts.get(input);
  expect(recovered.data[0]?.id).toBe('recovered');
  expect(recovered.source.freshness).toBe('live');
  expect(attempt).toBe(4);
});

test('preserves provider observedAt without stretching TTL or forging an already-expired timestamp into live', async () => {
  const clock = { now: 10_000 };
  const diskObservedAt = new Date(9_300).toISOString();
  let reads = 0;
  const hosts = new HostCatalogCache(
    async () => {
      reads++;
      const item = catalog(reads === 1 ? 'disk-cached' : 'fresh-probe');
      return {
        ...item,
        source: {
          ...item.source,
          observedAt: reads === 1 ? diskObservedAt : new Date(clock.now).toISOString(),
          freshness: 'live',
        },
      };
    },
    { liveMs: 1_000, readMs: 60_000, waitMs: 500, now: () => clock.now },
  );
  const first = await hosts.get(input);
  expect(reads).toBe(1);
  expect(first.data[0]?.id).toBe('disk-cached');
  expect(first.source.freshness).toBe('live');
  expect(first.source.observedAt).toBe(diskObservedAt);

  // 400ms later, age from 9_300 is 1_100 >= liveMs (1_000), so it refreshes rather than staying live for another full TTL.
  clock.now = 10_400;
  const second = await hosts.get(input);
  expect(reads).toBe(2);
  expect(second.data[0]?.id).toBe('fresh-probe');
  expect(second.source.freshness).toBe('live');
  expect(second.source.observedAt).toBe(new Date(10_400).toISOString());

  // Already-expired provider observedAt must never be overwritten to now / live.
  const expiredObservedAt = new Date(5_000).toISOString();
  const staleProviderCache = new HostCatalogCache(
    async () => {
      const item = catalog('already-expired');
      return {
        ...item,
        source: { ...item.source, observedAt: expiredObservedAt, freshness: 'live' },
      };
    },
    { liveMs: 1_000, readMs: 60_000, waitMs: 500, now: () => 10_000 },
  );
  const staleResult = await staleProviderCache.get(input);
  expect(staleResult.source.observedAt).toBe(expiredObservedAt);
  expect(staleResult.source.freshness).toBe('stale');
});

test('model.list wait budget fits strictly inside admission budget and contract timeout', () => {
  const contractTimeout = controlContract.endpoints['model.list'].timeout;
  expect(contractTimeout).toBeDefined();
  expect(HOST_CATALOG_WAIT_MS).toBeLessThan(CONTROL_MODELS_CALL_BUDGET_MS);
  expect(CONTROL_MODELS_CALL_BUDGET_MS).toBeLessThan(contractTimeout ?? 0);
});
