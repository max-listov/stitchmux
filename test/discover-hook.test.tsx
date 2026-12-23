import { expect, test } from 'bun:test';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { useDiscover } from '../src/tui/hooks/useDiscover.ts';
import type { ExternalSession } from '../src/types.ts';
import { standIn } from './helpers/present.ts';

const found = (count: number): ExternalSession[] =>
  Array.from({ length: count }, () => standIn<ExternalSession>({}));

function Probe({ enabled, scan }: { enabled: boolean; scan: Scan }) {
  const { list, scanning: busy, failed } = useDiscover(enabled, scan);
  return (
    <Text>{`${list.length} ${busy ? 'scanning' : 'settled'} ${failed ?? 'ok'}`}</Text>
  );
}
type Scan = (signal: AbortSignal) => Promise<ExternalSession[]>;

const until = async (holds: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error('never happened');
    await Bun.sleep(5);
  }
};

test('a pass answers later and the view says it is running until then', async () => {
  const pass = Promise.withResolvers<ExternalSession[]>();
  const scan = () => pass.promise;
  const screen = render(<Probe enabled scan={scan} />);
  await until(() => screen.lastFrame() === '0 scanning ok');
  pass.resolve(found(2));
  await until(() => screen.lastFrame() === '2 settled ok');
  screen.unmount();
});

test('a failed pass is reported, not shown as nothing found', async () => {
  const scan = () => Promise.reject(new Error('exit code 1'));
  const screen = render(<Probe enabled scan={scan} />);
  await until(() => screen.lastFrame() === '0 settled exit code 1');
  screen.unmount();
});

test('switching it off stops the pass that is running and drops what it found', async () => {
  const signals: AbortSignal[] = [];
  const pass = Promise.withResolvers<ExternalSession[]>();
  const scan = (signal: AbortSignal) => {
    signals.push(signal);
    return pass.promise;
  };
  const screen = render(<Probe enabled scan={scan} />);
  await until(() => signals.length === 1);
  screen.rerender(<Probe enabled={false} scan={scan} />);
  await until(() => signals[0]?.aborted === true);
  pass.resolve(found(3));
  await Bun.sleep(30);
  expect(screen.lastFrame()).toBe('0 settled ok');
  screen.unmount();
});
