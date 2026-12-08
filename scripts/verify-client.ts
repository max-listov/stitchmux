#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import vm from 'node:vm';
import manifest from '../package.json' with { type: 'json' };
import { VERSION } from '../src/util/version.ts';
import { serveClientCandidate } from './client-consumer-registry.ts';
import { CLIENT_NAME, inspectClientArchive, NPM_REGISTRY } from './control-client-archive.ts';
import { packageClient } from './package-client.ts';
import { settleNamedTasks } from './settle-tasks.ts';

const directory = mkdtempSync('/tmp/stitchmux-packed-client-');
const packageDir = join(directory, 'package');
const consumer = join(directory, 'consumer');

async function run(command: string, args: string[]): Promise<void> {
  const child = Bun.spawn([command, ...args], {
    cwd: consumer,
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(directory, 'cache') },
  });
  const code = await child.exited;
  if (code !== 0)
    throw new Error(`Installed consumer: ${command} ${args.join(' ')} exited ${code}`);
}

let candidate: ReturnType<typeof serveClientCandidate> | undefined;
try {
  const args = Bun.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--from-npm'))
    throw new Error('Usage: verify-client.ts [--from-npm]');
  if (!args.length) {
    let artifactPath = process.env.STITCHMUX_PACKED_CLIENT_ARTIFACT;
    if (artifactPath === undefined) {
      const built = await packageClient(packageDir);
      artifactPath = built.artifact;
      const recorded = readFileSync(join(packageDir, 'client.sha256'), 'utf8');
      const expected = `${built.sha256}  ${basename(built.artifact)}\n`;
      if (recorded !== expected) {
        throw new Error(
          `client.sha256 mismatch: expected ${expected.trim()}, got ${recorded.trim()}`,
        );
      }
    }
    candidate = serveClientCandidate(await inspectClientArchive(resolve(artifactPath), VERSION));
  }
  mkdirSync(consumer, { recursive: true });
  await Bun.write(
    join(consumer, '.npmrc'),
    `registry=${NPM_REGISTRY}/\n@stitchmux:registry=${candidate?.url.origin ?? NPM_REGISTRY}/\n`,
  );
  await Bun.write(
    join(consumer, 'package.json'),
    `${JSON.stringify({
      name: 'stitchmux-packed-client-gate',
      private: true,
      type: 'module',
      dependencies: {
        [CLIENT_NAME]: VERSION,
        stitchkit: manifest.devDependencies.stitchkit,
        zod: manifest.dependencies.zod,
        '@stitchwire/client': manifest.dependencies['@stitchwire/client'],
      },
    })}\n`,
  );
  // Runtime checks beyond StitchKit's buildClientPackage proof: refusal() on session.sleep,
  // injected client behavior without retries, monitoring schema forward compatibility, and
  // exported JSON files.
  await Bun.write(
    join(consumer, 'check.mjs'),
    `import { createControlClient } from '@stitchmux/client/socket';
import {
  AppGrantPublicSchema,
  ChatHoldKindSchema,
  classifyControlFailure,
  controlContract,
  controlHostContract,
  createExternalStatusEncoder,
  createInjectedControlClient,
  createUnaryControlClient,
  currentExternalStatus,
  DeliveryHoldSchema,
  ExternalStatusSnapshotSchema,
  FleetAnswerSchema,
  isNonRetryableControlFailure,
  LogPayloadSchema,
  NativeTurnErrorCodeSchema,
  NativeTurnErrorSchema,
  projectValidUntil,
  refusals,
  sampleExternalClock,
} from '@stitchmux/client';
import {
  MonitoringRowReadSchema,
  MonitoringSnapshotReadSchema,
  readMonitoringStatus,
} from '@stitchmux/client/monitoring';
import nativeStream from '@stitchmux/client/native-stream.json' with { type: 'json' };
import packageManifest from '@stitchmux/client/package.json' with { type: 'json' };

if (refusals.errors.NOT_FOUND === undefined) throw new Error('refusal catalog missing');
const later = MonitoringRowReadSchema.parse({
  plane: 'managed',
  name: 'agent-a',
  agent: 'next',
  uuid: '33333333-3333-4333-8333-333333333333',
  rc: 'host-a',
  address: 'host-a:agent-a',
  dir: '/tmp',
  archived: false,
  running: true,
  state: 'from-the-future',
  model: null,
  contextPercent: null,
  statusLineRendersPerMinute: null,
  uptimeSeconds: null,
  lastActivityAt: null,
  turnStartedAt: null,
  observedAt: '2026-01-01T00:00:00.000Z',
});
if (
  later.state !== 'unknown' ||
  later.agent !== 'unknown' ||
  MonitoringSnapshotReadSchema.safeParse({}).success ||
  typeof readMonitoringStatus !== 'function'
)
  throw new Error('monitoring reader missing');

const offline = ExternalStatusSnapshotSchema.parse({
  protocol: 1,
  version: '1.0.0',
  machine: 'consumer',
  generation: '33333333-3333-4333-8333-333333333333',
  sequence: 0,
  source: 'codex-app-server',
  status: 'unavailable',
  reason: 'endpoint-absent',
  observedAt: null,
  expiresAt: null,
  truncated: false,
  omitted: 0,
  sessions: [],
});
if (
  currentExternalStatus(offline).reason !== 'endpoint-absent' ||
  createExternalStatusEncoder()(offline).frame !== 'snapshot'
)
  throw new Error('resident status contract failed');
if (FleetAnswerSchema.safeParse({}).success || LogPayloadSchema.safeParse({ rows: 'invalid' }).success)
  throw new Error('resident schema accepted an invalid payload');

const resident = createControlClient({ socket: '/unused-consumer-test.sock' });
if (typeof resident['external.list'] !== 'function')
  throw new Error('typed resident operation missing');
if (resident['session.sleep'].refusal(new Error('not a refusal')) !== undefined)
  throw new Error('refusal() read a plain error as a refusal');
await resident.close();

const aggregate = {
  values: {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    reasoningTokens: null,
    totalTokens: null,
  },
  measured: {
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  },
  fieldCoverage: {
    inputTokens: 'full',
    outputTokens: 'full',
    cacheReadTokens: 'unknown',
    cacheCreationTokens: 'unknown',
    reasoningTokens: 'unknown',
    totalTokens: 'unknown',
  },
  observations: 1,
  coverage: 'full',
  costs: [],
};
const summary = {
  address: 'host-a:agent-a',
  runtime: 'claude',
  identity: { sessionId: null, nativeSessionId: null },
  additivity: 'session-only',
  source: 'readable',
  state: 'ready',
  reason: null,
  revision: '1',
  observedAt: null,
  sourceEventRange: { first: null, last: null },
  indexedBytes: 100,
  sourceBytes: 100,
  malformedRecords: 0,
  history: 'native-history',
  self: aggregate,
  unattributed: aggregate,
  delegated: { coverage: 'unknown', addresses: [] },
  reportedPipeline: null,
  buckets: [],
  timezone: 'UTC',
  nextCursor: null,
  reset: false,
};
const machineSummary = {
  contractVersion: 1,
  machine: 'host-a',
  readAt: '2026-01-02T00:00:00.000Z',
  timezone: 'UTC',
  resolution: 'day',
  since: '2026-01-01T00:00:00.000Z',
  until: '2026-01-02T00:00:00.000Z',
  provisional: false,
  refreshing: false,
  retryAfterMs: null,
  scanDurationMs: 5,
  truncated: false,
  omittedBuckets: 0,
  distinctSessions: 1,
  buckets: [],
  unattributed: [],
  providers: [],
  sources: [],
};
const client = createInjectedControlClient(async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname === '/control/usage') return Response.json(summary);
  if (url.pathname === '/control/usage/summary') return Response.json(machineSummary);
  if (url.pathname === '/control-host/grants/inspect') {
    return Response.json({
      grantId: '33333333-3333-4333-8333-333333333333',
      appId: 'consumer-app',
      appNamespace: 'consumer-app',
      label: null,
      scope: 'owned-only',
      operations: ['grant.inspect'],
      profiles: [],
      allowedWorkspaces: [],
      sessionEnvironment: ['SESSION_API_KEY'],
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      revokedAt: null,
      futureDaemonField: 'forward-compatible',
    });
  }
  if (url.pathname !== '/control/directories') throw new Error('canonical route lost');
  const body = JSON.parse(String(init?.body));
  return Response.json({ path: body.path, parent: null, entries: [], nextCursor: null });
});
if (!controlContract.endpoints['directory.list']) throw new Error('canonical contract missing');
const result = await client['directory.list']({ path: '/tmp' });
if (result.path !== '/tmp' || result.entries.length !== 0) throw new Error('typed client failed');
const inspectedGrant = await client['grant.inspect']({});
if (
  inspectedGrant.appId !== 'consumer-app' ||
  inspectedGrant.sessionEnvironment[0] !== 'SESSION_API_KEY' ||
  'futureDaemonField' in inspectedGrant
)
  throw new Error('packed client grant.inspect forward-compat failed');
const parsedHold = DeliveryHoldSchema.safeParse({
  messageId: '33333333-3333-4333-8333-333333333333',
  kind: 'input-busy',
  reason: 'composer occupied',
  since: '2026-01-01T00:00:00.000Z',
  futureField: true,
});
const parsedTurnError = NativeTurnErrorSchema.safeParse({
  code: 'rate_limit',
  message: 'Weekly limit reached',
  futureField: true,
});
if (
  AppGrantPublicSchema.safeParse({ ...inspectedGrant, sessionEnvironment: ['HOME'] }).success ||
  ChatHoldKindSchema.safeParse('input-busy').success !== true ||
  !parsedHold.success ||
  'futureField' in parsedHold.data ||
  NativeTurnErrorCodeSchema.safeParse('rate_limit').success !== true ||
  NativeTurnErrorCodeSchema.safeParse('unknown_code').success ||
  !parsedTurnError.success ||
  'futureField' in parsedTurnError.data ||
  NativeTurnErrorSchema.safeParse({ code: 'rate_limit', message: '' }).success
)
  throw new Error('packed client schema checks failed');

let retryProbeCalls = 0;
const failingClient = createInjectedControlClient(async () => {
  retryProbeCalls += 1;
  throw new Error('simulated wire timeout');
}, 5_000);
let failed = false;
try {
  await failingClient['directory.list']({});
} catch {
  failed = true;
}
if (!failed || retryProbeCalls !== 1)
  throw new Error(\`injected client retried: \${retryProbeCalls}\`);

if (
  !controlContract.endpoints['usage.read'] ||
  !controlContract.endpoints['usage.list'] ||
  !controlContract.endpoints['usage.summary']
)
  throw new Error('usage contract missing');
const usage = await client['usage.read']({ address: 'host-a:agent-a' });
if (usage.self.values.inputTokens !== 10 || usage.self.values.outputTokens !== 5)
  throw new Error('typed usage lost');
const rolled = await client['usage.summary']({});
if (rolled.contractVersion !== 1 || rolled.distinctSessions !== 1)
  throw new Error('typed usage.summary lost');
if (
  controlContract.endpoints['session.stop'].effect !== 'write' ||
  controlContract.endpoints['fleet.list'].effect !== 'read' ||
  controlContract.endpoints['usage.summary'].effect !== 'read'
)
  throw new Error('operation effects lost');
if (packageManifest.version !== ${JSON.stringify(VERSION)})
  throw new Error('package version not readable');
if (typeof nativeStream.profile !== 'string' || nativeStream.profile.length === 0)
  throw new Error('native-stream.json profile missing');
if (
  !isNonRetryableControlFailure('STREAM_UNAVAILABLE') ||
  !isNonRetryableControlFailure('{"error":"SESSION_SLEEPING","retryable":false}') ||
  !isNonRetryableControlFailure('producer exited: {"error":"SESSION_SLEEPING"}') ||
  classifyControlFailure('wire failed: {"error":"STREAM_UNAVAILABLE","retryable":true}').retryable !== true ||
  classifyControlFailure({ code: 'UNAVAILABLE' }).retryable !== true
)
  throw new Error('failure classifier broken');
const sample = sampleExternalClock(10_000, 100, 20_000, 500);
if (projectValidUntil(15_000, sample, { localWallNowMs: 20_000, localMonoNowMs: 500 }) >= 25_000)
  throw new Error('clock freshness did not subtract RTT margin');
if (typeof createUnaryControlClient !== 'function' || !controlHostContract.endpoints['host.doctor'])
  throw new Error('unary client or host contract missing');
const { ControlClientOptionsSchema } = await import('@stitchmux/client/socket');
if (ControlClientOptionsSchema.parse({ socket: '/x.sock', timeoutMs: 120_000 }).timeoutMs !== 120_000)
  throw new Error('ControlClientOptionsSchema rejected timeoutMs 120_000');
if (ControlClientOptionsSchema.safeParse({ socket: '/x.sock', timeoutMs: 120_001 }).success)
  throw new Error('ControlClientOptionsSchema accepted timeoutMs > 120_000');
`,
  );
  // StitchWire descriptor projection from the packed package.
  await Bun.write(
    join(consumer, 'wire.mjs'),
    `import assert from 'node:assert/strict';
import { controlContract } from '@stitchmux/client';
import packageManifest from '@stitchmux/client/package.json' with { type: 'json' };
import { serviceDescriptorFromContract } from '@stitchwire/client';
import { SERVICE_MAX_RESPONSE_BYTES } from '@stitchwire/client/contracts';

const endpoints = Object.entries(controlContract.endpoints);
const settings = {
  service: 'stitchmux.control',
  revision: packageManifest.version,
  maxInflight: 8,
  responseBytes: Object.fromEntries(endpoints.map(([id]) => [id, SERVICE_MAX_RESPONSE_BYTES])),
};
const descriptor = serviceDescriptorFromContract(controlContract, settings);
assert.deepEqual(
  Object.fromEntries(descriptor.operations.map((op) => [op.id, op.effect])),
  Object.fromEntries(endpoints.map(([id, op]) => [id, op.effect])),
);
const invalid = {
  ...controlContract,
  endpoints: {
    ...controlContract.endpoints,
    'session.wake': { ...controlContract.endpoints['session.wake'], timeout: 60000 },
  },
};
assert.throws(
  () => serviceDescriptorFromContract(invalid, settings),
  (error) => error.issues?.some((issue) => issue.path.at(-1) === 'timeoutMs'),
);
`,
  );

  await run(process.execPath, ['install', '--ignore-scripts']);
  if (candidate && candidate.downloads() === 0)
    throw new Error('Client archive was not downloaded');

  const verifyBrowserAndLayout = async (): Promise<void> => {
    // The published code carries only the version, not the source's package manifest or self re-exec.
    const distScripts = [
      ...new Bun.Glob('node_modules/@stitchmux/client/dist/**/*.js').scanSync(consumer),
    ];
    if (distScripts.length === 0)
      throw new Error('installed client package has no dist/*.js files');
    for (const file of distScripts) {
      const body = await Bun.file(join(consumer, file)).text();
      if (body.includes('devDependencies') || body.includes('"scripts"'))
        throw new Error(`${file} embeds the source package manifest`);
      if (body.includes('resolveSelfArgv'))
        throw new Error(`${file} embeds the command line's self re-exec`);
    }

    // The installed root loads in a browser: built for it with its peers and run with a browser's
    // globals only — no process, require or SharedArrayBuffer (a page without cross-origin isolation).
    // StitchKit's buildClientPackage proves Node and Bun runtimes, not a browser VM.
    const installedManifest = JSON.parse(
      readFileSync(join(consumer, 'node_modules/@stitchmux/client/package.json'), 'utf8'),
    ) as { exports?: Record<string, { import?: string }> };
    const rootImport = installedManifest.exports?.['.']?.import;
    if (!rootImport) throw new Error('installed package exports no root import');
    const browser = await Bun.build({
      entrypoints: [join(consumer, 'node_modules/@stitchmux/client', rootImport)],
      target: 'browser',
      format: 'esm',
    });
    if (!browser.success)
      throw new Error(`the package root does not build for a browser: ${browser.logs.join('\n')}`);
    const page = vm.createContext({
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
    const bundled = (await (browser.outputs[0] as Bun.BuildArtifact).text()).replace(
      /export\s*\{[^}]*\};?\s*$/,
      '',
    );
    vm.runInContext(bundled, page);

    // One build of all entries: a shared module (`src/util/version.ts`) is emitted once in a chunk.
    const versionCopies = distScripts
      .map(
        (file) =>
          readFileSync(join(consumer, file), 'utf8').split(JSON.stringify(VERSION)).length - 1,
      )
      .reduce((sum, count) => sum + count, 0);
    if (versionCopies !== 1)
      throw new Error(`the module both entries import is emitted ${versionCopies} times, not once`);
    const copies = [...new Bun.Glob('**/node_modules/stitchkit/package.json').scanSync(consumer)];
    if (copies.length !== 1)
      throw new Error(
        `consumer holds ${copies.length} physical stitchkit copies: ${copies.join(', ')}`,
      );
  };

  // All read-only runtime and browser checks run concurrently; settle every child before cleanup.
  await settleNamedTasks('Installed consumer verification failed', [
    ['bun check.mjs', run(process.execPath, ['check.mjs'])],
    ['bun wire.mjs', run(process.execPath, ['wire.mjs'])],
    ['node check.mjs', run('node', ['check.mjs'])],
    ['node wire.mjs', run('node', ['wire.mjs'])],
    ['browser-vm & layout', verifyBrowserAndLayout()],
  ] as const);

  console.log(
    JSON.stringify({
      package: CLIENT_NAME,
      version: VERSION,
      registry: candidate ? 'candidate' : NPM_REGISTRY,
      runtimes: ['bun', 'node', 'browser-vm'],
      status: 'ok',
    }),
  );
} finally {
  if (candidate) await candidate.close();
  rmSync(directory, { recursive: true, force: true });
}
