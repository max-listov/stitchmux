# @stitchmux/client

The StitchMux client: typed control of StitchMux sessions, resumable event streams, client-side
freshness/error helpers, and monitoring snapshots (ESM, TypeScript declarations included). `zod`
and `stitchkit` are peer dependencies — the client takes and returns their schemas and contracts.

| Entry | What | Runs in |
|---|---|---|
| `@stitchmux/client` | `controlContract`, `controlEventsContract`, `controlHostContract`, schemas, `refusals`, `createInjectedControlClient`, `createUnaryControlClient`, failure classification, clock freshness, and delivery reconciliation helpers | a browser, Bun, Node.js — loading it runs no Node code |
| `@stitchmux/client/socket` | `createControlClient` over the local daemon's socket | Bun, Node.js |
| `@stitchmux/client/monitoring` | `readMonitoringStatus` and the snapshot schemas | Bun, Node.js |

```sh
bun add @stitchmux/client zod stitchkit
```

## Control over the local daemon

On the machine running StitchMux, connect to its daemon's socket:

```ts
import { createControlClient } from '@stitchmux/client/socket';

const client = createControlClient({ socket: '/path/to/control/api.sock' });
const fleet = await client['fleet.list']({});
await client.close();
```

## Control and streams over your own transport

From another machine, service, relay proxy, or browser, run the same unary operations, host
operations, contract identity check, and NDJSON event streams over a `fetch`-compatible transport
you supply:

```ts
import { createInjectedControlClient } from '@stitchmux/client';

const client = createInjectedControlClient((url, init) => myTransport(url, init), {
  grantToken: myAppGrantToken,
  timeoutMs: 30_000,
});

const identity = await client.identity();
const directory = await client['directory.list']({ path: '/srv' });

const abort = new AbortController();
const stream = await client.watchNative.withOptions(
  { target, cursor: null },
  { signal: abort.signal },
);
for await (const frame of stream) {
  // frame is validated against ControlNativeSnapshotSchema
}
```

When `grantToken` is provided, the client attaches `x-stitchmux-grant` to every unary, host,
stream, and `identity()` request without mutating caller-supplied headers. Retries are disabled
(`retry: { limit: 0 }`) so uncertain writes are never silently replayed.

For consumers that only call unary `controlContract` operations without streams, use
`createUnaryControlClient` and `ControlUnaryClient`.

Every operation and its schemas are in `controlContract`, `controlEventsContract`, and
`controlHostContract`; each refusal a call can return is in `refusals`, with its code, HTTP status,
and whether a retry can succeed.

Response, event-stream, and standalone frame schemas strip unrecognized additive fields so a newer
daemon release does not break `N-1` `@stitchmux/client` consumers. Request input schemas are
exported as `.strict()` for typing and optional caller-side validation, and are enforced fail-closed
by the daemon on ingress (`400 VALIDATION_ERROR` with `unrecognized_keys`; `createClient` itself
validates wire responses and forwards caller request payloads to the daemon).

When delivery of an accepted message is actively held by a delivery gate (busy turn, pending menu,
unsent composer text, human typing, rate limit, sleep, or unsettle), `ControlRow`,
`ControlNativeSnapshot`, and `ControlMessageReceipt` carry an optional `deliveryHold` object
(`{ messageId: string | null, kind, reason, since }`, omitted when no active hold exists). The
browser-safe root exports `DeliveryHoldSchema` and `ChatHoldKindSchema`.

When a managed native turn fails (for example on an exhausted plan limit, authentication failure, or
aborted runtime stream), `ControlRow.turn.error`, `ControlNativeSnapshot.turn.error`, and the
turn's `terminal` `ContentRecord` (`status: 'failed'`) carry an optional bounded, secret-redacted
`NativeTurnError` (`{ code, message }`, up to 1024 UTF-8 bytes) with `terminal.text` set to the
same message. Completed and interrupted turns omit `error` and keep `terminal.text` as `null`.
Consumers should read failed-turn causes from `turn.error` and `terminal` content records rather
than `ControlRow.reason`, which stays availability-only (`null` for live rows). The browser-safe
root exports `NativeTurnErrorSchema` and `NativeTurnErrorCodeSchema` (`rate_limit`, `auth_required`,
`restart_recommended`, `stale_turn`, `runtime_error`), as well as the additive UI runtime signal
schemas `NativeStartupPhaseSchema`, `NativeStopStateSchema`, `NativeUsageLimitSchema`, and
`NativeThreadDispositionSchema`.

When `transcript.read` (or `stitchmux transcript --json`) returns a StitchMux-framed user message
(`[chat from …]`, `[input via …]`, or `[application input via …]`, with optional `Stop hook
feedback:` delivery prefix), each `TranscriptMessage` keeps its backward-compatible `text` and
populates an optional typed `envelope` (`TranscriptMessageEnvelopeSchema`):

