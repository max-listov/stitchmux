---
title: Message origin and notification audience
description: Preserve authenticated ingress, attributed authorship and explicit notification intent independently of execution authority.
type: architecture
status: active
created: 2026-08-31
updated: 2026-12-09 18:10 +04:00
---

# Authority and attribution

The durable envelope is authoritative. Its `from` is the authenticated principal, not a claim about
the human behind a request. CLI uses a CLI principal; local control and declared-service ingress use
a service principal with their transport. Managed credentials retain exact runtime/machine/session/
thread identity. A control socket authenticates the execution account; the trusted transport supplies
declared-service `caller` outside the operation payload.

Service and CLI share the existing opaque machine-authority key. Its persisted encoding does not
describe authorship. Upload ownership, pins, native message receipts and steering use this same key,
so changing ingress does not orphan accepted work. This is host-level authority, not isolation among
application processes within the same host account/socket or trusted transport identity.

Optional `message.send.origin` is `{applicationId, channelId, actor}`. Actor is `human`, `agent` or
`application`, without a person's name, ID or purported permission. The execution host authorizes it:

```json
{
  "messageApplications": {
    "sample-app": {
      "revision": "r1",
      "callers": ["host-a"],
      "channels": ["chat"],
      "actors": ["human", "agent"],
      "ownerNotifications": false,
      "rawHumanPrompt": false
    }
  }
}
```

The binding permits that machine to attest the listed application/channel/author categories. It
does not independently authenticate an application process or human. Accepted origin therefore says
`assurance: application-attested`; absent attribution says `actor: unknown`. Wrong caller, app,
channel, actor or ungranted owner notice refuses before ledger/pin/provider mutation. There is no
caller-supplied `from`, human credential, execution grant, product membership or new identity registry.
Host config changes require the normal daemon restart. Origin pins binding revision and digest;
changing a binding cannot silently reattribute accepted work.

Optional `rawHumanPrompt: true` on a host `messageApplications.<app>` entry (default `false`; never
available on App Grant `messageOrigin` bindings or the built-in `stitchmux-terminal` binding) opts
direct human UI messages from that host-authorized `service` caller into clean prompt delivery
(`msg.body` without the `[application input via ...]` framing wrapper) when `origin.assurance ===
'application-attested'`, `origin.actor === 'human'`, `task === null`, and `onBehalfOf === null`.
Structured `origin` metadata in the ledger, receipts, and control feeds is unchanged; peer mail
(`[chat from ...]`), unknown ingress (`[input via ...]`), `agent`/`application` actors, App Grants,
task-tagged messages, multi-message coalesced batches, and providers with transcript-ID pickup
(`chatPickup: 'transcript'`) keep their framing prefixes.

## Built-in local terminal client binding and headless human input

Local service ingress (`principal.kind === 'service' && principal.transport === 'local'`) carries a
built-in binding for the interactive terminal client (`applicationId: 'stitchmux-terminal'`,
`channelId: 'attach'`, `actor: 'human'`, `callers: [machine.rcPrefix]`, `ownerNotifications: false`,
`revision: 'builtin'`) unless the host explicitly declares its own `messageApplications['stitchmux-terminal']`
override. App Grants, declared-service callers, managed sessions, CLI principals, foreign callers and
delegated children with an active `applicationAuthority` never inherit this binding and continue to
refuse with `ORIGIN_REFUSED` or `DELEGATION_REFUSED`.

On headless native sessions (`hasNoComposer`), application-attested human input (`isHeadlessHumanMessage`:
`origin.actor === 'human' && origin.assurance === 'application-attested' && origin.application !== null`)
is admitted, wakes sleeping sessions and delivers into the native mailbox even when inter-agent
`chatEnabled` is `false`. Delivery preserves monotonic `cursors.delivered` safety: when an earlier
undelivered immediate peer letter precedes a headless human message while inter-agent chat is off, the
human message settles via `chat-ack.jsonl` without advancing `cursors.delivered` past the held peer
letter, so enabling chat later delivers the held peer letter without loss and never replays the human
message. `ControlRow.capabilities.message` continues to report inter-agent `chatEnabledFor(session, m)`.

## App Grant message origin bindings (personal hosts without `machine.json` edits)

A local application connected via an App Grant can bind attributed channels for its own `appId`
without manually editing `machine.json` or restarting the daemon or other running sessions. Every
host-owner grant path accepts an optional `messageOrigin` field (`{ channels: string[], actors?:
('human' | 'agent' | 'application')[] }`, defaulting `actors` to `['human']`, default-deny when
omitted):

- **Same-user local app self-scoping (`grant.issue`):** a trusted local desktop application issues
  itself a scoped grant over owner local IPC (`control/api.sock`) with `messageOrigin: { channels:
  ['desktop', 'relay'] }`, and inspects `grant.inspect` to verify whether an existing grant already
  carries a binding.
- **Explicit owner pairing (`grant.request` → `grant.request.approve`) & CLI (`stitchmux control
  grant issue --message-channel <ch>... [--message-actor <actor>]...`):** `requests`, `approve`,
  `issue`, and `list` display both channels and actors so the host owner sees any requested `agent`
  or `application` actor before approval.
- **Embedded `--plugin-mode` pre-seeded `grants.json`:** pre-seeded grant arrays or `{ version: 1,
  grants: [...] }` files may include `messageOrigin: { revision: "grant-<grantId>", channels,
  actors, ownerNotifications: false }` directly on the grant record; tampered revisions, mismatched
  `grantId`, `ownerNotifications: true`, or reserved `stitchmux-terminal` fail closed as
  `CORRUPT_STATE`.

