import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BoundedAdmissionRefusalError,
  createBoundedAdmission,
} from 'stitchkit/application';
import { withWaitingQueue } from '../src/control/operations/waitingAdmission.ts';
import { createControlOperations } from '../src/control/operations.ts';
import { ControlPublisher } from '../src/control/publisher.ts';
import { ExternalStatusPublisher } from '../src/external/residentPublisher.ts';
import { makeMachine } from './helpers.ts';

function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

function reads(maxWaiting = 64) {
  return withWaitingQueue(
    createBoundedAdmission({ policy: { global: { maxConcurrent: 4 } } }),
    {
      maxWaiting,
    },
  );
}

describe('reads wait for a slot instead of being refused', () => {
  test('a fifth concurrent read waits for a slot and answers', async () => {
    const admission = reads();
    const release = gate();
    const held = Array.from({ length: 4 }, (_, i) =>
      admission.run(undefined, async () => {
        await release.opened;
        return `held-${i}`;
      }),
    );
    let fifthDone = false;
    const fifth = admission
      .run(undefined, () => 'fifth', { timeoutMs: 5_000 })
      .then((value) => {
        fifthDone = true;
        return value;
      });
    await Bun.sleep(20);
    expect(fifthDone).toBe(false);
    release.open();
    expect(await fifth).toBe('fifth');
    expect(await Promise.all(held)).toEqual(['held-0', 'held-1', 'held-2', 'held-3']);
  });

  test('waiting reads are served in arrival order', async () => {
    const admission = reads();
    const release = gate();
    const held = Array.from({ length: 4 }, () =>
      admission.run(undefined, () => release.opened),
    );
    const order: number[] = [];
    const waiting = Array.from({ length: 6 }, (_, i) =>
      admission.run(
        undefined,
        () => {
          order.push(i);
        },
        { timeoutMs: 5_000 },
      ),
    );
    await Bun.sleep(10);
    release.open();
    await Promise.all([...held, ...waiting]);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('a read is refused for capacity when the queue is full or its budget runs out', async () => {
    const admission = reads(1);
    const release = gate();
    const held = Array.from({ length: 4 }, () =>
      admission.run(undefined, () => release.opened),
    );
    const queued = admission.run(undefined, () => 'queued', { timeoutMs: 5_000 });
    const overflow = await admission
      .run(undefined, () => 'overflow')
      .catch((error) => error);
    expect(overflow).toBeInstanceOf(BoundedAdmissionRefusalError);
    expect(overflow.reason).toBe('global-concurrency');

    const tight = withWaitingQueue(
      createBoundedAdmission({ policy: { global: { maxConcurrent: 1 } } }),
      { maxWaiting: 8 },
    );
    const busy = gate();
    const running = tight.run(undefined, () => busy.opened);
    const late = await tight
      .run(undefined, () => 'late', { timeoutMs: 30 })
      .catch((error) => error);
    expect(late).toBeInstanceOf(BoundedAdmissionRefusalError);
    busy.open();
    await running;
    release.open();
    await Promise.all(held);
    expect(await queued).toBe('queued');
  });

  test('a slot held past its caller budget wakes the next read only when the work ends', async () => {
    const admission = withWaitingQueue(
      createBoundedAdmission({ policy: { global: { maxConcurrent: 1 } } }),
      { maxWaiting: 8 },
    );
    const slow = gate();
    const impatient = await admission
      .run(undefined, () => slow.opened, { timeoutMs: 10 })
      .catch((error) => error);
    expect(impatient).toBeInstanceOf(Error);
    const next = admission.run(undefined, () => 'next', { timeoutMs: 5_000 });
    await Bun.sleep(20);
    slow.open();
    expect(await next).toBe('next');
  });

  test("the daemon's control reads use the waiting queue", async () => {
    const root = mkdtempSync(join(tmpdir(), 'read-queue-'));
    try {
      const m = makeMachine({ stateDir: join(root, 'state'), rcPrefix: 'host-a' });
      const { reads } = createControlOperations(
        m,
        new ControlPublisher(m),
        new ExternalStatusPublisher(m.rcPrefix),
      );
      const release = gate();
      const held = Array.from({ length: 4 }, () =>
        reads.run(undefined, () => release.opened),
      );
      const fifth = reads.run(undefined, () => 'fifth', { timeoutMs: 5_000 });
      await Bun.sleep(10);
      release.open();
      expect(await fifth).toBe('fifth');
      await Promise.all(held);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
