import { expect, test } from 'bun:test';
import type { ProbeEndpoint } from '../src/session/handoverReadiness.ts';
import { networkAfterBoot } from '../src/session/networkAfterBoot.ts';

function machine(startedSeconds: number, networkAfterMs: number) {
  let clock = 0;
  const asked: ProbeEndpoint[] = [];
  let told = 0;
  return {
    asked,
    told: () => told,
    waited: () => clock,
    given: {
      uptimeSeconds: () => startedSeconds,
      now: () => clock,
      probe: async (endpoint: ProbeEndpoint) => {
        asked.push(endpoint);
        return clock >= networkAfterMs;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
      onWait: () => {
        told += 1;
      },
    },
  };
}

test('Claude is started once the network of a machine that has just started is there', async () => {
  const late = machine(40, 66_000);
  expect(await networkAfterBoot({}, late.given)).toBe('reached');
  expect(late.waited()).toBe(66_000);
  expect(late.told()).toBe(1);
  expect(late.asked[0]).toEqual({ host: 'api.anthropic.com', port: 443 });

  const there = machine(40, 0);
  expect(await networkAfterBoot({}, there.given)).toBe('reached');
  expect([there.waited(), there.told()]).toEqual([0, 0]);
});

test('a machine without a network starts Claude all the same, after three minutes', async () => {
  const never = machine(40, Number.POSITIVE_INFINITY);
  expect(await networkAfterBoot({}, never.given)).toBe('offline');
  expect(never.waited()).toBe(180_000);
});

test('nothing is waited for on a machine that has run for a while, or without claude.ai', async () => {
  const old = machine(601, Number.POSITIVE_INFINITY);
  expect(await networkAfterBoot({}, old.given)).toBe('not needed');
  const own = machine(40, Number.POSITIVE_INFINITY);
  expect(
    await networkAfterBoot({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }, own.given),
  ).toBe('not needed');
  expect([...old.asked, ...own.asked]).toEqual([]);
});

test('a proxy is what must be reachable where one is configured', async () => {
  const behind = machine(40, 0);
  await networkAfterBoot({ HTTPS_PROXY: 'http://proxy.example:3128' }, behind.given);
  expect(behind.asked).toEqual([{ host: 'proxy.example', port: 3128 }]);
});
