import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AttachmentStoreSchema } from '../src/attachments/schema.ts';
import { LogFrameSchema } from '../src/chat/feedSchema.ts';
import {
  MessageOperationJournalSchema,
  MessageOperationRecordSchema,
} from '../src/chat/messageOperationSchema.ts';
import { MessageApplicationsSchema } from '../src/chat/originSchema.ts';
import { MachineLaunchRecipeSchema } from '../src/config/launchSchema.ts';
import { CreateRowSchema } from '../src/control/createReceipts.ts';
import { controlHostContract } from '../src/control/grants/hostContract.ts';
import {
  AppGrantPublicSchema,
  AppGrantRecordSchema,
  GrantPairingRequestRecordSchema,
} from '../src/control/grants/schema.ts';
import { controlContract } from '../src/control/schema/contract.ts';
import { controlEventsContract } from '../src/control/schema/eventsContract.ts';
import {
  ControlNativeStreamFrameSchema,
  encodeControlNativeStreamCursor,
} from '../src/control/schema/nativeStreamWire.ts';
import { createInjectedControlClient } from '../src/control/transport/boundary.ts';
import {
  ApplicationAuthorityRecordSchema,
  ApplicationDelegationGrantSchema,
} from '../src/delegation/applicationSchema.ts';
import { DelegationRequestSchema } from '../src/delegation/schema.ts';
import {
  ExternalStatusFrameSchema,
  ExternalStatusRenewalSchema,
} from '../src/external/residentFrames.ts';
import { MaterializedPolicySchema } from '../src/policy/schema.ts';
import {
  RuntimeCapabilitiesSchema,
  runtimeCapabilities,
} from '../src/runtime/capabilities.ts';
import { AcceptedTurnOptionsSchema } from '../src/runtime/selectionSchema.ts';
import { SleepRecordSchema } from '../src/session/sleep/schema.ts';
import { SteeringJournalSchema } from '../src/steering/schema.ts';
import { record, standIn } from './helpers/present.ts';

type AnyZod = { _zod?: { def?: Record<string, unknown> } };

function walkZodObjects(
  schema: unknown,
  path: string,
  seen: Set<unknown>,
  onObject: (def: Record<string, unknown>, path: string, schema: unknown) => void,
): void {
  if (!schema || typeof schema !== 'object') return;
  const def = standIn<AnyZod>(schema)._zod?.def;
  if (!def || typeof def !== 'object') return;
  if (def.type === 'object') {
    onObject(def, path, schema);
  }
  if (seen.has(schema)) return;
  seen.add(schema);
  if (def.shape && typeof def.shape === 'object') {
    for (const [k, v] of Object.entries(record(def.shape))) {
      walkZodObjects(v, `${path}.${k}`, seen, onObject);
    }
  }
  if (def.element) walkZodObjects(def.element, `${path}[]`, seen, onObject);
  if (def.innerType) walkZodObjects(def.innerType, path, seen, onObject);
  if (def.in) walkZodObjects(def.in, path, seen, onObject);
  if (def.out) walkZodObjects(def.out, path, seen, onObject);
  if (def.schema) walkZodObjects(def.schema, path, seen, onObject);
  if (Array.isArray(def.options)) {
    for (let i = 0; i < def.options.length; i++) {
      walkZodObjects(def.options[i], `${path}|${i}`, seen, onObject);
    }
  }
  if (def.valueType) walkZodObjects(def.valueType, `${path}{}`, seen, onObject);
  if (Array.isArray(def.items)) {
    for (let i = 0; i < def.items.length; i++) {
      walkZodObjects(def.items[i], `${path}[${i}]`, seen, onObject);
    }
  }
  if (def.left) walkZodObjects(def.left, `${path}&L`, seen, onObject);
  if (def.right) walkZodObjects(def.right, `${path}&R`, seen, onObject);
}

function isStrictObject(def: Record<string, unknown>): boolean {
  const catchall = z
    .looseObject({
      _zod: z
        .looseObject({ def: z.record(z.string(), z.unknown()).optional() })
        .optional(),
    })
    .optional()
    .parse(def.catchall);
  return catchall?._zod?.def?.type === 'never';
}