Issuing a grant pins `revision: "grant-<grantId>"` and `ownerNotifications: false` on the immutable
grant record in `<stateDir>/control/grants.json` (`0600`). Validation refuses `messageOrigin` when
`operations` omits `message.send` or when `appId` is the reserved `stitchmux-terminal`
(`INVALID_INPUT`).

At `message.send` time, `admitMessageOrigin` reads the active grant record live from `grants.json`
by `principal.grantId` (fail-closed `grant-inactive` when revoked, expired, or pruned):

- **Precedence and isolation:** when the active grant carries `messageOrigin`, that binding governs
  the grant exclusively (`callers: [machine.rcPrefix]`, `ownerNotifications: false`) with its exact
  `revision: "grant-<grantId>"` and canonical SHA-256 `digest` — a narrower grant never widens to a
  broader `machine.messageApplications[appId]` entry, and its per-grant `grant-<grantId>` revision
  cannot satisfy host `applicationDelegationAuthorities` pinned to `machine.messageApplications`
  revisions (moreover, host delegation authority liveness checks run under `service/local`, not
  `app-grant`). When the active grant omits `messageOrigin`, it falls back to
  `machine.messageApplications[appId]` (if configured).
- **Revocation and rotation:** calling `grant.revoke` removes the grant's origin binding
  immediately without a daemon restart; subsequent `message.send` calls with the revoked token fail
  with `UNAUTHORIZED` (and direct origin admission fails with `ORIGIN_REFUSED` / `grant-inactive`).
  Rotating to a new grant changes `revision` and `digest`, so replaying an earlier `messageId` with
  the replacement grant returns `IDEMPOTENCY_CONFLICT` (preserving origin immutability) while
  `message.operation` reconciliation remains available under the application's stable principal key.

# Admission and durable identity

```ts
await client['message.send']({
  communicationAuthorization: null, // admitted human application input only
  target: created.target,
  registrationGeneration: created.registrationGeneration,
  messageId: crypto.randomUUID(),
  body: 'Please examine the attached image.',
  images: [image],
  origin: { applicationId: 'sample-app', channelId: 'chat', actor: 'human' },
  notification: 'conversation',
});
```

Attributed input requires registration generation. The envelope and receipt carry origin, audience
and generation alongside message/target identity. Retry checks principal, target, content, ordered
images, options, attribution and audience. Changed requests conflict; two IDs with equal text remain
different messages. Native framing identifies application-attested input, not a CLI invocation or
peer request. Unknown historical input is explicitly unknown. None of these fields grants permissions.
The state sequence remains validation → durable acceptance → native admission → terminal evidence.
Accepted input/images survive daemon replacement, retaining exact registration and digest checks.

Agent and unclassified callers require the [communication authorization evidence](../communication-authorization.md)
object. Its opening basis records why this recipient is necessary, a verbatim quote and source
reference; a continuation inherits the recorded basis within the same exact pair and task.
The receipt preserves a referenced peer letter without treating its words as verified human consent;
the claim grants no authority. Human exemption depends on the host binding above, not a caller
boolean, and applies both to `service` callers and to `app-grant` callers whose authenticated
`from.appId` matches `origin.application.applicationId` with `actor: 'human'` and
`assurance: 'application-attested'` (the built-in `stitchmux-terminal` binding remains restricted
to local `service` ingress).

# Audience and projections

`notification: conversation` is the default, including human input and peer coordination. Explicit
`owner` intent requires host permission in service requests (`ownerNotifications: true`). Existing
`msg owner` and configured external courier routes also produce explicit owner notices.

The Telegram mirror consumes rows in order. Suppression advances the cursor without a send or a
delivered claim; later eligible notices proceed. First activation starts at the present. Transient
failures hold the cursor; permanent failures skip the notice. Delivery/suppression logs identify the
message without its body. A lost Telegram response or crash before cursor persistence can duplicate
a notice: this sink is **not exactly-once**, because Telegram lacks recipient idempotency.

Snapshot/feed preserve `messageId`, structured `sender`/`target`, `origin`, `notification` and
`registrationGeneration`. Labels are display-only; `kind: chat` means received, not human-directed.
Sent/received copies retain the same identity; consumers correlate by ID, not text or timestamps.
The owner mirror reads only its destination ledger, never outbound copies.

The published `@stitchmux/client` package root (repository entrypoint `src/client.ts`) exports `LogRowSchema`, `LogPayloadSchema`, `LogFrameSchema`,
`LogMachineSchema`, `ChatPrincipalSchema`, `ChatTargetSchema` and inferred types. These are the same
definitions used by the runtime, extracted into `chat/feedSchema.ts` and `chat/identitySchema.ts`.
Their dependency graph is browser-safe and has no filesystem, process, CLI or runtime startup.
Use these schemas rather than copying consumer DTOs. Registration generation comes from a create
receipt or the public native snapshot/frame; `session.get` does not carry that field.

# Existing records

Absent persisted origin/audience is historical missing evidence. The reader projects fixed-size
unknown/quiet metadata per record without extra transcript scans, native calls or writeback.
Original bytes, order, IDs, accepted fingerprints, attachment/pin owners, operation keys and cursors
remain intact. Old pending input still delivers but gains no retrospective authorship or notification
eligibility. Current constructors write origin/audience. This is a storage-reading boundary, not a
second API/client. Malformed/unknown records retain their positions; history is not deleted or replayed.

# Verification

`test/message-audience.test.ts` covers suppression, failures, cursor resume, courier routes and
read-only history. Control-service tests verify bindings, registration and image ownership through
real local IPC with deterministic provider fixtures. These are not live provider/Telegram evidence.
`scripts/message-origin-acceptance.ts` runs an isolated real Codex image turn through service ingress,
restart/retry and exact native history. Explicit `--telegram` uses the existing sink for one labelled
owner notice after proving input suppression; production config and sessions are not changed.
