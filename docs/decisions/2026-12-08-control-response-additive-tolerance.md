---
title: Control response schemas strip unknown additive keys; request inputs and disk stores stay strict
description: Clients parse control responses, event streams, and resident frames with Zod strip semantics so additive daemon fields never break N-1 consumers, while daemon-enforced request inputs and security disk records remain strict.
type: decision
status: active
created: 2026-12-08 13:30 +04:00
updated: 2026-12-08 19:40 +04:00
---

# Decision

Every wire-output, stream-item, and standalone client-frame schema across `controlContract`,
`controlHostContract`, `controlEventsContract`, `ControlNativeStreamFrameSchema`,
`ExternalStatusFrameSchema`, `ExternalStatusRenewalSchema`, and `LogFrameSchema` uses Zod's
default stripping `z.object(...)` semantics (no `.strict()` / `z.strictObject(...)`).

- **Wire responses and stream frames tolerate additive daemon fields.** When a daemon at release `N`
  adds a new field to a response or stream frame, a consumer bundled with `@stitchmux/client` at
  release `N-1` strips the unrecognized key instead of throwing `unrecognized_keys`, while still
  enforcing every known field's type, bounds, literal, enum, and `.refine()` / `.superRefine()`
  invariants.
- **Request inputs stay `.strict()` (enforced by the daemon on ingress).** Every request input
  schema across all three contracts rejects unknown caller keys fail-closed on the daemon (`400
  VALIDATION_ERROR` with `unrecognized_keys`) so typos or unsupported flags never silently disappear
  on writes. `@stitchmux/client` exports those same `.strict()` schemas for typing and optional
  caller-side validation (`createClient` validates wire responses and forwards request payloads to
  the daemon).
- **Security and trust disk stores stay `.strict()`.** Persisted stores (`grants.json`,
  `grant-requests.json`, `create-requests.json`, `message-receipts.json`, `selection.json`,
  `application-authorities/<id>.json`, `machine.json` recipes and grants, `attachments.json`,
  steering journals, and sleep records) use strict record schemas separated from wire-output schemas
  via shared field definitions (zero field duplication).
- **Shared input/output sub-schemas are split cleanly.** Shapes that appear in both requests and
  responses (such as `ManagedPeer`, `SessionResourceLimits`, `NativeTurnOptions`, `ModelSelection`,
  `DelegatedPolicy`, `AttachmentReference`, `ExternalContentTarget`, `ApplicationBinding`,
  `ApplicationParent`, `DelegationParent`, and `GrantMessageOriginInput`) expose a `.strict()`
  input/record schema and a stripping output variant built from the same field definitions.
- **Breaking-change discipline remains mandatory.** Changes that break an older client even with
  stripping — removing or renaming a field, changing a field type, narrowing or widening a closed
  response enum read by existing consumers, changing sandbox/runtime environment semantics, or
  emitting a new field that older strict clients (`<= 0.106.x`) reject — require a minor release
  with `### ⚠️ Breaking changes` and an explicit `**Who must act:**` notice in `CHANGELOG.md`.

# Why

The daemon auto-updates independently of applications that embed `@stitchmux/client`. Keeping
`.strict()` on response schemas meant any additive field emitted by an auto-updated daemon (such as
`sessionEnvironment` on `AppGrantPublic` in `0.106.0`) broke every `N-1` client on the next call,
even when the client had no need to read the new field.

This refines [2026-11-27-monitoring-snapshot-read-tolerance.md](2026-11-27-monitoring-snapshot-read-tolerance.md)
and clarifies `CLAUDE.md` ("One current control contract; no compatibility branches"): keeping one
unversioned contract with no legacy endpoints, aliases, or fallback dispatch branches is orthogonal
to letting response schemas strip unrecognized additive fields. Stripping adds zero compatibility branches, keeps one schema vocabulary, and preserves identical
output JSON Schema shapes (`z.toJSONSchema(schema)` / `{ io: 'output' }`, while `{ io: 'input' }`
omits `additionalProperties: false` on stripping objects).

# Consequences

- `test/control-response-forward-compat.test.ts` fails if any `.strict()` object schema enters any
  output, stream item, or standalone client frame across all three contracts, or if any request
  input or security disk-storage schema loses `.strict()`.
- Owner-written runtime projections on disk (`content.json`, `external-status.json`) share their
  wire projection types without weakening security/trust stores; their producer-side writes remain
  type-checked against the exact projection contract.
- `@stitchmux/client` `0.107.0` is the baseline from which additive daemon response fields are
  non-breaking for `N-1` clients; consumers still pinned to `<= 0.106.x` have strict response
  schemas and must upgrade when a daemon release introduces new response fields (such as
  `deliveryHold`).