describe('Control contract forward-tolerance vs strict input/disk boundary', () => {
  test('isStrictObject helper accurately distinguishes strict vs stripping Zod objects', () => {
    const strictObj = z.object({ a: z.string() }).strict();
    const stripObj = z.object({ a: z.string() });
    const strictFlags: boolean[] = [];
    const stripFlags: boolean[] = [];
    walkZodObjects(strictObj, 'strict', new Set(), (def) => {
      strictFlags.push(isStrictObject(def));
    });
    walkZodObjects(stripObj, 'strip', new Set(), (def) => {
      stripFlags.push(isStrictObject(def));
    });
    expect(strictFlags).toEqual([true]);
    expect(stripFlags).toEqual([false]);
  });

  test('zero .strict() object schemas appear in any wire output, stream item, or standalone client frame', () => {
    const strictOutputs: string[] = [];
    let visitedObjects = 0;
    const contracts = {
      controlContract,
      controlHostContract,
      controlEventsContract,
    } as const;
    for (const [name, contract] of Object.entries(contracts)) {
      for (const [opName, ep] of Object.entries(contract.endpoints)) {
        if (ep.output) {
          walkZodObjects(ep.output, `${name}.${opName}.out`, new Set(), (def, path) => {
            visitedObjects += 1;
            if (isStrictObject(def)) strictOutputs.push(path);
          });
        }
        if (ep.stream?.item) {
          walkZodObjects(
            ep.stream.item,
            `${name}.${opName}.stream`,
            new Set(),
            (def, path) => {
              visitedObjects += 1;
              if (isStrictObject(def)) strictOutputs.push(path);
            },
          );
        }
      }
    }
    for (const [label, frameSchema] of [
      ['ControlNativeStreamFrameSchema', ControlNativeStreamFrameSchema],
      ['ExternalStatusFrameSchema', ExternalStatusFrameSchema],
      ['ExternalStatusRenewalSchema', ExternalStatusRenewalSchema],
      ['LogFrameSchema', LogFrameSchema],
    ] as const) {
      walkZodObjects(frameSchema, label, new Set(), (def, path) => {
        visitedObjects += 1;
        if (isStrictObject(def)) strictOutputs.push(path);
      });
    }
    expect(visitedObjects).toBeGreaterThan(200);
    expect(strictOutputs).toEqual([]);
  });

  test('every request input object schema across all three control contracts remains .strict()', () => {
    const nonStrictInputs: string[] = [];
    let visitedInputs = 0;
    const contracts = {
      controlContract,
      controlHostContract,
      controlEventsContract,
    } as const;
    for (const [name, contract] of Object.entries(contracts)) {
      for (const [opName, ep] of Object.entries(contract.endpoints)) {
        if (ep.input) {
          walkZodObjects(ep.input, `${name}.${opName}.in`, new Set(), (def, path) => {
            visitedInputs += 1;
            if (!isStrictObject(def)) nonStrictInputs.push(path);
          });
        }
      }
    }
    expect(visitedInputs).toBeGreaterThan(100);
    expect(nonStrictInputs).toEqual([]);
  });

  test('security and trust disk-storage schemas remain .strict() through every nested object', () => {
    const diskSchemas = [
      ['AppGrantRecordSchema', AppGrantRecordSchema],
      ['GrantPairingRequestRecordSchema', GrantPairingRequestRecordSchema],
      ['MessageOperationRecordSchema', MessageOperationRecordSchema],
      ['MessageOperationJournalSchema', MessageOperationJournalSchema],
      ['AcceptedTurnOptionsSchema', AcceptedTurnOptionsSchema],
      ['ApplicationAuthorityRecordSchema', ApplicationAuthorityRecordSchema],
      ['ApplicationDelegationGrantSchema', ApplicationDelegationGrantSchema],
      ['DelegationRequestSchema', DelegationRequestSchema],
      ['MessageApplicationsSchema', MessageApplicationsSchema],
      ['MaterializedPolicySchema', MaterializedPolicySchema],
      ['CreateRowSchema', CreateRowSchema],
      ['MachineLaunchRecipeSchema', MachineLaunchRecipeSchema],
      ['AttachmentStoreSchema', AttachmentStoreSchema],
      ['SteeringJournalSchema', SteeringJournalSchema],
      ['SleepRecordSchema', SleepRecordSchema],
    ] as const;
    const nonStrictDisk: string[] = [];
    let visitedDisk = 0;
    for (const [label, schema] of diskSchemas) {
      let count = 0;
      walkZodObjects(schema, label, new Set(), (def, path) => {
        count += 1;
        visitedDisk += 1;
        if (!isStrictObject(def)) nonStrictDisk.push(path);
      });
      expect(count).toBeGreaterThan(0);
    }
    expect(visitedDisk).toBeGreaterThan(100);
    expect(nonStrictDisk).toEqual([]);
  });
});