- `kind`: `'session-letter' | 'routed-input' | 'application-input'`
- `body`: clean message body with the StitchMux `[...]` envelope (and delivery wrapper) removed
- `from`: raw sender/ingress label from the header (`string | null`)
- `peer`: structured peer coordinates (`TranscriptMessageEnvelopePeerSchema`: `{ agent, machine,
  session, address, threadId }`) when `from` names a managed session or `codex-app` peer, else `null`
- `application`, `channel`, `attributedAuthor` (`'human' | 'agent' | 'application' | null`):
  populated for `application-input`, else `null`
- `onBehalfOf`, `task`, `messageId`, `reply`, `delivery`: nullable strings from the envelope header

`envelope` is omitted on plain unframed user messages and non-user items. Trust verification stays
on `message.sender.verdict` (`session-letter` / `routed-input` when backed by the host ledger,
`unverifiable` otherwise). The browser-safe package root exports `TranscriptMessageSchema`,
`TranscriptMessageEnvelopeSchema`, `TranscriptMessageEnvelopeKindSchema`,
`TranscriptMessageEnvelopePeerSchema`, and `parseTranscriptMessageEnvelope`.

## App Grants and scopes

Local applications authenticate to `control/api.sock` with a scoped `x-stitchmux-grant` capability
token. A trusted local application running as the same OS user may self-issue its grant directly by
calling `grant.issue` over owner local IPC (`createControlClient()` without `grantToken`) and then
switching its normal traffic to `createControlClient({ grantToken })` — this is voluntary
privilege drop (namespace/workspace/profile confinement, default-deny host/fleet operations, and
revocability), not isolation against a malicious same-user process. When reconnecting, updating
workspaces/profiles, or disconnecting, revoke the superseded `grantId` via `grant.revoke` over
owner local IPC so stale active grants do not accumulate. Operator CLI issuance (`stitchmux control
grant issue`) and the manual pairing flow (`grant.request` → `stitchmux control grant approve
<requestId>`) remain available.

| Scope | Visible sessions |
|---|---|
| `owned-only` | Sessions created in this grant's `appNamespace`, plus any session bound to its `appId` via `session.bind`. Use this when an application creates and manages its own sessions. |
| `explicit-bindings` | **Only** sessions explicitly bound to this `appId` via `session.bind`. `session.create` stamps `appNamespace`, not `appBindings`, so sessions created under an `explicit-bindings` grant are **not** visible to that grant until the host owner binds them with `session.bind`. |
| `all` | All managed sessions on this host. Required when requesting unrestricted workspaces (`allowedWorkspaces: null`). |

- **`allowedWorkspaces`:** Canonical workspace root directories permitted for `session.create`,
  `session.fork`, `external.adopt`, and `directory.list`. Omitting `allowedWorkspaces` (or passing
  `[]`) denies those operations in every workspace; `grant.request` rejects requests that include
  any of those operations without non-empty `allowedWorkspaces` (or `scope: 'all'` with
  `allowedWorkspaces: null`). For `directory.list`, a scoped grant returns `403 FORBIDDEN` for
  paths outside `allowedWorkspaces` (including omitted `path` when `HOME` lies outside them, and
  symlink escapes without leaking whether outside paths exist), sets `parent: null` whenever the
  parent falls outside `allowedWorkspaces`, and supports optional `kind` filtering
  (`dir | file | symlink | other`) with exact matching-entry `total` counts. For a read-only or
  bound-only grant without workspace access, omit those operations from `operations`.
- **`profiles`:** Allowlist of provider profiles (`<agent>:<name>`, `<agent>:*`, `*`). An empty or
  omitted `profiles` list permits only the implicit `default` profile.
- **`messageOrigin`:** Optional per-grant message origin binding (`GrantMessageOriginInputSchema`:
  `{ channels, actors? }` with `actors` defaulting to `['human']`; requires `message.send` in
  `operations` and rejects `stitchmux-terminal`). Issued grants pin `GrantMessageOriginSchema`
  (`{ revision: "grant-<grantId>", channels, actors, ownerNotifications: false }`) on
  `AppGrantPublic` (`grant.inspect` / `grant.list`) and pre-seeded `grants.json` arrays so local
  applications can submit attributed human-origin `message.send` calls with
  `communicationAuthorization: null` without editing `machine.json` or restarting the daemon;
  `grant.revoke` immediately removes the binding. The browser-safe package root exports
  `GrantMessageOriginInputSchema`, `GrantMessageOriginSchema`, `AttributedActorSchema`, and
  `OriginTokenSchema`.
