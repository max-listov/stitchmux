---
title: Rights of delegated executors and reversible sleep
description: Create-time authority, native policy evidence, idle CAS and continuation of the same identity.
type: architecture
status: active
created: 2026-10-15 08:00 +07:00
updated: 2026-12-20 22:35 +04:00
---

## Authority before the first prompt

`session.create.delegation` takes the exact parent target and registrationGeneration,
an immutable policy and an optional deadlineAt. Root rights are declared by the host through
`machine.json.delegationAuthorities`; the active parent must match in full. Children
inherit the parent's accepted grant and can only narrow the access, the canonical workspace
and the deadline. A prompt, display name, caller flags and the bypass state do not create authority.
An unknown parent, a widening of rights, full-access, TUI and an unsupported provider are refused
before reservation. Claude supports read-only; Codex — read-only and workspace-write.

The policy explicitly contains `readScope: host` and `network: false`. The workspace limits
writes; the contract does not promise read isolation inside the workspace. Read-only Claude has
only Read/Glob/Grep, with no shell, MCP, plugins, native children or inherited settings.
A PreToolUse hook refuses any other tool, including auto-allowed calls.
The owner waits for the native acknowledgement of the hooks and the absence of MCP before applied evidence.

Codex sets a native sandbox and approvalPolicy never, and disables MCP servers/plugins,
apps, web search and multi-agent. The owner checks the actual native sandbox of the response and
repeats sandboxPolicy, cwd and runtimeWorkspaceRoots on every turn/start.
Native runtimeWorkspaceRoots are set explicitly; cwd alone does not materialize them. The acknowledgement
checks the exact cwd and runtime roots, the network/tmp ban and the absence of external legacy writableRoots.
Legacy additional roots may be empty: this is a separate field of the native API, not runtime roots. A delegated Codex runs headless.
The code-mode helper is started beforehand by a native prewarm, before the ownership baseline;
a new process appearing after the baseline blocks sleep and does not go into a whitelist.

An accepted create request stores requestId, the raw request, the policy digest, the lineage and
the registration. An unchanged repeat returns the same child, even after the grant expires;
a changed repeat is refused. A cold resume checks the immutable policy again. The applied
receipt is published only after the native acknowledgement; a stale/dead runtime gives unavailable.
For a new delegated Claude the owner explicitly selects the published provider alias default,
if the caller did not choose a model, and checks it against the native catalog before admission.

`delegation.cancel` requires the exact parent/child registrations and an operationId. A durable stop
is recorded before waiting for the release, including a sleeping child and a caller abort during create.
The owner checks the stop/deadline before the first prompt, turn/start/queue push and in the resident loop.
Cancellation waits for its own PIDs with startTime to disappear and does not signal processes by name.
PID reuse does not widen the set of descendants. Unknown ownership gives pending/refusal.

## Parent outside the managed registry

`delegation.application.capabilities` shows only the bindings available to the current
service caller. `machine.json.applicationDelegationAuthorities` sets the exact application
binding (`applicationId/channelId/actor: agent/revision`), the maximum policy, leaseMs
(up to 60 seconds) and lifetimeMs (up to a day). The binding must also pass the ordinary
`messageApplications` caller/channel/actor admission. A separate applicationId for the agent
makes it possible to keep the human/composer binding narrow. The host setting is applied on restart.

The application's trusted backend calls `delegation.application.open` after checking an active
authenticated run and a real quote of human input in its own journal. These fields must
not come from model tool arguments. The request carries conversationId, runId,
sourceMessageRef, authorizationQuote and operationId. StitchMux stores them with the explicit assurance
`application-attested`: it trusts the declared service backend, and does not claim that it
verified someone else's journal itself or owns the native parent's process. Same-user IPC and the
authenticated caller of the node are the trust boundary; the application fields are not separate credentials.

The response contains parent.target.kind `application`, authorityId and generation. This is a lease
of authority, not a Session: the parent does not appear in the managed registry and does not get an executor.
Such a parent is passed to the ordinary `session.create.delegation`. The policy and the immutable deadline of the
child are limited by the host grant. A nested managed child inherits the same root authority;
service create/retry/cancel and the other lifecycle mutations require the original issuer
even with a managed direct parent. A managed mutation requires the exact direct parent registration.

