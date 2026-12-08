import { expect, test } from 'bun:test';
import { join } from 'node:path';
import vm from 'node:vm';

const root = join(import.meta.dir, '..');

/**
 * The package root as a browser gets it: built for the browser with its dependencies, evaluated in a
 * context that has a browser's globals and nothing of Node — no `process`, no `require`, no
 * `SharedArrayBuffer` (a page without cross-origin isolation). A browser consumer of the schemas
 * failed to start on 0.96.1, whose root loaded the socket transport and the machine's paths.
 */
async function loadInBrowser(entry: string): Promise<Record<string, unknown>> {
  const out = await Bun.build({
    entrypoints: [join(root, entry)],
    target: 'browser',
    format: 'esm',
  });
  if (!out.success) throw new Error(out.logs.map(String).join('\n'));
  const code = await (out.outputs[0] as Bun.BuildArtifact).text();
  const block = /export\s*\{([^}]*)\};?\s*$/.exec(code);
  if (block?.index === undefined) throw new Error('the browser build has no export list');
  const names = (block[1] as string)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => {
      const [local, exported] = name.split(/\s+as\s+/);
      return `${JSON.stringify(exported ?? local)}: ${local}`;
    });
  const context = vm.createContext({
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    Headers,
    Request,
    Response,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    crypto: globalThis.crypto,
  });
  vm.runInContext(
    `${code.slice(0, block.index)}globalThis.__exports = {${names.join(', ')}};`,
    context,
  );
  return (context as { __exports: Record<string, unknown> }).__exports;
}