- **`sessionEnvironment`:** Optional allowlist of uppercase, non-reserved environment variable names
  (`GrantSessionEnvironmentSchema`, default `[]`) that the grant may supply via
  `environment: [{ name, value }]` on `session.create` and `session.wake`. Values are persisted only
  in the session's private `0o600` `env-overlay.json`, rotated atomically on `wake`, deleted on
  `session.remove`, and never echoed in receipts, status snapshots, `LaunchStamp`, or logs. The
  browser-safe package root exports `SessionEnvNameSchema`, `SessionEnvEntrySchema`,
  `SessionEnvironmentSchema`, `GrantSessionEnvironmentSchema`, `SESSION_ENV_NAME_RE`, and
  `isReservedSessionEnvName`.

## Failure classification, clock freshness, and delivery reconciliation

The root `@stitchmux/client` entry exports pure browser-safe helpers shared by remote consumers:

- `classifyControlFailure(errorOrLine)` / `isNonRetryableControlFailure(errorOrLine)` and
  `NON_RETRYABLE_CONTROL_CODES` — classify HTTP `ApiError` refusals, bare or prefixed CLI/NDJSON
  stream error lines (preserving the `stream` channel and explicit `retryable` flags), and
  transport failures so consumers stop reconnecting on deterministic refusals (`SESSION_SLEEPING`,
  `ARCHIVED`, `SESSION_BLOCKED`, `DELEGATION_REFUSED`, `UNAUTHORIZED`, `FORBIDDEN`,
  `IDENTITY_MISMATCH`, `NOT_FOUND`, `INVALID_CURSOR`, `CURSOR_MISMATCH`, `INVALID_INPUT`,
  `VALIDATION_ERROR`, `FRAME_UNREPRESENTABLE`, `RESPONSE_CONTRACT_MISMATCH`, `STREAM_ITEM_INVALID`,
  `STREAM_PROTOCOL_ERROR`,
  oversized frames) while retrying transient failures (`UNAVAILABLE`, `BUSY`, `TIMEOUT`,
  `{"error":"STREAM_UNAVAILABLE","retryable":true}`, 502/503/504, `ECONNRESET`, EOF).
- `sampleExternalClock(...)`, `externalClockNow(...)`, `projectValidUntil(...)`, and
  `defaultMonotonicNow()` — map producer-domain `expiresAt` leases into the receiver's local
  wall-clock domain with conservative round-trip and monotonic-drift bounds so stale snapshots are
  never marked fresh under host clock skew.
- `reconcileUnknownDelivery(client, input, options?)` — poll `message.operation` with bounded
  attempts, deadline, and `AbortSignal` to settle an uncertain message delivery without
  resubmitting it, short-circuiting immediately on non-retryable failures.

## Machine usage summary and provider accounts

- **`usage.summary`** (`controlContract`) returns a machine-wide token rollup across `claude`,
  `codex`, `antigravity`, `opencode`, and `custom` sources, grouped by `day` or UTC `hourStart`,
  `sourceFingerprint`, `provider`, `model`, `rateModel`, `speed`, `promptTier`, and `costBasis`.
  The root `@stitchmux/client` entry exports the browser-safe schemas and helpers
  (`MachineUsageSummaryInputSchema`, `MachineUsageSummarySchema`, `MachineUsageBucketSchema`,
  `MachineUsageTokenTotalsSchema`, `classifyPromptTier`, `promptTokensOf`, `totalTokensOf`,
  `USAGE_SUMMARY_MAX_BYTES`). For App Grants, `usage.summary` is default-deny and requires
  `scope: 'all'`; returned roots are filtered by the grant's `profiles` allowlist (empty `profiles`
  permits only `default`; pass `profiles: ['*']` to include all named profiles and sibling roots).
- **`account.list`, `account.probe`, and profile auth operations** (`controlHostContract`, local
  socket client via `@stitchmux/client/socket`) report configured provider accounts, live plan quota
  windows, and programmatic profile onboarding/sign-out (`profile.authStart`, `profile.authRespond`,
  `profile.authLogout`). The browser-safe root exports `ProfileAuthRespondInputSchema`,
  `ProfileAuthRespondResultSchema`, `ProfileAuthLogoutInputSchema`, `ProfileAuthLogoutResultSchema`,
  and their corresponding TypeScript types (`ProfileAuthRespondInput`, `ProfileAuthRespondResult`,
  `ProfileAuthLogoutInput`, `ProfileAuthLogoutResult`). `createControlClient({ socket, timeoutMs })`
  accepts `timeoutMs` up to `120_000` (default `65_000`) so local callers invoking `account.probe`
  can accommodate long provider probes.

## Monitoring snapshots

```ts
import { MonitoringSnapshotReadSchema, readMonitoringStatus } from '@stitchmux/client/monitoring';
```

The read schema accepts snapshots from newer StitchMux releases: a value it does not know reads as
`unknown` instead of failing the whole snapshot.