`delegation.application.renew` requires expectedExpiresAt and a unique operationId;
the application extends the lease only while the original authenticated run is active.
`delegation.application.close` revokes the run on completion/cancellation. Renew cannot
resurrect a closed/expired authority or exceed the hard deadline. A private bounded journal
stores the fingerprint and the original receipt of each update: a changed repeat is refused,
an exact repeat does not extend the lease. Room for a close after the renew limit is reserved.

Close, expiry or loss of the binding stop new input/wake/launch and the resident execution
of all descendants through the existing owned lifecycle. A new authority of another run does not
revive the previous child; native history is kept. Application input is accepted through
`message.send` with the exact binding and the original sourceMessageRef/authorizationQuote.
Managed input requires the exact direct parent registration and the same active root authority.
Steering and native answers for application children are explicitly unavailable: their DTOs do not carry
the needed provenance; capabilities reflect this. The applied policy remains a separate native
acknowledgement: a lease/open/create receipt by itself does not prove a successful model turn.

## Idle proof and sleep

`session.idle` (`async idleProof`) returns the revision, runtime generation, run state, queue,
approvals, children, background and process identities. The sources are a fresh native snapshot or the live
tmux pane of the TUI, the durable message ledger/cursors/input, registry lineage, context operations,
the `readWaiting` state and the process tree. Future `notBefore` letters do not block sleep
(only due messages `isDue(msg, now)` and active `pickups` count). Missing/stale facts,
approvals, an active turn, a draft, open menus, children and undeclared background processes cause a refusal.

Process release support covers the interactive TUI and native sessions of `claude` and `codex`
(delegated and non-delegated; for non-delegated native sessions `registerRuntimeOwnership`
is registered when there is a `registrationGeneration`, and for `codex` `inspectNativeCodexInput` and
`clientTypingRecently` are additionally checked on the terminal pane; a pane that tmux does not
list or cannot capture is refused with `terminal-unavailable`, as in the TUI branch). The providers `opencode` and
`custom` keep `capabilities.sleep: false` and return `release: unsupported,
state: unchanged`. There are no other `release` values: a sleep that did not release the processes does not
get a receipt at all.

For interactive TUI sessions (`claude`, `codex`) `idleProof` checks exactly one pane in the
tmux session (refusal `auxiliary-panes` when additional windows are open), `inspectChatPane ===
'deliverable'`, `readTurnState.settled === true`, `resolveLiveState === 'idle'`, no
`readWaiting`, the 60-second `clientTypingRecently` window, no background-task indicator in the
Claude footer and a fail-closed classification of the process tree (`classifyTuiProcessTree`). Only
`panePid`, exactly one direct child process of the provider, the session's declared stdio MCP servers
(`loadDeclaredMcpSpecs` — `command` and `args` without secrets, including the launcher indirection
`bunx`/`npx`/`pnpx`/`uvx`) and `caffeinate` (macOS) are allowed. Any shells, `pgid` orphans and undeclared
processes are refused with `background-processes`.