describe('N-1 client reads daemon N responses with additive fields', () => {
  test('grant.inspect and grant.list tolerate additive top-level and nested fields while stripping unknown keys', async () => {
    const grantId = crypto.randomUUID();
    const now = new Date().toISOString();
    const daemonNGrant = {
      grantId,
      appId: 'app-consumer',
      appNamespace: 'app-consumer',
      label: 'Desktop app',
      scope: 'owned-only',
      operations: ['grant.inspect', 'message.send'],
      profiles: [],
      allowedWorkspaces: ['/tmp/work'],
      sandbox: 'workspace-strict',
      resourceLimits: {
        memoryMaxMb: 2048,
        futureIoWeight: 500,
      },
      messageOrigin: {
        revision: `grant-${grantId}`,
        channels: ['desktop'],
        actors: ['human'],
        ownerNotifications: false,
        futureOriginPolicy: 'strict',
      },
      sessionEnvironment: ['SESSION_LLM_KEY'],
      createdAt: now,
      expiresAt: null,
      revokedAt: null,
      futureCapabilityFlag: true,
      futureMetadata: { tier: 'v2' },
    };

    const client = createInjectedControlClient(
      async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/control-host/grants/inspect') {
          return Response.json(daemonNGrant);
        }
        if (url.pathname === '/control-host/grants/list') {
          return Response.json({
            grants: [daemonNGrant],
            futureTotalCount: 1,
          });
        }
        throw new Error(`Unexpected path: ${url.pathname}`);
      },
      { grantToken: 'smg_test_token' },
    );

    const inspected = await client['grant.inspect']({});
    expect(inspected.grantId).toBe(grantId);
    expect(inspected.sessionEnvironment).toEqual(['SESSION_LLM_KEY']);
    expect(inspected.resourceLimits).toEqual({ memoryMaxMb: 2048 });
    expect(inspected.messageOrigin).toEqual({
      revision: `grant-${grantId}`,
      channels: ['desktop'],
      actors: ['human'],
      ownerNotifications: false,
    });
    expect('futureCapabilityFlag' in inspected).toBe(false);
    expect('futureMetadata' in inspected).toBe(false);
    expect('futureIoWeight' in (inspected.resourceLimits ?? {})).toBe(false);
    expect('futureOriginPolicy' in (inspected.messageOrigin ?? {})).toBe(false);

    const listed = await client['grant.list']({});
    expect(listed.grants).toHaveLength(1);
    expect(listed.grants[0]?.grantId).toBe(grantId);
    expect('futureTotalCount' in listed).toBe(false);
    expect('futureCapabilityFlag' in (listed.grants[0] ?? {})).toBe(false);
  });

  test('negative control: invalid known fields and security refinements are still rejected even with extra keys', () => {
    const grantId = crypto.randomUUID();
    const now = new Date().toISOString();
    const base = {
      grantId,
      appId: 'app-consumer',
      appNamespace: 'app-consumer',
      label: null,
      scope: 'owned-only',
      operations: ['message.send'],
      profiles: [],
      allowedWorkspaces: [],
      messageOrigin: {
        revision: `grant-${grantId}`,
        channels: ['desktop'],
        actors: ['human'],
        ownerNotifications: false,
      },
      sessionEnvironment: ['SESSION_LLM_KEY'],
      createdAt: now,
      expiresAt: null,
      revokedAt: null,
      futureField: 'ignored',
    };
    expect(AppGrantPublicSchema.safeParse(base).success).toBe(true);
    // Mismatched revision must still fail superRefine.
    expect(
      AppGrantPublicSchema.safeParse({
        ...base,
        messageOrigin: {
          ...base.messageOrigin,
          revision: `grant-${crypto.randomUUID()}`,
        },
      }).success,
    ).toBe(false);
    // ownerNotifications: true must still fail literal(false).
    expect(
      AppGrantPublicSchema.safeParse({
        ...base,
        messageOrigin: {
          ...base.messageOrigin,
          ownerNotifications: true,
        },
      }).success,
    ).toBe(false);
    // Reserved env key must still fail GrantSessionEnvironmentSchema.
    expect(
      AppGrantPublicSchema.safeParse({
        ...base,
        sessionEnvironment: ['HOME'],
      }).success,
    ).toBe(false);
    // Disk record schema must still reject unknown keys.
    expect(
      AppGrantRecordSchema.safeParse({
        ...base,
        tokenHash: 'a'.repeat(64),
      }).success,
    ).toBe(false);
  });

  test('session.get, message.send, and standalone stream frames tolerate and strip additive fields', async () => {
    const threadId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    const now = new Date().toISOString();
    const target = {
      kind: 'managed' as const,
      source: 'stitchmux' as const,
      machine: 'host-a',
      agent: 'codex' as const,
      session: 'agent-a',
      threadId,
    };

    const client = createInjectedControlClient(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/control/session') {
        return Response.json({
          identity: { ...target, futureIdentityTag: 'v2' },
          registrationGeneration: generation,
          runtime: 'app-server',
          pinned: false,
          state: 'idle',
          availability: 'live',
          reason: null,
          observedAt: now,
          expiresAt: now,
          turn: {
            id: 'turn-1',
            status: 'failed',
            startedAt: now,
            error: {
              code: 'rate_limit',
              message: 'Weekly limit reached',
              futureErrorDetail: 'stripped',
            },
            futureTurnFlag: true,
          },
          model: 'gpt-5',
          selection: null,
          nativeSelection: null,
          deliveryHold: {
            messageId,
            kind: 'input-busy',
            reason: 'composer occupied',
            since: now,
            futureHoldPriority: 1,
          },
          capabilities: {
            message: true,
            start: true,
            interrupt: true,
            wait: true,
            futureCapability: true,
          },
          futureRowField: 'ok',
        });
      }
      if (url.pathname === '/control/message') {
        return Response.json({
          messageId,
          origin: {
            ingress: 'local-control',
            actor: 'human',
            assurance: 'runtime-identity',
            application: null,
            futureOriginMeta: 1,
          },
          notification: 'conversation',
          registrationGeneration: generation,
          accepted: true,
          duplicate: false,
          turnOptions: null,
          deliveryHold: {
            messageId,
            kind: 'working',
            reason: 'recipient mid-turn',
            since: now,
            futureExtra: true,
          },
          futureReceiptField: 'stripped',
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const row = await client['session.get']({ target });
    expect(row.identity).toEqual(target);
    expect(row.turn).toEqual({
      id: 'turn-1',
      status: 'failed',
      startedAt: now,
      error: { code: 'rate_limit', message: 'Weekly limit reached' },
    });
    expect('futureTurnFlag' in (row.turn ?? {})).toBe(false);
    expect('futureErrorDetail' in (row.turn?.error ?? {})).toBe(false);
    expect(row.deliveryHold).toEqual({
      messageId,
      kind: 'input-busy',
      reason: 'composer occupied',
      since: now,
    });
    expect('futureRowField' in row).toBe(false);
    expect('futureIdentityTag' in row.identity).toBe(false);
    expect('futureHoldPriority' in (row.deliveryHold ?? {})).toBe(false);
    expect('futureCapability' in row.capabilities).toBe(false);

    const receipt = await client['message.send']({
      target,
      communicationAuthorization: null,
      messageId,
      body: 'hello',
    });
    expect(receipt.accepted).toBe(true);
    expect(receipt.deliveryHold?.kind).toBe('working');
    expect('futureReceiptField' in receipt).toBe(false);
    expect('futureOriginMeta' in receipt.origin).toBe(false);
    expect('futureExtra' in (receipt.deliveryHold ?? {})).toBe(false);

    // Standalone client stream frames tolerate additive keys and strip them while preserving bounds.
    const cursor = encodeControlNativeStreamCursor(target, { generation, sequence: 1 });
    const nativeFrame = ControlNativeStreamFrameSchema.parse({
      channel: 'data',
      data: '{"ok":true}',
      cursor,
      futureFrameMeta: 'ignored',
    });
    expect('futureFrameMeta' in nativeFrame).toBe(false);
    expect(
      ControlNativeStreamFrameSchema.safeParse({
        channel: 'data',
        data: 'x'.repeat(40_000),
        cursor,
      }).success,
    ).toBe(false);

    const renewal = ExternalStatusRenewalSchema.parse({
      frame: 'renewal',
      generation,
      after: 1,
      sequence: 2,
      observedAt: now,
      expiresAt: now,
      futureRenewalHint: 42,
    });
    expect('futureRenewalHint' in renewal).toBe(false);

    const frame = ExternalStatusFrameSchema.parse({
      frame: 'snapshot',
      futureEnvelope: true,
      snapshot: {
        protocol: 1,
        version: '0.107.0',
        machine: 'host-a',
        generation,
        sequence: 1,
        source: 'codex-app-server',
        status: 'live',
        reason: null,
        observedAt: now,
        expiresAt: now,
        truncated: false,
        omitted: 0,
        sessions: [],
        futureSnapshotField: 'ok',
      },
    });
    expect(frame.frame).toBe('snapshot');
    expect('futureEnvelope' in frame).toBe(false);
    if (frame.frame === 'snapshot') {
      expect('futureSnapshotField' in frame.snapshot).toBe(false);
    }
  });

  test('newer client reads N-1 daemon session.list and runtime.list missing optional imageMaxBytes', async () => {
    const threadId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const now = new Date().toISOString();
    const target = {
      kind: 'managed' as const,
      source: 'stitchmux' as const,
      machine: 'host-a',
      agent: 'antigravity' as const,
      session: 'agent-a',
      threadId,
    };
    const { imageMaxBytes: _omitted, ...legacyCapabilities } = runtimeCapabilities({
      agent: 'antigravity',
      runtime: 'native',
    });

    const client = createInjectedControlClient(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/control/sessions') {
        return Response.json({
          protocol: 1,
          version: '0.109.0',
          machine: 'host-a',
          generation,
          sequence: 1,
          status: 'live',
          reason: null,
          observedAt: now,
          expiresAt: now,
          omitted: 0,
          sessions: [
            {
              identity: target,
              registrationGeneration: generation,
              runtime: 'native',
              pinned: false,
              state: 'idle',
              availability: 'live',
              reason: null,
              observedAt: now,
              expiresAt: now,
              turn: null,
              model: null,
              selection: null,
              nativeSelection: null,
              capabilities: {
                message: true,
                start: true,
                interrupt: true,
                wait: true,
              },
              driverCapabilities: legacyCapabilities,
            },
          ],
        });
      }
      if (url.pathname === '/control/runtimes') {
        return Response.json({
          runtimes: [
            {
              runtime: 'antigravity',
              mode: 'native',
              availability: 'configured',
              reason: null,
              capabilities: legacyCapabilities,
            },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const listed = await client['session.list']();
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.driverCapabilities?.imageMaxBytes).toBeUndefined();

    const catalog = await client['runtime.list']({});
    expect(catalog.runtimes).toHaveLength(1);
    expect(catalog.runtimes[0]?.capabilities.imageMaxBytes).toBeUndefined();

    // Negative controls: invalid imageMaxBytes values must still be rejected.
    expect(
      RuntimeCapabilitiesSchema.safeParse({ ...legacyCapabilities, imageMaxBytes: 0 })
        .success,
    ).toBe(false);
    expect(
      RuntimeCapabilitiesSchema.safeParse({ ...legacyCapabilities, imageMaxBytes: -1 })
        .success,
    ).toBe(false);
    expect(
      RuntimeCapabilitiesSchema.safeParse({ ...legacyCapabilities, imageMaxBytes: 1.5 })
        .success,
    ).toBe(false);
    expect(
      RuntimeCapabilitiesSchema.safeParse({ ...legacyCapabilities, imageMaxBytes: '5mb' })
        .success,
    ).toBe(false);
  });
});
