# @stitchmux/client

The StitchMux client: typed control of StitchMux sessions, resumable event streams, client-side
freshness/error helpers, and monitoring snapshots (ESM, TypeScript declarations included). `zod`
and `stitchkit` are peer dependencies — the client takes and returns their schemas and contracts.

| Entry | What | Runs in |
|---|---|---|
| `@stitchmux/client` | `controlContract`, `controlEventsContract`, `controlHostContract`, schemas, `refusals`, `createInjectedControlClient`, `createUnaryControlClient`, failure classification, clock freshness, and delivery reconciliation helpers | a browser, Bun, Node.js — loading it runs no Node code |
| `@stitchmux/client/socket` | `createControlClient` over the local daemon's socket | Bun, Node.js |
| `@stitchmux/client/monitoring` | `readMonitoringStatus` and the snapshot schemas | Bun, Node.js |
| `@stitchmux/client/product` | `product`: what an application needs to install StitchMux ([installation](../architecture/installation.md)) | browser, Bun, Node.js |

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

## A conversation that stays current

`openConversation` keeps one session's conversation and answers with entries that are ready to draw:
what is stored, what a native runtime is saying now, and what was sent and is not stored yet. It runs
in a browser as well as in Bun, over any client above.

```ts
import { Arrangement, openConversation, summaryOf } from '@stitchmux/client';

const feed = openConversation({
  client,
  target, // the peer of `session.list` or `fleet.list`, on any machine of the fleet
  live: row.driverCapabilities?.nativeStream === true,
});

// React: both functions keep their identity, and a snapshot is a new object only when it changed.
const { entries, status, reason, reachedStart } = useSyncExternalStore(
  feed.subscribe,
  feed.getSnapshot,
);

await feed.older(); // one page up
const { messageId } = await client['message.send'](letter);
feed.add({ messageId, text: letter.body }); // shown until the stored conversation has it
feed.close();
```

- `status` is `opening`, `open`, `empty` (nothing is stored; `reason` says why), `reconnecting` or
  `failed` (asking again would be refused again). A break is reopened, and pages read before it stay.
  `code` is the error code beside `reason`, null where the reason is not an error.
- An entry is `user`, `picture`, `assistant`, `reasoning`, `tool` or `notice`, and is the same object
  until it changes. A `user` entry has the `badge` of its sender; what a runtime wrote on the user's side
  is a `notice`. A `tool` entry has its `step`, `changes`, `letters`, `pictures` and spawned `agent`; its
  `state` is `unknown` when it is over and the runtime has not said how it ended.
- `badge.from` is the sender as data: the `address` of a session, or the `application`, `channel` and
  `actor` it came through, and `onBehalfOf`. `label` says the same in English.
- `turnId` is the turn an entry belongs to, by the id `native.turn.id` has. It is the same for what is
  being said and for what is stored, and null for a message that is sent and not taken up yet. An
  `assistant` entry has the `model` that answered, and the `notice` that ends a failed turn its `error`.
- A picture has an `address`; `client['transcript.image']({ target, address })` returns its bytes as `base64`,
  with the `digest` the entry names.
- `about` is what the storage says of the whole conversation: `session`, `source`, `stats`, `mtimeMs`.
- `live` follows `watchNative`, which only the daemon of the session's own machine serves.
- `agent` opens the conversation of a spawned agent by the id its call carries.

`Arrangement` turns entries into the rows of a long view: consecutive steps folded into one line, and
the files of a finished turn at its end. `summaryOf(row.steps)` and `wordsOf(row.activity)` say a line in
English; a reader in another language makes its own words from the same data.

```ts
const arrangement = new Arrangement(); // one per open conversation: it keeps the ids of its lines
const rows = arrangement.rows(entries, { detail: 'grouped', working, since, open });
```

A server that passes a conversation on takes the stream itself and keeps no history of its own:

```ts
const stream = await client.watchTranscript.withOptions({ target }, { signal });
for await (const event of stream) send(event); // each event is a TranscriptEvent
```

`opened` gives the recent end, with `session`, `source`, `stats` and `mtimeMs` as `transcript.read` has
them, and starts the reading over, `changed` gives messages that are new or say
something else now by their `id`, `removed` those that are gone, and the new `stats` and `mtimeMs`; `unavailable` the reason there is
nothing to read. While `more` is true the reading goes on in the next event. `withTranscriptEvent`
applies an event to a history, and earlier pages come from `transcript.read` with `before`.

### What a message means

The daemon that owns a conversation says what is in it, so no reader needs its own list of tags, tool
names or command forms:

- `parts`: the message in order, when it is more than plain text: `text`, `pasted`, or a `note` that a
  runtime wrote (`command`, `output`, `task`, `reminder`, `hook`, `compaction`, `environment` and others),
  each with its fields and one `line` for a reader.
- `step`: what a tool call does whatever runtime made it (`command`, `edit`, `read`, `search`, `web`,
  `agent`, `plan`, `question`, `server`, `other`) and its `subject`.
- `changes`: the files a call changed, with lines added and removed where they are known.
- `letters`: messages a command sent to other sessions, from the record of what was sent: `to`, `peer`,
  `task`, `text` and `state`.
- `turnId`: the turn it belongs to; `model` and `provider`: who answered.
- `answerId`: the answer of the model a message is a block of. `usage` is of the whole answer and stands on
  each of its blocks, so count it once for an `answerId`.

`ToolObservation` of the native stream has `step`, `changes` and `letters` as well: a letter is `sending`
while its command runs.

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
  omitted `profiles` list permits only the `default` profile, the login the agent uses by itself. The
  word means that login whatever name the machine gave it. Show a profile by its `profileLabel` or
  `label` and send its name.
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
  `USAGE_SUMMARY_MAX_BYTES`). Each bucket carries `costUsd` at published API prices, reckoned request by
  request: add these, do not price the token totals again ([usage.md](../architecture/usage.md)). For App Grants, `usage.summary` is default-deny and requires
  `scope: 'all'`; returned roots are filtered by the grant's `profiles` allowlist (empty `profiles`
  permits only `default`; pass `profiles: ['*']` to include all named profiles and sibling roots).
- **`usage.pace`** tells the last hour of a machine by the minute and by session, for a view that is
  watched: ask every few seconds, and only while somebody looks. Its App Grant needs the operation by name,
  under the same conditions (`MachineUsagePaceInputSchema`, `MachineUsagePaceSchema`).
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