`session.sleep` takes the exact target/registration, `operationId`, `revision` and an optional
`forcePolicy`. The lock hierarchy: `profile-policy.lock` → `admission.lock` (per-session) →
`registry.lock`. The decision under the locks reads its own snapshot of the process table: the caller's snapshot
(the auto-sleep pass takes it once for all candidates) serves only for selection, because by
the time of the decision it may be tens of seconds old, and a process started in the meantime would otherwise kill
the subsequent release; a changed tree gives `REVISION_CONFLICT`. For legacy TUI sessions an idempotent backfill of `registrationGeneration` is performed
in `healOnce` and `sleepSessionByName` (it does not touch `LaunchStamp`; a `LifecycleBlock` without
`generation` is symmetrically matched by `uuid`); `sleepSessionByName` first performs
`followFork`, while a direct `session.sleep` is refused with `REVISION_CONFLICT` if the Claude dialogue forked
before the `uuid` was re-read (in `healOnce` `followFork` itself takes `withNativeAdmission` and does not overtake
`sleepSession`). The profile policy (`evaluateSleepPolicy`) forbids sleep for `pinned: true`
(`PINNED_SESSION`), an unreadable or non-file `envFile` (`PROFILE_UNAVAILABLE`, including with
`minAwakePerProfile: 0`) and when the number of healthy live sessions of the same profile falls below
`idleSleep.minAwakePerProfile` (`MIN_AWAKE_PER_PROFILE`). The canonical key `sessionProfileKey`
distinguishes the login Claude uses by itself from a profile with a directory, isolates
`ownCredentials` into a separate `custom-auth` key by hash and normalizes `CODEX_HOME` by `realpath`.
Delegated sessions are not limited by `minAwakePerProfile` and do not count toward its quota.
The `--force` flag (`forcePolicy: true`) bypasses only the policy (`pinned`/`minAwakePerProfile`),
without cancelling the `idleProof` checks.

After `phase: requested` is written, the native owner closes its handles/provider, and for the TUI
`SIGTERM` is sent to the agent process (`_run` re-checks `sleepBlocksStart` before
`Bun.spawn` and right after the agent finishes, before `FAST_FAIL_MS` and `backoff`), if necessary
`killSession` is called and the confirmed `(pid, startTime)` are signalled, then `clearStatus` and
`forgetAgentPane`. The `processReleased` receipt is issued after an asynchronous confirmation that all
`(pid, startTime)` are gone. Heal, the supervisor and `restart --all` do not start sleeping sessions. Reading
`sleep.json` in the daemon's shared loops is isolated through `readSleepSafe` (one corrupted file does not
bring down the other sessions; a valid record from a replaced registration silently gives `null`, so that
frequent read loops do not spam warnings, and archived and running sessions in `showsAsSleeping`,
`ControlPublisher` and `deliverPending` do not read `sleep.json`), while the strict `readSleep` on all mutation
paths refuses fail-first on a corrupted journal or an identity mismatch. `rm` (`removeRegisteredSession`) erases all registration journals under `(name, uuid)` through
`clearRemovedRegistrationState` (`sleep.json`, `wake-operations.json`, `selection.json`,
`context.json`, `message-receipts.json`, `steering.json`, `mcp-overlay.json`); the paths of a new
registration, a `uuid` re-pin and a `registrationGeneration` backfill
(`appendSession`, `updateSessionUuid`, `promotePendingSession`, `recoverPromotionsUnlocked`,
`ensureRegistrationGeneration`, `backfillRegistrationGenerations`) delete valid journals with the
previous `registrationGeneration` (`clearStaleRegistrationState`, before the new row is written to the registry
and with a `statStamp` check before `unlinkSync` through `removePrivateJsonIf`), without touching corrupted
files, mismatches within the same generation and the state of the current registration. On a rename
(`renameRegisteredSession`) the non-lock leftovers of the previous deleted registration in the target directory
`newRoot` are cleaned up and the renamed session's files from `oldRoot` always win.
If the state of a previous registration is already on disk, `reconcileSleepRecord` (in `healOnce` —
a quick generation check through the `statStamp` cache of `readPrivateJsonGeneration`, `sleepSession`,
`wakeSessionByName`), `clearStaleRegistrationStateIfActive` (in `acceptControlMessage`),
`clearStaleSleepStateIfActive` (in `wakeSession`, `cancelDelegation`) and `seedNativeSelection` (for
`selection.json`) remove it once under `withNativeAdmission` after checking against the current registry
row, not allowing a stale snapshot to delete the state of a new registration. The conversation and the native
history remain.

`session.sleep-idle` (`idleAfterMinutes`, `dryRun`) is the same pass as auto-sleep, on request
(`sleepIdleSessions`, `src/session/sleep/autoSleep.ts`): it returns a receipt for each
session considered — `slept`, `would-sleep`, `skipped` (pinned, busy, the last awake one
in the profile, blocked, idleness cannot be measured), `refused` or `not-attempted` (not reached within the 22 s
budget of the call) — with a code from the refusal table. `dryRun` passes the candidates through `previewSleep`
in the same order and counts those it has already "put to sleep" as sleeping, writing nothing.

