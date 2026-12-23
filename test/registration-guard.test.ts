import { expect, test } from 'bun:test';
import { registrationVerdict } from '../src/runtime/registrationGuard.ts';
import { makeSession } from './helpers.ts';

test('a writer stops without a failure when its session is archived or removed', () => {
  const held = {
    ...makeSession({ name: 'agent-a', agent: 'claude' }),
    registrationGeneration: crypto.randomUUID(),
    nativeSession: {
      runtime: 'claude' as const,
      id: crypto.randomUUID(),
      version: 'sdk',
    },
  };
  expect(registrationVerdict(held, held)).toBe('current');
  // Archiving a session a moment after creating it: the writer reads the archive first.
  expect(registrationVerdict({ ...held, archived: true }, held)).toBe('ended');
  expect(registrationVerdict(undefined, held)).toBe('ended');
  // Another registration under the same name is still a failure: two writers on one name.
  expect(registrationVerdict({ ...held, uuid: crypto.randomUUID() }, held)).toBe(
    'changed',
  );
  expect(
    registrationVerdict({ ...held, registrationGeneration: crypto.randomUUID() }, held),
  ).toBe('changed');
  expect(registrationVerdict({ ...held, agent: 'codex' }, held)).toBe('changed');
  expect(
    registrationVerdict(
      {
        ...held,
        nativeSession: { runtime: 'claude', id: crypto.randomUUID(), version: 'sdk' },
      },
      held,
    ),
  ).toBe('changed');
});
