import { expect, test } from 'bun:test';
import { clientInBrowser } from './helpers/clientInBrowser.ts';

test('the package root loads in a browser: no process, SharedArrayBuffer or Node module at load', async () => {
  const client = await clientInBrowser();
  const usage = client.UsageReadSchema;
  expect(usage.safeParse({ address: 'host-a:agent-a' }).success).toBe(true);
  const summaryInput = client.MachineUsageSummaryInputSchema;
  expect(summaryInput.safeParse({ resolution: 'hour', timezone: 'UTC' }).success).toBe(
    true,
  );
  const totalsSchema = client.MachineUsageTokenTotalsSchema;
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
  const attributedActor = client.AttributedActorSchema;
  expect(attributedActor.safeParse('human').success).toBe(true);
  expect(attributedActor.safeParse('bot').success).toBe(false);
  const originToken = client.OriginTokenSchema;
  expect(originToken.safeParse('desktop-app').success).toBe(true);
  expect(originToken.safeParse('bad channel').success).toBe(false);
  const grantOriginInput = client.GrantMessageOriginInputSchema;
  const parsedGrantOriginInput = grantOriginInput.safeParse({ channels: ['desktop'] });
  expect(parsedGrantOriginInput.success).toBe(true);
  expect(parsedGrantOriginInput.data?.actors).toEqual(['human']);
  expect(
    grantOriginInput.safeParse({ channels: ['desktop'], ownerNotifications: true })
      .success,
  ).toBe(false);
  const grantOrigin = client.GrantMessageOriginSchema;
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
  const grantPublic = client.AppGrantPublicSchema;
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
      messageOrigin: {
        ...basePublicGrant.messageOrigin,
        revision: `grant-${crypto.randomUUID()}`,
      },
    }).success,
  ).toBe(false);
  expect(
    grantPublic.safeParse({ ...basePublicGrant, operations: ['session.list'] }).success,
  ).toBe(false);
  expect(
    grantPublic.safeParse({ ...basePublicGrant, sessionEnvironment: ['SESSION_LLM_KEY'] })
      .success,
  ).toBe(true);
  const forwardGrant = client.AppGrantPublicSchema.safeParse({
    ...basePublicGrant,
    futureDaemonField: 'tolerated',
  });
  expect(forwardGrant.success).toBe(true);
  expect(forwardGrant.data && 'futureDaemonField' in forwardGrant.data).toBe(false);
  expect(
    grantPublic.safeParse({ ...basePublicGrant, sessionEnvironment: ['PATH'] }).success,
  ).toBe(false);
  const holdKindSchema = client.ChatHoldKindSchema;
  expect(holdKindSchema.safeParse('input-busy').success).toBe(true);
  expect(holdKindSchema.safeParse('bogus-kind').success).toBe(false);
  const deliveryHoldSchema = client.DeliveryHoldSchema;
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
  const turnErrorCodeSchema = client.NativeTurnErrorCodeSchema;
  expect(turnErrorCodeSchema.safeParse('rate_limit').success).toBe(true);
  expect(turnErrorCodeSchema.safeParse('bogus').success).toBe(false);
  const turnErrorSchema = client.NativeTurnErrorSchema;
  const parsedTurnErr = turnErrorSchema.safeParse({
    code: 'rate_limit',
    message: 'Weekly limit reached',
    futureRetryAt: '2026-12-14T10:00:00.000Z',
  });
  expect(parsedTurnErr.success).toBe(true);
  expect(parsedTurnErr.data && 'futureRetryAt' in parsedTurnErr.data).toBe(false);
  expect(turnErrorSchema.safeParse({ code: 'rate_limit', message: '' }).success).toBe(
    false,
  );
  expect(
    turnErrorSchema.safeParse({ code: 'rate_limit', message: 'é'.repeat(600) }).success,
  ).toBe(false);
  const envName = client.SessionEnvNameSchema;
  expect(envName.safeParse('SESSION_API_KEY').success).toBe(true);
  expect(envName.safeParse('lowercase_key').success).toBe(false);
  expect(envName.safeParse('STITCHMUX_STATE_DIR').success).toBe(false);
  expect(envName.safeParse('OPENCODE_CONFIG_CONTENT').success).toBe(false);
  const envSchema = client.SessionEnvironmentSchema;
  expect(envSchema.safeParse([{ name: 'SESSION_API_KEY', value: 'sec-1' }]).success).toBe(
    true,
  );
  expect(
    envSchema.safeParse([
      { name: 'SESSION_API_KEY', value: 'a' },
      { name: 'SESSION_API_KEY', value: 'b' },
    ]).success,
  ).toBe(false);
  expect(
    envSchema.safeParse([{ name: 'SESSION_API_KEY', value: 'bad\0nul' }]).success,
  ).toBe(false);
  expect(typeof client.isReservedSessionEnvName).toBe('function');
  expect(client.isReservedSessionEnvName('HOME')).toBe(true);
  expect(client.isReservedSessionEnvName('SESSION_API_KEY')).toBe(false);
  expect(typeof client.classifyPromptTier).toBe('function');
  expect(typeof client.totalTokensOf).toBe('function');
  expect(typeof client.createInjectedControlClient).toBe('function');
  expect(client.refusals).toBeDefined();
  // The client over the local socket is its own entry point.
  expect(client).not.toHaveProperty('createControlClient');
});