test('the package root loads in a browser: no process, SharedArrayBuffer or Node module at load', async () => {
  const client = await loadInBrowser('src/client.ts');
  const usage = client.UsageReadSchema as { safeParse: (value: unknown) => { success: boolean } };
  expect(usage.safeParse({ address: 'host-a:agent-a' }).success).toBe(true);
  const summaryInput = client.MachineUsageSummaryInputSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  expect(summaryInput.safeParse({ resolution: 'hour', timezone: 'UTC' }).success).toBe(true);
  const totalsSchema = client.MachineUsageTokenTotalsSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  expect(
    totalsSchema.safeParse({
      uncachedInputTokens: 10,
      cachedInputTokens: 20,
      cacheCreationTokens: 5,
      cacheCreation1hTokens: 6,
      outputTokens: 10,
      reasoningTokens: 0,
    }).success,
  ).toBe(false);
  const attributedActor = client.AttributedActorSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  expect(attributedActor.safeParse('human').success).toBe(true);
  expect(attributedActor.safeParse('bot').success).toBe(false);
  const originToken = client.OriginTokenSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  expect(originToken.safeParse('desktop-app').success).toBe(true);
  expect(originToken.safeParse('bad channel').success).toBe(false);
  const grantOriginInput = client.GrantMessageOriginInputSchema as {
    safeParse: (value: unknown) => { success: boolean; data?: { actors: string[] } };
  };
  const parsedGrantOriginInput = grantOriginInput.safeParse({ channels: ['desktop'] });
  expect(parsedGrantOriginInput.success).toBe(true);
  expect(parsedGrantOriginInput.data?.actors).toEqual(['human']);
  expect(
    grantOriginInput.safeParse({ channels: ['desktop'], ownerNotifications: true }).success,
  ).toBe(false);
  const grantOrigin = client.GrantMessageOriginSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  const validGrantId = crypto.randomUUID();
  expect(
    grantOrigin.safeParse({
      revision: `grant-${validGrantId}`,
      channels: ['desktop'],
      actors: ['human'],
      ownerNotifications: false,
    }).success,
  ).toBe(true);
  expect(
    grantOrigin.safeParse({
      revision: `grant-${validGrantId}`,
      channels: ['desktop'],
      actors: ['human'],
      ownerNotifications: true,
    }).success,
  ).toBe(false);
  const grantPublic = client.AppGrantPublicSchema as {
    safeParse: (value: unknown) => { success: boolean };
  };
  const basePublicGrant = {
    grantId: validGrantId,
    appId: 'sample-app',
    appNamespace: 'sample-ns',
    label: null,
    scope: 'owned-only',
    operations: ['message.send'],
    profiles: [],
    allowedWorkspaces: [],
    messageOrigin: {
      revision: `grant-${validGrantId}`,
      channels: ['desktop'],
      actors: ['human'],
      ownerNotifications: false,
    },
    createdAt: new Date().toISOString(),
    expiresAt: null,
    revokedAt: null,
  };
  expect(grantPublic.safeParse(basePublicGrant).success).toBe(true);
  expect(
    grantPublic.safeParse({
      ...basePublicGrant,
      messageOrigin: { ...basePublicGrant.messageOrigin, revision: `grant-${crypto.randomUUID()}` },
    }).success,
  ).toBe(false);
  expect(grantPublic.safeParse({ ...basePublicGrant, operations: ['session.list'] }).success).toBe(
    false,
  );
  expect(
    grantPublic.safeParse({ ...basePublicGrant, sessionEnvironment: ['SESSION_LLM_KEY'] }).success,
  ).toBe(true);
  const forwardGrant = (
    client.AppGrantPublicSchema as {
      safeParse: (value: unknown) => { success: boolean; data?: Record<string, unknown> };
    }
  ).safeParse({
    ...basePublicGrant,
    futureDaemonField: 'tolerated',
  });
  expect(forwardGrant.success).toBe(true);
  expect(forwardGrant.data && 'futureDaemonField' in forwardGrant.data).toBe(false);
  expect(grantPublic.safeParse({ ...basePublicGrant, sessionEnvironment: ['PATH'] }).success).toBe(
    false,
  );
  const holdKindSchema = client.ChatHoldKindSchema as {
    safeParse: (v: unknown) => { success: boolean };
  };
  expect(holdKindSchema.safeParse('input-busy').success).toBe(true);
  expect(holdKindSchema.safeParse('bogus-kind').success).toBe(false);
  const deliveryHoldSchema = client.DeliveryHoldSchema as {
    safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> };
  };
  const parsedHold = deliveryHoldSchema.safeParse({
    messageId: validGrantId,
    kind: 'input-busy',
    reason: 'composer occupied',
    since: new Date().toISOString(),
    futureField: 123,
  });
  expect(parsedHold.success).toBe(true);
  expect(parsedHold.data && 'futureField' in parsedHold.data).toBe(false);
  expect(
    deliveryHoldSchema.safeParse({
      messageId: '',
      kind: 'input-busy',
      reason: 'empty id',
      since: new Date().toISOString(),
    }).success,
  ).toBe(false);
  const turnErrorCodeSchema = client.NativeTurnErrorCodeSchema as {
    safeParse: (v: unknown) => { success: boolean };
  };
  expect(turnErrorCodeSchema.safeParse('rate_limit').success).toBe(true);
  expect(turnErrorCodeSchema.safeParse('bogus').success).toBe(false);
  const turnErrorSchema = client.NativeTurnErrorSchema as {
    safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> };
  };
  const parsedTurnErr = turnErrorSchema.safeParse({
    code: 'rate_limit',
    message: 'Weekly limit reached',
    futureRetryAt: '2026-12-14T10:00:00.000Z',
  });
  expect(parsedTurnErr.success).toBe(true);
  expect(parsedTurnErr.data && 'futureRetryAt' in parsedTurnErr.data).toBe(false);
  expect(turnErrorSchema.safeParse({ code: 'rate_limit', message: '' }).success).toBe(false);
  expect(turnErrorSchema.safeParse({ code: 'rate_limit', message: 'я'.repeat(600) }).success).toBe(
    false,
  );
  const envName = client.SessionEnvNameSchema as {
    safeParse: (v: unknown) => { success: boolean };
  };
  expect(envName.safeParse('SESSION_API_KEY').success).toBe(true);
  expect(envName.safeParse('lowercase_key').success).toBe(false);
  expect(envName.safeParse('STITCHMUX_STATE_DIR').success).toBe(false);
  expect(envName.safeParse('OPENCODE_CONFIG_CONTENT').success).toBe(false);
  const envSchema = client.SessionEnvironmentSchema as {
    safeParse: (v: unknown) => { success: boolean };
  };
  expect(envSchema.safeParse([{ name: 'SESSION_API_KEY', value: 'sec-1' }]).success).toBe(true);
  expect(
    envSchema.safeParse([
      { name: 'SESSION_API_KEY', value: 'a' },
      { name: 'SESSION_API_KEY', value: 'b' },
    ]).success,
  ).toBe(false);
  expect(envSchema.safeParse([{ name: 'SESSION_API_KEY', value: 'bad\0nul' }]).success).toBe(false);
  expect(typeof client.isReservedSessionEnvName).toBe('function');
  expect((client.isReservedSessionEnvName as (k: string) => boolean)('HOME')).toBe(true);
  expect((client.isReservedSessionEnvName as (k: string) => boolean)('SESSION_API_KEY')).toBe(
    false,
  );
  expect(typeof client.classifyPromptTier).toBe('function');
  expect(typeof client.totalTokensOf).toBe('function');
  expect(typeof client.createInjectedControlClient).toBe('function');
  expect(client.refusals).toBeDefined();
  // The client over the local socket is its own entry point.
  expect(client.createControlClient).toBeUndefined();
});
