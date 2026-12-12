import { describe, expect, test } from 'bun:test';
import { WaitingSlots } from '../src/util/waitingSlots.ts';

const never = () => new AbortController().signal;

describe('WaitingSlots', () => {
  test('callers past the slots wait in arrival order and each release hands one slot over', async () => {
    const slots = new WaitingSlots(1, 8);
    const first = await slots.acquire(never());
    const order: number[] = [];
    const waiters = [0, 1, 2].map((i) =>
      slots.acquire(never()).then((release) => {
        order.push(i);
        return release;
      }),
    );
    await Bun.sleep(5);
    expect(order).toEqual([]);
    first?.();
    for (const waiter of waiters) (await waiter)?.();
    expect(order).toEqual([0, 1, 2]);
  });

  test('a full queue refuses, and an aborted caller leaves it', async () => {
    const slots = new WaitingSlots(1, 1);
    const held = await slots.acquire(never());
    const controller = new AbortController();
    const leaving = slots.acquire(controller.signal);
    expect(await slots.acquire(never())).toBeNull();
    controller.abort(new Error('caller gone'));
    expect(leaving).rejects.toThrow('caller gone');
    const next = slots.acquire(never());
    held?.();
    const release = await next;
    expect(release).toBeFunction();
    release?.();
    release?.();
    expect(await slots.acquire(never())).toBeFunction();
  });

  test('a handed-over slot stays taken: a newcomer waits for it to be released again', async () => {
    const slots = new WaitingSlots(1, 8);
    const held = await slots.acquire(never());
    const waiter = slots.acquire(never());
    held?.();
    const release = await waiter;
    let newcomerIn = false;
    const newcomer = slots.acquire(never()).then((r) => {
      newcomerIn = true;
      return r;
    });
    await Bun.sleep(5);
    expect(newcomerIn).toBe(false);
    release?.();
    (await newcomer)?.();
    expect(newcomerIn).toBe(true);
  });
});
