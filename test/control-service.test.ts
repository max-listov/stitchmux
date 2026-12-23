import { expect, test } from 'bun:test';
import { type EndpointDef, OperationEffectSchema } from 'stitchkit/contract';
import { z } from 'zod';
import * as packageRoot from '../src/client.ts';
import { controlContract } from '../src/control/schema/contract.ts';
import { createInjectedControlClient } from '../src/control/transport/boundary.ts';

const endpoints = Object.entries(controlContract.endpoints);

test('every control operation says whether it reads or writes', () => {
  // The compiler already refuses an operation without `effect`; this guards the value too,
  // because a cast or a spread contract can put a word there no transport classifies.
  const undeclared = endpoints
    .filter(([, endpoint]) => !OperationEffectSchema.safeParse(endpoint.effect).success)
    .map(([id]) => id);
  expect(undeclared).toEqual([]);
});

test('every operation is a POST with a static JSON route and a unary JSON answer', () => {
  // What a service descriptor can carry. A route with parameters, a stream or a raw body would be
  // refused by the projection, and with it the whole service.
  const unfit = endpoints
    .filter(([, endpoint]) => {
      const shape: EndpointDef = endpoint;
      return (
        endpoint.method !== 'POST' ||
        /[:*]/.test(endpoint.path) ||
        shape.params !== undefined ||
        'stream' in shape ||
        shape.multipart !== undefined ||
        shape.rawBody === true ||
        shape.rawResponse === true ||
        shape.responseMeta !== undefined
      );
    })
    .map(([id]) => id);
  expect(unfit).toEqual([]);
});

test('reading is decided per operation, and idempotent is not read', () => {
  // The fleet reads and the per-session reads a remote caller is granted by reading the service.
  for (const id of [
    'fleet.list',
    'chat.log',
    'identity.whois',
    'identity.list',
    'message.read',
    'letter.list',
    'session.list',
    'session.wait',
    'external.discover',
    'daemon.performance',
  ] as const)
    expect([id, controlContract.endpoints[id].effect]).toEqual([id, 'read']);
  // Each of these changes a session, the chat ledger or the daemon, idempotent or not.
  for (const id of [
    'letter.send',
    'message.send',
    'external.adopt',
    'session.chat',
    'session.create',
    'session.archive',
    'session.start',
    'session.stop',
    'session.restart',
    'session.remove',
    'session.keys',
    'terminal.respond',
    'attachment.begin',
    'daemon.performance.configure',
  ] as const)
    expect([id, controlContract.endpoints[id].effect]).toEqual([id, 'write']);
});

test('createInjectedControlClient performs no retry on failing idempotent operations', async () => {
  let calls = 0;
  const client = createInjectedControlClient(async () => {
    calls += 1;
    throw new Error('simulated transport uncertainty');
  }, 5_000);

  await expect(client['directory.list']({})).rejects.toThrow(
    'simulated transport uncertainty',
  );
  expect(calls).toBe(1);
});

test('the input and output schema of every operation is exported by name from the package root', () => {
  // A consumer validating a call it makes, or an answer it stores, imports the schema by name. Reaching
  // it through `controlContract.endpoints[id]` works, but a schema missing from the root is one the
  // package never promised. An operation with no input, or one with no fields, has nothing to validate.
  const exported = new Set<unknown>(Object.values(packageRoot));
  const empty = (schema: unknown) =>
    schema === undefined ||
    (schema instanceof z.ZodObject && Object.keys(schema.shape).length === 0);
  const unexported = endpoints.flatMap(([id, endpoint]) =>
    Object.entries({
      input: 'input' in endpoint ? endpoint.input : undefined,
      output: endpoint.output,
    })
      .filter(([, schema]) => !exported.has(schema) && !empty(schema))
      .map(([side]) => `${id}.${side}`),
  );
  expect(unexported).toEqual([]);
});
