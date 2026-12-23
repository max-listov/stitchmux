---
title: Controlled hold and delivery fixture
description: An isolated check of native owner delivery through the production control contract without an external model.
status: active
created: 2026-09-27 19:21 +07:00
updated: 2026-09-27 20:42 +07:00
type: architecture
---

# Fixture boundary

`test/controlled-delivery.test.ts` uses a real Unix control server/client,
authentication of the fixture's own session, admission, the ledger, daemon delivery,
the Codex owner, the mailbox, the operation journal, the monitoring publisher and `ContentProducer`.
Provider events go through `observeCodexContent`, then the coalescing writer with the notice file;
the initial content flush precedes the live status. The menu is drawn in a separate
tmux server. Only the external Codex provider is replaced, by an explicit RPC/events simulator;
a real model, an account and the Desktop App Server are not called.

The test does not write a hold, cursor, ack or operation receipt by hand. Production
code creates them after genuinely reading the pane and handling the provider response. This scenario tests
StitchMux, not the behaviour of a real provider or the readiness of a particular consumer UI.

A native menu hold is published as `kind: other` with the menu reason in `text`. At the hold stage
`state: uncertain`, `turnId: null`: the mailbox already exists, the provider turn has not started yet.
After the menu is dismissed — `admitted`, then `completed`, `hold: null`, one unchanged turn ID.
A `resumed` event is not required to clear the message hold, and is not faked.

# Automatic run

From a source checkout:

```sh
bun test --timeout 20000 test/controlled-delivery.test.ts
```

The last JSON line contains the message ID, the registration generation, the stage receipts,
their timestamps, the native content of both stages, `provider: simulated` and the number of provider starts.
`native.read` on held returns an empty live frame with sequence 0, on completed — the assistant
and terminal records for the same turn. The held cursor reads exactly these two new records, a repeat of the completed
cursor — an empty delta. Negative controls are checked: an unknown message ID
has no evidence, another thread's ID is rejected; the menu allows zero starts even after a
repeated delivery pass; a repeat of an accepted message ID does not create a second turn.

# Controlled consumer check

1. Start the fixture from a source checkout:

```sh
STITCHMUX_HELD_FIXTURE_INTERACTIVE=1 bun test --timeout 650000 test/controlled-delivery.test.ts
```

At `held` it prints the `manifest` path of a temporary `consumer.json` and waits for Enter,
refreshing owner liveness, the hold and the session snapshot. Each pause is limited to five minutes.
The variable is read only by the test, not by the runtime: there is no production toggle.

2. In another terminal, read the live contract, substituting the printed manifest:

```sh
bun test/fixtures/readControlledDelivery.ts /tmp/<fixture>/consumer.json
```

The manifest contains the `createControlClient` parameters and the exact `message.operation` input.
It has mode `0600`, lives in an isolated temporary directory and contains the credential
of the fixture's own session only. Do not publish the file or the credential; the reader's stdout
shows only the session snapshot, the operation evidence and the native content.

A consumer test adapter may use the same manifest and the existing control client.
The connection is made in the consumer's test configuration, without replacing the production endpoint.
Check the list and the open conversation against the held evidence of one exact message ID.

3. Press Enter in the fixture's terminal.

It dismisses the fixture menu, performs a real owner delivery and stops at `completed`.
A repeated read must show the same message ID, a non-zero turn ID and `hold: null`.
In the consumer, check that the update arrives without a reload. This UI step is performed and recorded by the consumer itself;
a green owner test is not evidence of UI or voice delivery.

4. Press Enter a second time.

The fixture checks idempotency and closes its clients, servers, tmux and temporary directory.
A handled SIGINT/SIGTERM and a wait timeout also go through cleanup. SIGKILL cannot be worked around.
The user's daemon and the user's sessions are not restarted.