Optional auto-sleep (`machine.json.idleSleep`, `enabled: false` by default) runs in the
daemon loop once per `checkIntervalSeconds`, takes the anchor `computeIdleAnchorMs` (the maximum of
`lastActivityMs`, `transcriptMtimeMs`, `startedAtMs`, `awakeAtMs`, `paneWorkingMs`, `lifecycleTs`,
`clientActivityMs`; fail-closed when all are `null`) and puts candidates to sleep from the oldest to the freshest, with
`minAwakePerProfile` recalculated after each session.

## Wake and idempotency

`session.wake`, `stitchmux wake`, `stitchmux start`, `stitchmux attach`, Enter in the TUI and a due letter in
`deliverPending` wake the previous registered/native context with the same `uuid`. Wake waits for the release
outside the admission lock: the native resume uses this same lock for selection. The phases
`requested → sleeping → waking → awake` are durable; `reconcileSleepRecord` at startup and in the `healOnce` loop
moves a `requested` whose processes are already gone to `sleeping` (with a `clearStatus`/
`forgetAgentPane` cleanup), rolls a stale (`> 30 s`) TUI `requested` with a live pane back to
`awake`, and a stale `waking` without tmux back to `sleeping`. The wake proof
checks a fresh `(pid, startTime)` pair (protection from PID reuse), and for the TUI — a live child
provider and a rendered screen (`scan.ready || scan.atPrompt !== null` on the text with ANSI stripped)
with a `waking → sleeping` rollback and fail-fast on a `LifecycleBlock` or a tmux crash.

The `wake-operations.json` journal is limited to 256 entries and, when full, evicts first the
unfinished (`result: null`) entries of past sleep cycles, then the oldest completed entries
of past cycles (FIFO), preventing a permanent `WAKE_CAPACITY`. An old completed wake returns
its receipt, a pending wake does not wake the next sleep.

Delivery of a letter into a live TUI pane goes under the same `admission.lock` under which the sleep decision
writes `requested`: while the sleep phase is not `awake` (`requested`, `sleeping`, `waking`), the letter
is held with the kind `sleeping` and goes out exactly once after the wake. A successful Enter leaves,
under this lock, a `pane-submission.json` mark (`src/chat/paneSubmission.ts`); the TUI `idleProof`
refuses `queued-input` while it is younger than `SETTLE_MS` (6 s) — this is the window between Enter and the first
sign of a turn, when the pane still looks free and Claude has no confirmation from the transcript.

In `deliverPending` sleeping sessions are checked by the pure `pickPendingDelivery` without mutating cursors:
future `notBefore`, `acked`, `archived`, `chatEnabled: false`, `blocked`, `delegationStopped`,
rate-limit and unsupported providers do not cause a wake. An active wake is coordinated
single-flight with exponential backoff and an honest `writeChatHold`. For sleeping TUI sessions
`message.send` accepts the letter into the ledger without a 409 `SESSION_SLEEPING`, so that `deliverPending`
wakes it on time. Wake uses one deadline from the start of the call: in the control plane
(`session.wake`, `session.start`, native `message.send`) — up to 25 seconds within the remainder of the operation's
deadline (a slow cold start returns `WAKE_PENDING` with the current stage and the wait time),
and for the CLI (`wake`, `start`, `attach`, restart-worker, TUI attach) and the background delivery
`wakeDelivery` — `WAKE_READY_BUDGET_MS` (90 seconds; a remote CLI forward of `wake`/`start` gives
`WAKE_COMMAND_TIMEOUT_MS` = 120 seconds). If the record was rolled back from `waking` during the wait or
the host of the native/TUI session exited before readiness, wake is refused with `WAKE_FAILED`. Cancel and
the deadline refuse a subsequent wake. The operations `session.idle`, `session.sleep`, `session.wake` and
`session.pin` are available through HTTP, CLI, MCP and peer forwarding (`FORWARDED_OPERATIONS`). Reading and
conducting a conversation are forwarded in the same way: `transcript.read`, `transcript.image`, `session.get`, `message.send`,
`native.read`, `native.respond`, `terminal.prompt`, `terminal.respond`, the choice of model and mode,
compaction, fork and rewind. `attachment.*` and the `/control-events/*` streams are not forwarded: they work
only with the sessions of their own machine.

## Published bytes

A release contains the client archive `@stitchmux/client` and `stitchmux-X.Y.Z.tgz` — a deterministic
`git archive` of the exact release commit with the native source. CI uploads both before publishing the draft.
The source archive makes it possible to verify that the implementation is included together with the public contract.

## Creation and inference

`session.create` accepts `initialization: "allow-inference" | "no-inference"`.
Omission permits the established initialization behavior. `runtime.list` publishes each mode's
`capabilities.creation`: `noInference`, `inference`, and a stable `reason`.
A caller requiring zero model requests must explicitly request `no-inference`; a false capability
produces HTTP409 `NO_INFERENCE_CREATE_UNSUPPORTED` before workspace/config/model discovery,
receipt reservation or provider startup. Retrying an older completed request with this requirement
also refuses; an earlier model effect is never relabelled as inference-free. This refusal creates
no executor, native identity, pending registration or resumable context.

Claude native offers `noInference: true`, `inference: "deferred"`, reason
`delegated-input-only`, and requirements `delegation` / `explicit-model`. Its immutable read-only
delegation disables inherited hooks, plugins, MCP servers and agent creation. The provider starts
with an empty streaming input queue; no readiness prompt is submitted. The caller must supply
`modelSelection` with provider `claude` and a catalog key other than `default`. The actual runtime
catalog must verify that key before admission succeeds. Missing requirements return HTTP 409
`NO_INFERENCE_CREATE_REQUIREMENTS` before workspace or provider discovery.

The initialization requirement is persisted in the canonical receipt and session, including cold
restart. Ordinary create (omitted or `allow-inference`) has a different fingerprint from
`no-inference`: replaying one as the other returns `IDEMPOTENCY_CONFLICT`. A retry with the original
request keeps the exact registration, native conversation, delegation and model. An empty Claude
conversation can sleep before its first input and wake with the same pinned session ID; once input
persists native history, subsequent wakes resume that history. Input remains separately authorized
and can perform inference on the selected model. This guarantee concerns model requests, not all
provider metadata or account traffic.

Codex app-server advertises deferred inference with reason `native-rollout-requires-bootstrap`. The bootstrap only materializes metadata. A fresh thread
is read with its empty history and admitted only after the exact durable rollout metadata is
readable. A provider unable to persist an empty thread fails admission. The first authorized
message starts the first turn, with the selection in force at delivery.

Antigravity native supports read-only managed-child delegation (`policy.access === 'read-only'`)
and `noInference: true` (`inference: "deferred"`, reason `delegated-input-only`) **only when the
host passes `probeHostProcessSandbox`**. Without a working OS sandbox (`bwrap` on Linux or
`sandbox-exec` Seatbelt on macOS), `runtime.list` advertises `delegation: false` and
`creation.noInference: false` and `session.create` fails closed before registration. A delegated
Antigravity child starts inside an OS `workspace-readonly` sandbox with `--include-default-customizations=false`,
`mcpServers: []`, and `permissionRequestDelivery: 'all'` so every ACP permission request is
automatically denied by the owner; its interactive controls (`approval`, `permissionModes`,
`input`, `turnSteering`) are published as `false` and refused on both control API and mailbox paths.

Interactive Claude, OpenCode and custom runtimes report `inference: "not-guaranteed"`, reason
`provider-initialization-not-certified`. These unsupported modes return HTTP 409
`NO_INFERENCE_CREATE_UNSUPPORTED` before workspace/config/model discovery, receipt reservation,
registration or provider startup. Capabilities describe the execution mode; host availability is
reported separately.

Delegation and application leases still guard ordinary create and input. No-inference refusal does
not authorize input, bypass policy, create a fake parent or change provider/account settings.
