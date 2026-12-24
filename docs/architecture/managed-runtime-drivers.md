---
title: Managed runtime drivers
description: Capability-aware native session supervision with exact continuation and bounded control projection.
type: architecture
status: active
created: 2026-08-30
updated: 2026-12-17 12:27 +04:00
---

# Managed runtime drivers

The managed registry owns a session's address, workspace, registration generation and UUID.
A driver owns its protocol and continuation evidence. Codex uses its native UUID; OpenCode keeps
its `ses_…` identifier separately; Antigravity keeps its ACP session UUID separately. Runtime
identity is not an inference provider or a model.

## Ownership and state

The existing create journal and pending-registration transaction are the only admission ledger.
Admission is reserved before a native create. A durable intent prevents repeating a create or
prompt with an uncertain response. Reconciliation must find the exact registration/native request;
absence or ambiguity fails closed, never creates a replacement conversation.

The supervisor owns only children it launches. An owned OpenCode server binds authenticated
loopback on an ephemeral port. Its credential exists in process memory/environment, not argv,
receipts or projections. No endpoint or executable is accepted from a control caller. The server's
native store remains authoritative; StitchMux does not import that store into a second transcript DB.

`reserved → starting → ready → working → waiting-input/approval → terminal` describes admission
and turns. Disconnection changes availability, not the last terminal outcome. Only native terminal
evidence correlated with an admitted input completes it. Restart reuses the same native identity;
archived registrations are excluded from healing and retain their history.

## Session shutdown and Claude diagnostics

Before closing a tmux pane or a direct supervisor, StitchMux records its descendants and confirms
their ancestry while the owner is still alive. A monitor can start a separate process group and
become a child of the system's init process when the terminal closes. The shutdown path checks
each recorded process instance again before sending TERM and before escalating to KILL. It
excludes the restart caller and its control path. A matching log path alone never establishes
ownership. If the original pane leader takes time to close, its group has the usual grace period.

`stitchmux doctor --json` reports Claude diagnostics under `claudeTemporary`. Each live session
has a `registeredId` and a `conversationId`. The latter comes from a unique matching Claude profile
record for a live PID and its process start time. It is `null` when the evidence is missing or
ambiguous. Background tasks can keep writing under an earlier ID.

The folder inventory lists task and scratchpad paths by disk usage in KiB. `openBySessions`
lists managed Claude sessions with observed open files. An empty list means no such open files
were observed. An incomplete read leaves unverified values `null` and reports the cause in
`problems`. Other applications may still need those files. Doctor only reports the folders.

## Capability boundary

Claude has two execution modes. The default keeps its interactive provider and truthful pane-based
capabilities; an opt-in native mode drives the same installed binary through the published agent SDK
and reports the structured surface the other native runtimes report. Codex uses App Server through
`stitchkit/agent-executor/codex` (`createCodexDriver` over `unix-listen` and `unix-connect`
transports for owned sessions, steering, context controls, external turn observation, model catalog
reads and plan limits). A Desktop delivery checks the exact thread and its idle status, then calls
`CodexControlClient.startThreadTurn` with the ledger message ID on the same control connection.
Owned delivery uses `findCodexTurnByClientId` to recover the native turn ID after a lost reply.
OpenCode uses the native SDK/API and SSE. A custom driver composes a published optional harness;
it does not implement an inference loop, tool scheduler, product prompts or credential routing.
Capabilities are explicit per driver. An unavailable driver or unsupported operation is rejected
before registry mutation. Cross-machine transport dispatches the same typed control operations.
Custom ships in the installed CLI and is configured only when the execution host defines a Custom
launch recipe. So `custom` reporting `unavailable` in `runtime.list` means this host has no recipe,
never that the runtime is missing or unreleased — the two states read alike from outside and are
told apart only here. The composed harness version lives in the manifest, not in this prose.

Prepared native projections are bounded in bytes, events and requests, leased by observation time
and tied to producer liveness. Native identifiers, selected model/provider and runtime version are
evidence; launch secrets and raw provider error payloads are not public metadata (failed turns
publish only a bounded, secret-redacted `NativeTurnError` `{ code, message }`, capped at 1024 UTF-8
bytes, on `turn.error` and the `terminal` record). Exact generation and
request identity gate approval/input responses. A stale response must not resolve a new request.

## Public use and limits

`client['runtime.list']({})` / declared-service `runtime.list` returns runtime availability and capabilities.
`configured` means an owner binary is configured, not that its account or every model is ready;
admission checks the actual native version and protocol. Provider binary updates applied via
`profile.setProviderBin` take effect immediately across `runtime.list`, `session.create`,
lifecycle/message/fork/selection operations, and `models.read` (via `effectiveMachineConfig` and
generational `HostCatalogCache` invalidation) without restarting the daemon. `create({ runtime: "opencode",
requestId, name, workspace, modelSelection?: { provider, model } })` uses the same create/message/native/
respond/interrupt/wait/archive methods as Codex. When `modelSelection` is omitted on OpenCode creation,
`admitOpenCode` reads OpenCode's configured default model from `GET /config` (`model`, falling back to
`agent[default_agent].model`, splitting on the first `/` so multi-slash model IDs stay intact), pins it
on `POST /session` and in `selection.json`, and refuses explicitly if neither the native session nor
OpenCode config defines a model. `models({ runtime: "opencode" })` discovers configured native
providers before a chat. Session-scoped model reads use that exact writer's prepared catalog.

OpenCode requires `1.18.20` through `2.x`. The two majors serve different HTTP APIs, and the driver is
written once: 1.x answers through the pinned `@opencode-ai/sdk` client, 2.x (`opencode serve`, the
`/api/*` surface) through the protocol adapter in `src/agent/opencode/v2/`, which implements the SDK
operations the driver calls and returns the same message/part/event records (`protocol.ts`).
`startOpenCodeServer` picks the client from the probed binary version (`openCodeProtocol`). What the
adapter maps, because 2.x leaves it implicit:

- A 2.x turn is stored as entries — `user`, one `assistant` per model step, `idle` with the execution
  outcome — and its assistant entries do not name their user message. The adapter derives `parentID`
  from the turn order (reading older entries past the requested window when the oldest one is not a
  user message) and keeps it, with the current turn per session, in `OpenCodeV2State` for the life of
  the server, so a reconnected stream continues a turn opened earlier.
- A turn ends on a step with a final `finish` (`stop`, `length`, `content-filter`), exactly as in 1.x;
  a step's own error does not end it (2.x may retry within the execution). When the execution ends
  without such a step (`failed`, `interrupted`, or a non-final last step), its `idle` entry
  (`session.execution.*` event `evt_X` ↔ entry `msg_X`) becomes the turn's single terminal record.
- The session holds the model and agent: `promptAsync` switches them (`POST …/model`, `…/agent`)
  only when they differ, then posts the prompt with the turn's message id, which OpenCode
  deduplicates — a lost response is reconciled, never a second turn.
- Permissions (`permission.asked`, `Permission.Request`) map to the 1.x request shape; forms
  (`form.created`) map to questions — the first three visible fields, an option label answered as
  that option's value — and both are answered on their session's route.
- Readiness waits for the plugin set: 2.x answers `/api/info` before loading its plugins, and until
  then its model catalog and default model are a provisional subset (on 2.4.5: 431 of 455 models and a
  built-in default instead of the configured model, for about half a second). The plugin list is never
  empty once loaded, so an empty `GET /api/plugin` is "not ready yet".
- A failed OpenCode turn (either version) carries its cause on `turn.error` and the `terminal`
  record (`src/agent/opencode/turnError.ts`): `<native error name>: <first line of its message>`,
  redacted, with the code read from the error — an authentication error or HTTP 401/403 is
  `auth_required`, HTTP 429 or a retry delay is `rate_limit`, anything else (for example 2.x
  `provider.transport` when the model's provider is unreachable) is `runtime_error`.
- The 2.x shell tool is `shell` (1.x `bash`); `openCodeToolObservation` reads the exit status of
  either.
- Policy sessions need the agent's prompt from the native agent inventory; 2.x `GET /api/agent` does
  not return it, so an application policy on 2.x refuses as `native-agent-source-mismatch`.

`src/agent/opencode/version.ts` parses `1.19.6`, `v1.19.6`, and `opencode v2.4.5` forms with a
file-stamp cache of successful probes only. For an unsupported version (older than `1.18.20`, or
`3.x` and later), `preflightOpenCode`,
`profile.setProviderBin` (`PRECONDITION_FAILED`), `model.list` (`UNSUPPORTED`), and
`session.create` (`UNSUPPORTED` before mutating `create-requests.json`) return the exact path-free
version refusal (with transient execution/timeout failures mapped to retryable `UNAVAILABLE`),
`runtime.list` reports the closed code `runtime-version-unsupported` (or
`runtime-version-probe-failed`), and `host.doctor` reports `supported: false`, parsed `version`,
and `version-unsupported` with the configured binary path for host repair diagnostics.
Configure/install `opencodeBin` on the execution host and authenticate using OpenCode itself.
Provider login stays host-owned unless an authorized caller supplies a per-session `environment`
overlay.

For Codex CLI terminal panes (`src/agent/codex/pane.ts`), empty composer detection handles both the
legacy `›` prompt marker and the Codex CLI `0.174.0` `»` marker framed by horizontal rules (`─`),
plus footer lines that omit the `% context left` suffix, so echoed prior user turns (`› …`) never
falsely hold delivery as `input-busy`.
For Codex reasoning-effort selection, `openOwnedThread` forwards `config.model_reasoning_effort` in
`prepareThread` (using `currentSelection`, `fork.source.selection`, or `modelSelection.effort` by
object presence, and resolving the selected OpenAI model's advertised `defaultReasoningEffort` on
initial admission whenever an explicit `modelSelection` omits `effort`, or falling back to a
compatible effort on resume when host `config.toml` sets an unsupported effort),
`OwnedCodexConnection.admit` seeds `selection.json` from that requested or resolved model-default
effort rather than host `thread/start` defaults (so subsequent `message.send` calls without
`options` carry the model's effort explicitly rather than `null` or host `config.toml`),
`prepareManagedCodexTurn` preserves preset efforts without falling back to host `context.reasoningEffort`
when explicit selection omits `effort`, and `session.fork` preserves source `effort` in the forked
session's `modelSelection`.
A failed owned Codex turn carries its cause on `turn.error`, the `terminal` native item and the
`terminal` content record (`src/agent/codex/turnError.ts`). The cause is the `error` App Server puts
on the `turn/completed` turn: its message, first line only and redacted, with the code read from
`codexErrorInfo`:
- `usageLimitExceeded`, `rateLimitExceeded`, a budget or spend limit, or HTTP 429 is `rate_limit`;
- `unauthorized` or HTTP 401/403 is `auth_required`;
- anything else, a sandbox error among them, is `runtime_error`.
A failed turn without an error says `Turn failed`. Completed and interrupted turns carry none,
even when Codex attaches one to an interruption.
When `opencodeBin` or `codexBin` is not set in `machine.json`, it is resolved from PATH and then
from the usual install locations (`~/.bun/bin`, `~/.local/bin`, `~/.opencode/bin`,
`/opt/homebrew/bin`, `/usr/local/bin`), so a caller started with a minimal PATH — a launchd job, a
non-login shell — sees the same machine as the daemon.
CLI creation is `stitchmux new agent-a ~/code/demo --agent opencode`; native input and history use the
control service, not an invented terminal composer. OpenCode does not accept Codex launch recipes or
caller flags. Claude exposes its existing interactive lifecycle, not native model/request parity.

HTTP non-image JSON reads are capped at 2 MiB and each non-image SSE frame at 256 KiB;
`boundedOpenCodeFetch` sets `timeout: false` so Bun's implicit request timeout does not terminate
quiet long-lived SSE streams while explicit caller `AbortSignal` timeouts remain enforced. Under `workspace-strict` sandboxing, `startOpenCodeServer` (including ephemeral
`validateOpenCodeSelection` preflight probes) creates a private per-session home under
`DATA_DIR/sandbox-opencode/<uuid>/{data,cache,config,state}/opencode` (`0o700`, durable across
process restarts — `stop`/`start`/`restart`, and ready for future `sleep`/`wake`, noting
`session.sleep` is currently supported on `codex`, `claude`, and `antigravity` — removed on
`session.remove`, failed `session.create`, and preflight completion), overrides `HOME` and
`XDG_{DATA,CACHE,CONFIG,STATE}_HOME` to that root via `ProcessSandboxSpec.homeDir` and
`writableDirs`, strips `OPENCODE_DATA_DIR`/`OPENCODE_CONFIG`/`OPENCODE_CONFIG_DIR`, mounts
`/etc/opencode` read-only when present on the host, denies the host's shared OpenCode XDG and
explicit `OPENCODE_*` / `opencodeDataDir` paths in `extraDenyPaths` (never `$HOME/.opencode`,
keeping `$HOME/.opencode/bin/opencode` executable), and preserves loopback reachability to
`127.0.0.1`. Because each sandboxed OpenCode session owns an isolated `opencode.db`,
`runtimeCapabilities(session).fork` is `false` and `session.fork` fails closed with `UNSUPPORTED`
for sandboxed OpenCode sessions. On Linux `bwrap`, sibling session directories are unmounted (both read and write
isolated); on macOS Seatbelt, writes and host OpenCode XDG reads are denied while sibling directory
isolation follows Seatbelt's default-allow-read model. Cold observer `open()` reads use a 15 s budget
(`OPENCODE_OPEN_READ_TIMEOUT_MS`); observer failures and SSE transport errors (`onSseError`) record
step-attributed diagnostics and publish bounded `observer-timeout:<step>` / `observer-failed:<step>`
reasons in `status.json` and `native.read`. OpenCode echoes
input images inline; a bounded lexical pass elides only native PNG/JPEG data-URL payloads before
JSON allocation (8 MiB per image, 16 MiB aggregate encoded images). Other fields keep their original
ceilings. Startup reconciles the most recent message and its exact parent, not lifetime history.
Admission buffering is 128 events/512 KiB, status projection 128 items/128 KiB, pending requests 16.
Content/history have separate [bounded current contracts](native-content-and-turn-controls.md).
Question responses preserve native option labels, multiplicity and exact question/request IDs.
The native process owns its full transcript; the control feed carries bounded, secret-redacted
tool summaries, locations, inputs and outputs (`ToolObservationSchema`, capped at 2 KiB each for
`input` and `output` so records remain safely inside the 32 KiB / 64 KiB native stream ceilings)
while still omitting raw private reasoning text and raw provider error payloads (publishing only a
bounded, secret-redacted `NativeTurnError` on failed turns and `terminal` records). Last private native
diagnostics are bounded owner-only files under `native-diagnostics/`, not streamed metadata or
stderr mirrors.

A cursor intent is durable before dispatch. Recovery may materialize a missing queued mailbox only
when no unresolved old native receipt exists. Corrupt state and uncertain native admission hold;
neither prompts nor approval/input responses are replayed automatically. Daemon restart does not
stop the provider child. Provider restart changes observation generation, not managed/native IDs.

**Session host split (`src/session/hostKind.ts`):** `usesDirectSessionHost(m, session)` routes
headless native sessions (`hasNoComposer`: `claude --runtime native`, `antigravity`, `opencode`,
`custom`) and delegated native `codex --runtime app-server` sessions (`delegation !== undefined`)
through `DirectSessionHost` (`startDirectSupervisor`), decoupling them from `tmux` even on hosts
where `tmuxBin` is configured. Interactive TUI sessions and non-delegated `codex app-server`
sessions (which attach an interactive `codex resume --remote` terminal client) run in `tmux` when
configured, and fall back to headless `DirectSessionHost` in `--plugin-mode` or when `tmuxBin` is
unset. Every dual-host inventory, sleep/wake, steering, and CLI/TUI path reads both hosts and
reports `tmux: null` for direct-hosted sessions while supporting live pre-existing tmux sessions
until their next restart.

`scripts/opencode-runtime-e2e.ts` runs an isolated real daemon and provider sessions, exercises native
tools/approval/input, exact retries, busy/defer, interrupt, cross-runtime chat, daemon restart and
provider resume. It requires existing native account access; it does not install credentials or
modify a production registration. `scripts/custom-managed-acceptance.ts` runs the built Custom
entrypoint through the same public service with existing operator-owned credentials and private
fixtures. Its optional coexistence, coding and resident lanes report independent outcomes.

## Antigravity ACP runtime

`src/agent/antigravity/` implements the fifth managed runtime (`runtime: 'antigravity'`,
`mode: 'native'`) on top of `stitchkit/agent-executor/acp` (`agy acp --stdio`, adding `--sandbox`
for sandbox-isolated sessions, delegated read-only children and ephemeral host catalog probes).
StitchMux already supervises one isolated owner process per session through `DirectSessionHost`, so
`--process-per-session` is deliberately omitted: it spawned a redundant front-router plus worker
pair per session and introduced multi-second `session/new` stalls. StitchMux does not duplicate
ACP v1 JSON-RPC framing or delta classification.

- **Preflight and availability (`preflight.ts`):** `antigravityBin` (auto-detected by checking
  `~/.local/bin/agy` and `~/.gemini/bin/agy` before `PATH` so a native user install wins over an
  older wrapper, or pinned in `machine.json`), minimum version `1.5.14` (`1.5.18` for named
  profiles), and cached host auth state under `antigravityDataDir` (default
  `~/.gemini/antigravity-cli`) are checked asynchronously and fail-closed without triggering
  interactive OAuth. `readAntigravityVersion` uses the bounded async process helper with in-flight
  deduplication and caches only positive version probes by `(executable, mtimeMs:size)` in both
  memory and a private disk cache (`CACHE_DIR/antigravity-version-cache.json`, mode `0o600`,
  bounded to 32 entries) so freshly spawned owner/bootstrap processes reuse the verified version
  without re-running `agy --version`; a transient timeout or launch failure is never cached and
  reports `runtime-version-probe-failed` separately from `runtime-version-unsupported` (`< 1.5.14`),
  with the resolved executable path in diagnostics. Session creation runs `preflightAntigravity`
  once per create rather than repeating it across provider, bootstrap and process-entry layers.
- **Named Antigravity profiles (`namedProfiles.ts`, `antigravityProfileSchema.ts`):** Hosts declare
  additional profiles in `machine.json` under `antigravityProfiles` (`<name> -> { dataDir }`),
  alongside the reserved `default` profile (`antigravityDataDir`). Named profiles require
  `agy >= 1.5.18`, pass `--app_data_dir <relName>` (plus `--gemini_dir <parent>` when outside
  `~/.gemini`) and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` while preserving the real `HOME`. Session
  creation pins the canonical directory and a SHA-256 `accountDigest` of the signed-in email;
  restarts refuse if the directory is retargeted or the signed-in account changes. `stitchmux
  profiles list|doctor|login --agent antigravity` inspects readiness and runs native
  `agy acp ... --login` for file-backed profiles.
- **Model catalog and create-time effort (`catalog.ts`, `config/launchSchema.ts`):** Host
  `models.read({ runtime: 'antigravity', profile? })` opens an ephemeral private workspace session
  (`session/new` → `configOptions` → `session/close`) with zero inference and caches per profile
  for `HOST_CATALOG_TTL_MS` in `native-runtime/antigravity-host-models.json` (default) or
  `native-runtime/antigravity-host-models-<profileId>.json` (named profile). The daemon pre-warms
  the default profile's host catalog in the background at startup when `antigravityBin` and cached
  auth are present so the first `session.create` hits the fresh catalog immediately. Both host
  probes and live sessions record `sessionMeta._meta.antigravity.tier.name` as `tierName` in their
  catalog files so quota probes populate `plan` without spawning a second ACP process.
  The agent describes `thought_level` only for the selected model, so the probe runs with
  `eachModel` and selects every model in turn before closing and deleting the session: each row
  carries that model's own reasoning efforts, and a model answered without `thought_level` carries
  none. A live session's catalog knows only its active model's levels and gives them to that row.
  Live sessions write `models.json` beside their status file and refresh it on `setConfigOption`
  updates. Unknown model IDs are rejected before session creation (`MODEL_UNAVAILABLE`). Callers
  may pass an optional `modelSelection.effort` at `session.create`: runtimes that support reasoning
  effort (`antigravity`, `claude`, `codex`) validate it against the model's advertised efforts
  (rejecting unsupported levels with `UNSUPPORTED`) and seed the initial turn selection directly so
  the first turn needs no separate `selection.update`; runtimes without effort (`opencode`,
  `custom`) reject `modelSelection.effort` with `UNSUPPORTED`.
- **Readiness, delivery and between-turn idle boundary (`publisher.ts`, `nativeRuntime.ts`, `inboundHold.ts`):**
  Once a native session is promoted and its status file is `live`, `ControlPublisher.upsertNativeSession`
  projects the row immediately into the live snapshot (and `session.get` performs the same bounded
  on-demand projection before returning `503 UNAVAILABLE`) while waking `observation`, removing the
  post-create readiness gap. Due `message.send` calls wake `delivery` immediately instead of waiting
  for the periodic 3 s tick, and `deliverNativeRuntimePending` reaps a settled pickup and dispatches
  the next due message in one pass. `nativePickupSettled` is shared by delivery reaping,
  `blockingInbound` (`requireNativeIdle`), and `waitControlSession`, so a caller observing
  `terminal` can immediately call `selection.update` without receiving a spurious `409 NOT_IDLE`
  while the periodic delivery pass has not yet deleted the settled pickup from `chat-cursors.json`
  (while any active turn, queued input, or newer due ledger message still blocks as `NOT_IDLE`).
- **Turn defaults of a session that is not running (`control/selection.ts`, `commands/restartModel.ts`):**
  `selection.update` has two paths. A `live` session changes between turns as above, validated
  against its own catalog. A Claude native, Antigravity or OpenCode session whose status is not
  `live` changes under its owner lock (`nativeOwnerLockPath`), taken before admission in the
  owner's own order: holding it proves no owner runs, so the next owner opens the conversation with
  the stored selection. The options are validated against the runtime's host catalog for the
  session's profile BEFORE the lock: that read can start the provider cold, and under the lock it
  outlasted the ten seconds an owner starting meanwhile waits for it. Under the lock only the
  revision compare and the write run; a retry of an applied change replays its receipt without the
  catalog. An owner that holds the lock and stays running refuses as `NOT_IDLE` after five
  seconds. This is the way out for a session whose remembered model its provider retired —
  it fails `MODEL_UNAVAILABLE` on every open and never reaches between turns. Owned Codex and
  custom sessions keep the live path only. `stitchmux restart <name> --model ID [--effort LEVEL]`
  writes the change through this one path, then restarts; a new model drops the old effort unless
  `--effort` names one.
- **Owner, tool payloads, plan and mailboxes (`owner.ts`, `mailboxes.ts`, `projection.ts`,
  `acpMeta.ts`, `plan.ts`, `process.ts`, `toolOutputBackfill.ts`):** `AntigravityOwner` maps `ExecutorDelta` streams
  (`text`, `reasoning`, `tool-call`, `tool-result`, `request`, `request-resolved`, `usage`,
  `context-usage`, `turn-end`, `error`) onto `ManagedRuntimeSnapshot` and `ContentBuffer`,
  recovers missing live `tool.output` payloads from the local `transcript.jsonl` tail
  (`AntigravityToolOutputBackfill`) when `agy acp` completes tools such as `search_web`,
  `manage_task`, `send_message`, `schedule`, or `invoke_subagent` without `rawOutput`/`content`
  (preserving non-empty ACP outputs, scoping matches past the pre-turn `step_index` watermark, and
  refusing mismatched arguments fail-closed),
  finalizes open streaming `assistant` and `reasoning-summary` content items via
  `ContentBuffer.completeText()` when segments switch and on completed `turn-end` (leaving
  interrupted, failed or byte-truncated baselines honestly `complete: false`), clears
  `activeTurn` before publishing `terminal` and flushes `content.json` immediately at terminal
  boundaries, reads image support directly from
  `acpSession.initialized.agentCapabilities?.promptCapabilities?.image`, supports
  `selection.update` (`model` + `effort` → `thought_level`), `permissionModes` (`default` ↔
  `default`, `acceptEdits` ↔ `accept-edits`, `bypassPermissions` ↔ `auto`, `plan` ↔ `plan`;
  non-delegated sessions seed initial ACP `mode` from any completed per-generation `savedMode`
  first, including an explicit downgrade to `default`, else `session.permissionMode ??
  m.permissionMode` for `plan`/`acceptEdits`/`bypassPermissions` with root-escalation guarding,
  while delegated read-only sessions stay fail-closed with `mode: undefined`),
  `commandCatalog` (`available_commands_update` persisted to `commands.json` and served via
  `command.list` / `command.run`), `compaction` (`/compact` turn dispatched non-blockingly so
  `withNativeAdmission` releases right after `startTurn`, publishing live `state: 'compacting'`
  while draining, allowing `message.send` with `defer: true` to queue behind the unresolved context
  mutation instead of failing with `429 BUSY` while `defer: false` still refuses with
  `409 CONTEXT_BUSY`, settling to `idle` with an updated `contextBoundary` on a new `CHECKPOINT`
  record in `transcript.jsonl` or `rejected` on turn failure, rejecting empty conversations with
  `PRECONDITION_FAILED`, and parsing `type: "CHECKPOINT"` entries in `transcript.ts` /
  `antigravityHistoryEntry`),
  pinned `imageInput`, `approval` (`approvalEnforcement: 'agent-initiated'`), `interrupt`
  (`session/cancel`), host `antigravityMcpServers` forwarding, and process restart resume via
  `session/resume` / `session/load` preserving `threadId` and `nativeSession.id` (`requestTimeoutMs:
  60_000` with one fresh-worker retry on local `session/resume` / `session/load` / `initialize`
  timeouts, retryable supervisor backoff via `ManagedRuntimeExit` in `src/agent/antigravity/process.ts`
  when resuming an existing session hits transient offline or provider-unreachable errors such as an
  empty ACP model catalog or DNS/TCP failures, or for three minutes answers `Authentication required`,
  which `agy` also says before the network and the keychain of a restarted machine are there, and
  concise secret-scrubbed `lifecycleError`
  summaries on fatal failure or fresh-bootstrap refusal). Every resident
  native owner records the installed `stitchmux.js` digest (`runtimeBundle`) in its launch stamp
  (`src/agent/launch/launchStamp.ts`); when an in-place bundle replacement or update replaces the
  installed bundle, `launchStaleReasons` appends `'runtime-bundle'` to `session.stale` in `list --json` and
  `fleet.list` (including legacy native stamps predating the new bundle mtime) while leaving
  interactive TUI sessions unaffected. The daemon's `runtime-bundle-handover` schedule
  (`src/session/bundleHandover.ts`, eligibility helpers in `src/session/handoverEligibility.ts`)
  automatically performs a staggered graceful restart onto the
  new bundle (preserving `threadId` and `nativeSession.id`) once a stale native owner remains in
  strict clean `idle` for the quiet window (no active turn, working subagents, running background
  tasks, waiting schedules, pending approvals/prompts, pending context mutations, or queued chat
  messages), bounded to at most one automatic attempt per `(session, generation, targetBundle)`
  via `bundle-handover.json` so failures never crash-loop. Before stopping an Antigravity owner for
  bundle handover, `src/session/handoverReadiness.ts` probes TCP reachability to the configured
  provider or proxy endpoint; when unreachable, handover defers with `'provider-unreachable'`
  without consuming the attempt budget or terminating the healthy running owner. Because ACP declares
  `reconcile: 'none'`, an interrupted `dispatching` receipt settles as `uncertain` on startup rather
  than re-sending automatically.
- **Session identity (`owner.ts`):** like every other native owner, `AntigravityOwner.open()` calls
  `grantIdentity` and passes `STITCHMUX_SESSION`, `STITCHMUX_ADDRESS`, a freshly rotated
  `STITCHMUX_CHAT_CREDENTIAL` and the stitchmux root variables into the ACP process environment
  (`profile.env`, also forwarded through the optional process sandbox). Tools the agent runs inherit
  them, so `stitchmux msg` from inside the session is signed as that session and carries a reply
  route, and `doctor` stops listing it under `mutedChat`. A running session gets its identity at its
  next start.
- **Usage and cache (`acpMeta.ts`, `liveUsage.ts`):** `agy acp` reports `inputTokens` without the
  cache-read part, so the driver runs with `usageInputIncludesCachedRead: false` and the published
  `inputTokens` is the full input with `cachedInputTokens <= inputTokens`. `cacheCreationInputTokens`
  (ACP `cachedWriteTokens`) and `reasoningOutputTokens` (ACP `thoughtTokens`) are carried when the
  agent names them; a counter it does not name stays `null`, a named zero stays `0`. ACP delivers a
  prompt's usage only when the prompt ends, so during a turn `LiveTurnUsageTracker` reads the
  `PLANNER_RESPONSE` rows appended to the conversation's `transcript.jsonl` since the turn began
  (`input_tokens`, `cache_read_tokens`, `output_tokens`) and publishes running totals on the same
  `<turnId>:usage` item; the authoritative ACP usage replaces them at the end of the turn. The
  transcript row format belongs to the Antigravity CLI and is not a documented interface: a row it
  stops writing leaves the live figure absent, never a fabricated one.
  All five native drivers (`antigravity`, `claude`, `codex`, `opencode`, `custom`) populate bounded,
  secret-redacted `ToolObservation` fields (`title`, `summary`, `kind`, `locations`,
  `input`/`inputTruncated`, `output`/`outputTruncated`) through the single sanitizer in
  `src/content/toolPayload.ts` (`inputMaxBytes: 2048` for regular tools, `promptInputMaxBytes: 12288`
  for subagent delegation tools like `invoke_subagent` with gradual leaf shrinking so prompts are
  not crushed to 256 bytes), while `ContentBuffer.tool()` merges `running` metadata into
  `completed` transitions and keeps its 256-slot eviction index (`positions`) free of tool payloads.
  `acpMeta.ts` extracts structured ACP tool metadata (`title`, `kind`, `locations`, `status`) and
  normalizes `request`, `usage` and `context-usage` deltas from `stitchkit/agent-executor/acp`.
  `AntigravityProjection` extracts a read-only `plan` (`RuntimePlan`, max 32 steps, normalizing
  `done` → `completed` while keeping `pending`, `in_progress`, `skipped`, `failed`) from
  `update_steps` calls (and optional ACP `plan` updates), restores the newest `update_steps`
  checklist from `transcript.jsonl` on resume, and publishes it on `ManagedRuntimeSnapshot` →
  `ControlNativeSnapshot` (included in `subscribeControlNative` change detection).
- **Subagents visibility and single-writer boundary (`subagents.ts`, `subagentDb.ts`):** Child
  subagents spawned via `invoke_subagent` are discovered read-only from
  `<profileDataDir>/conversation_summaries.db` (`parent_conversation_id` hierarchy) using WAL-safe
  read-only SQLite access (`{ readonly: true }`, with `{ create: false }` + `PRAGMA query_only = ON`
  fallback for cold WAL files — never `immutable=1`, which misses uncheckpointed `-wal` rows),
  enriched with confirmed `Role` / `TypeName` metadata from live `invoke_subagent` calls and
  stamp-gated re-scans of the parent `transcript.jsonl` whenever ACP `tool_call_update` omits
  `rawOutput` or flushes after SQLite, and published as bounded `subagents[]` (max 32) on
  `ControlNativeSnapshot`.
  Antigravity subagents execute inside the parent `agy acp` process (single-writer invariant), so
  opening a second ACP writer against a child UUID is unsafe; `driverCapabilities.subagents` and
  every `RuntimeSubagent` entry explicitly report `directInput: false`, and operator coordination
  goes through the parent session's `send_message` / `manage_subagents` tools.
- **Background tasks, scheduled waits, concurrent prompt steering while waiting, and quota failures
  (`background.ts`, `backgroundWait.ts`, `src/runtime/backgroundProcesses.ts`):**
  `AntigravityProjection` tracks `run_command` calls with `IsDaemon: true`, async `run_command`
  outputs carrying a background task id, and non-daemon `run_command` calls that remain open across
  `turn-end` as bounded `backgroundTasks[]` (max 32), never closing running tasks on `turn-end`, and
  tracks `schedule` calls as bounded `scheduledWaits[]` (max 32) with computed `expectedAt`.
  `AntigravityOwner` configures `stitchkit/agent-executor/acp` with `steerMode: 'prompt'` and tracks
  waiting boundaries through `AntigravityBackgroundWaitTracker`: when `agy acp` keeps an RPC
  `session/prompt` open while subagents, background tasks, or scheduled waits are active, the owner
  completes the current logical turn into `state: 'idle'` (preserving live `subagents[]`,
  `backgroundTasks[]`, and `scheduledWaits[]`) once the lead finishes its assistant response without
  open foreground tools, stays quiet for the settle window, and — when `transcript.jsonl` is present
  — flushes a terminal `PLANNER_RESPONSE` (`status: 'DONE'`, no `tool_calls`) strictly newer than the
  turn's baseline step. Subsequent messages arriving during that wait are delivered immediately via
  `session.steerTurn()` (concurrent `session/prompt` without `session/cancel`), while later
  background wakeups inside the same ACP prompt open autonomous turns (`turn.autonomous: true`,
  `turn.wakeupReason`). The ACP stream can refuse a concurrent prompt before its acknowledgement
  reaches disk. `AntigravityInputReceipts` serializes those writes and rechecks the input ID and
  phase before each update. A terminal result survives a late acknowledgement. Publication of
  terminal status waits for the receipt and final content to reach disk.
  `AntigravityOwner` also subscribes to `onUpdate` for post-settle
  `session/update` frames outside an active `startTurn()`, enriches empty `manage_task`
  (`Action: list`) and `invoke_subagent` results from projection state, classifies quota-exhaustion
  notices masked behind `stopReason: "end_turn"` as failed turns (`quota-exceeded`), and reconciles
  live OS background processes on ticks. External callers can stop a background task with an
  idempotent receipt via `background.stop`, and `stopSession`/`archiveControlSession` clean up
  tracked background processes and report any survivors in `remainingBackgroundPids`.
- **Interactive questions, security warnings, exit codes, watchdog, and UI runtime signals (`acpMeta.ts`,
  `mailboxes.ts`, `projection.ts`, `owner.ts`, `catalog.ts`, `subagentDb.ts`, `projectionSchema.ts`,
  `nativeFeed.ts`, `publisher.ts`):** `buildAcpPendingRequest` classifies `interaction_*` permission
  prompts carrying selectable `options` as `kind` `'input'` questions with deduplicated option labels
  and `options[].value` carrying each `optionId`, while `nativeResponseRefusal` accepts either
  `option.value` or `option.label` and `applyAntigravityResponse` routes replies through
  `acpSession.respond` (supporting both active turns and post-settle external requests) as
  `input` with `optionId` or `approve` with `session` scope when `allow_always` is offered.
  Surveys the agent asks with `ask_question` arrive as ACP `elicitation/create` forms: an
  operator-answered session advertises form-mode elicitation (a delegated session does not, so the
  agent is told the method is unsupported). StitchKit projects the form into fields
  (`projectAcpElicitationFormFields`), and `elicitation.ts` turns up to four of them into the
  pending request's questions: a choice keeps its options and takes a free answer only when the
  form has a folded `qN_other` companion, `boolean` is Yes/No, `text`/`number`/`integer` take any
  answer. The reply is ACP `accept` with typed `content` (a free choice answer goes to the
  companion field, a number is checked before anything is sent). A form the operator cannot be
  shown — URL mode, a schema StitchKit cannot project, more than four fields — is declined at once
  (`declineUnshownElicitation` in `owner.ts`): the agent stays blocked until it gets an answer, so
  a declined question lets the turn go on where a stranded one would hold it.
  Security warnings from `_meta['agy.security.warning']` are secret-scrubbed, capped at 512
  characters, and exposed on `NativePendingRequest.warning`. `AntigravityProjection` resolves numeric
  command exit codes through `resolveAntigravityToolOutcome` on both live `tool-result` deltas and
  transcript backfills (promoting non-zero execute results to `'failed'`). `AntigravityOwner`
  connects `antigravityStdoutLineFilter` (also wired into `probeAntigravityHostModels`),
  `createAntigravityWatchPromptOutcome` (publishing `usageLimit` on quota/rate-limit/verification
  barriers, `threadDisposition` `'broken'` on invalid thinking signatures, and auto-steering
  `'continue'` once per turn on transient post-model 404s), `AntigravityPromptWatchdog` (pausing on
  pending requests, open foreground tools, active background work, or compaction, completing quietly
  when SQLite already recorded a done `PLANNER_RESPONSE`, or failing and closing wedged sessions),
  two-stage stop state (`'stopping'` escalating to `'unresponsive'` after 15 s if the turn does not
  settle), pre-admission `startupPhase` delivery through `status.json` (`retained.startupPhase`
  during `starting` before `connected` becomes `true`, transitioning to `'ready'`),
  `hasPendingAntigravityReply` inbox gating in background wait, swarm tool refresh triggers and
  summaries (`post_message`, `read_board`, `swarm_wait`), and symlink-safe `antigravityManagedPath`
  checks in `subagentDb.ts` and `transcript.ts`. All four additive UI runtime signals
  (`startupPhase`, `stopState`, `usageLimit`, `threadDisposition`) project non-strictly onto
  `ControlNativeSnapshot`, `subscribeControlNative`, and `ControlRow` and are exported from
  `@stitchmux/client`.
- **Transcript and history (`transcript.ts`, `src/context/antigravity.ts`):** Reads
  `<profileDataDir>/brain/<nativeSession.id>/.system_generated/logs/transcript.jsonl`, decoding
  Antigravity's JSON-encoded `tool_calls[].args`, populating concise tool target summaries on
  `text`, folding `type: "GENERIC"` tool outputs into their paired `tool_call` entries (including
  `invoke_subagent` `TranscriptAgent` links), and parsing `type: "SYSTEM_MESSAGE"` entries.
  `transcript.read({ agent: childUuid })` accepts standard lowercase UUIDs alongside Claude's hex
  subagent IDs (Claude's `subagentFile` retains its strict hex-only guard), verifying strict
  descendant lineage to `session.nativeSession.id` via `conversation_summaries.db` and/or recorded
  `invoke_subagent` history before opening the child's `transcript.jsonl` and refusing unrelated
  UUIDs even when present on disk. `AntigravityOwner` serves `history.read` over a continuous
  `nativeContextWake` background loop backed by `src/context/antigravity.ts`, which parses the
  transcript once in `O(N)` and paginates by entry index so multi-tool `PLANNER_RESPONSE` blocks
  never drop records at the 64-entry page boundary.
- **Per-session MCP overlays (`src/runtime/mcpOverlaySchema.ts`, `src/runtime/mcpOverlay.ts`):**
  Non-delegated native sessions (`antigravity`, native `claude`, `codex`, `opencode`) accept
  bounded per-session `mcpServers` (stdio, HTTP, SSE) on `session.create` (`ControlCreateSchema`)
  and endpoint/token rotation on `session.wake` (`WakeRequestSchema`, written inside
  `withNativeAdmission` before `startSession`). Delegated sessions (`session.delegation !==
  undefined`) refuse caller-supplied `mcpServers` with `FORBIDDEN`. Secrets live exclusively in
  `<managedRuntimeRoot>/mcp-overlay.json` (`0o600`, atomic write, `lstat`/uid/`0o077` validation on
  read) — never in `sessions.jsonl`, `create-requests.json`, `LaunchStamp`, `ControlCreateReceipt`,
  `monitoring-status.json`, argv, or logs. Antigravity merges the overlay over host
  `antigravityMcpServers` by `name`; native Claude wires `mcpServers` on `ClaudeSdkDriverConfig`;
  Codex injects HTTP bearer tokens and custom headers via child-process env
  (`bearer_token_env_var` and `env_http_headers`) so raw credentials never enter `rollout-*.jsonl`
  or `config.mcp_servers` payloads; OpenCode merges the overlay into its dedicated child server's
  `OPENCODE_CONFIG_CONTENT`.
- **Per-session secret environment overlays (`src/runtime/envOverlaySchema.ts`, `src/runtime/envOverlay.ts`):**
  Non-delegated native sessions (`opencode`, native `claude`, `codex`, `antigravity`) accept
  bounded per-session `environment: [{ name, value }]` on `session.create` (`ControlCreateSchema`)
  and atomic replacement on `session.wake` (`WakeRequestSchema`, written inside
  `withNativeAdmission` before `startSession`; an empty array deletes the file, while omitting
  `environment` preserves the existing overlay). Variable names must match uppercase POSIX
  `SESSION_ENV_NAME_RE` (aligned with `EXECUTOR_ENV_KEY_PATTERN`) and cannot use reserved POSIX,
  loader, proxy, TLS, provider-control, or `STITCHMUX_*` names; App Grant callers are additionally
  restricted to the names allowlisted in `grant.sessionEnvironment` (`FORBIDDEN` before creating or
  waking). Delegated sessions refuse caller-supplied `environment` with `FORBIDDEN`, and
  `session.fork` never inherits `environment`. Secret values live exclusively in
  `<managedRuntimeRoot>/env-overlay.json` (`0o600`, `registrationGeneration`-pinned, removed on
  `session.remove` and failed create rollback) and the child runtime's process environment — never
  in `sessions.jsonl`, `create-requests.json`, `wake-operations.json` (which record SHA-256 digests
  only), `status.json`, `monitoring-status.json`, `native.read`, receipts, `LaunchStamp` (names
  only in `envKeys`), or logs. `declaredSessionEnvKeys` allows overlay variable names through
  `bwrap` and Seatbelt sandboxes, and `validateOpenCodeSelection` forwards create-time overlay
  entries ephemerally to its catalog probe without persisting them.
- **Idle sleep/wake, external discovery and adoption (`owner.ts`, `process.ts`, `proof.ts`,
  `autoSleep.ts`, `src/session/directHost.ts`, `src/external/antigravity.ts`,
  `src/external/antigravityWriters.ts`, `src/agent/antigravity/conversationLookup.ts`,
  `src/session/adoptAntigravity.ts`):** `AntigravityOwner` passes the real `acpSession.providerPid`
  into `AntigravityProjection`, calls `registerRuntimeOwnership`, guards `applyInput` with
  `sleepBlocksStart`, and exits cleanly when `ownerShouldSleep` triggers — with zero `tmux`
  dependency. `DirectSessionHost` strips all `ANTIGRAVITY_*` variables from the ambient environment
  so an ACP owner spawned from inside an interactive Antigravity terminal never inherits the
  outer session's socket or conversation bindings. `idleProof` inspects `conversation_summaries.db`
  read-only (WAL-safe) and fails closed with `reason: 'owned-children'` whenever
  `not_fully_idle === 1`, any descendant subagent is running, or an existing DB cannot be read;
  `loadDeclaredMcpSpecs` allowlists stdio children from both `antigravityMcpServers` and
  `mcp-overlay.json`; `computeIdleAnchorMs` factors in `managedRuntimeView(m, s).activity.atMs`
  and `antigravityTranscriptPath` mtime so freshly active sessions are never auto-slept. External
  discovery (`discoverAntigravity`) scans default and named Antigravity profiles strictly read-only
  (never spawning `agy acp`), bypasses the 512-row listing cap via WAL-safe point lookup
  (`lookupAntigravityConversation`) for direct adopts, enforces `storage: 'missing' => dir: null`,
  excludes managed sessions by both `uuid` and `nativeSession.id` in discovery and in
  `authorizeExternalRead`, and serves `external.history` from
  `brain/<id>/.system_generated/logs/transcript.jsonl` via `parseAntigravityTranscript`.
  Live external Antigravity writers are detected fail-closed across macOS (`lsof` numeric rw FDs +
  `ps`) and Linux (`/proc/<pid>/fd` + `/proc/<pid>/cmdline`, plus same-UID `agy` EACCES
  refusal) against exact `conversations/<uuid>.db` / `presence/<uuid>.lock` handles, argv
  `--conversation=<uuid>` flags, and ambiguous interactive writers (bare `agy`, IDE pty/extension
  hosts). Cold adopt (`attemptAdopt: true`, `capabilities.fork: false` — honest refusal because
  `agy acp` exposes no `session/fork`) requires zero live writers and binds `nativeSession.id` +
  `profile` before launching `DirectSessionHost` (`session/load`); takeover requires
  an explicit writer `(pid, startTime)` confirmation (CLI `--confirm-writer <pid>`), runs full
  preflight and App Grant checks BEFORE `SIGTERM` + FD drain (never sending `SIGKILL`; a stubborn
  writer fails with `TIMEOUT`), and rolls back pending and registry state atomically if
  `session/load` fails.

## Custom execution owner

`src/agent/custom/process.ts` holds the existing managed owner lock. One Harness and SQLite store
own a conversation whose native ID is the managed registration generation. Launch recipe identity,
revision and digest pin the environment, model registry, allowed tools, executable aliases and
resource source digests. Callers supply only the immutable recipe reference and typed selection.
The existing environment resolver is reused; provider and signing keys are not copied into tool
command environments. Only explicit host environment names and the existing scoped chat identity
are passed to commands. The service does not expose executable aliases as a caller shell gateway.

A recipe may also name contract services whose operations become tools of the session. Custom exists
to run this system's own loop on a machine that is not the consumer's, so a session that can read
and write files and perform none of its owner's operations is only half the runtime. The recipe
names an executable on the host; `src/agent/custom/services.ts` spawns it and speaks MCP over its
stdio, and the tool list with its JSON Schemas arrives by handshake. Two properties decided that
form over reading a document or importing a module: no third-party code enters the supervisor
process, which holds every session's approval secret and provider credential, and no schema is
written down twice, so there is no second place for one to go stale. The trust boundary is the one
`executables` already draws — a child process the host declared. Those children belong to the
session: they are closed with it and with a composition that fails, because a supervisor that leaves
them behind is the orphan case this project already knows.

Admission is the recipe's alone: an operation the server offers and the recipe does not name is
never mounted, so widening a session's reach is a recipe change and a new digest rather than a
change on the far side. The child receives only the environment name the recipe declared for it,
never this process's own. That credential is read while the recipe is prepared, so a missing key
fails there instead of arriving as a service refusal attributed to whichever turn called first. The
mounted set passes the same tool fence and prompt-schema budget as the coding tools. The converter
reads strings, numbers, booleans, string enums, arrays and nested objects; anything else is refused
by name and the session refuses to start, because a guessed input schema is a tool the model calls
wrongly forever with nothing pointing back at the cause.

The names a recipe may declare for coding tools are the names the harness composes — one set, not
two. `run_command` requires a declared executable and `read_resource` a declared resource, and both
are checked where the recipe is accepted so a recipe that cannot run earns no digest and never
reports `configured`. Coding tools and service operations are declared in different fields and are
one set from there on: `declaredCustomToolNames` is what composition admits a session with and what
the applied-profile check measures the observed profile against, and the bound on the retained
profile is that set's size rather than a number of its own. A second reading of the recipe on either
path is a copy that can disagree, and a check that admits fewer names than composition kills a
session the recipe schema accepted.

The host also names which adapter serves that registry. `openrouter` reaches the aggregator and
requires its credential; `local` reaches an OpenAI-compatible model server on this host or its own
network, and its credential is optional because the common local servers accept requests without
one. `src/agent/custom/provider.ts` composes the published adapter for the configured kind into the
same two-method provider the model registry consumes, so the harness, canonical store, tool loop and
approval flow do not vary by provider. Every model declares the kind that serves it and the catalog
publishes that kind as the provenance of an answer; a model whose provider does not match the host
adapter is invalid configuration rather than an unresolved provider at the first turn.

`local` is decided from the address rather than asserted by the label. `src/agent/custom/endpoint.ts`
accepts an http or https URL whose host is `localhost` or a loopback, private or link-local address
literal, carrying no embedded credential, query or fragment, and it resolves no names. A public
endpoint therefore cannot be declared local, which is what makes the published provenance a fact and
forecloses a silent reroute to a hosted provider. Endpoint and credential stay in host configuration
and appear in no catalog page, selection evidence or caller input. Token counts a local server
reports are `provider-reported` and counts it omits stay `unavailable`; local inference reports no
price, so cost is `unavailable` rather than zero.

A local provider may also carry a host-declared `label` naming the server behind it. `kind` answers
where the work ran and is checked against the address; it cannot answer what served it, so a host
running two local engines would otherwise publish identical provenance for both. The label rides
beside that fact in the catalog page and in the applied profile, is never matched on, and is never
part of `selection.provider`, which is compared against the host adapter. It is free-form within a
narrow charset because an OpenAI-compatible adapter exists precisely so the server need not be one
this project has heard of; the value is recipe configuration pinned by digest, not caller input.

`stitchmux models <launch-recipe-id>` checks a declared registry against the provider that must serve
it: per model, whether the provider currently serves that id, and whether a context window the
provider published contradicts the declared one. It stays a diagnostic — never a startup dependency
and never a turn-time probe — so an unreachable provider yields `unknown` rather than `missing`, and
a fact the provider does not publish stays declared and unverified rather than being called agreed.
Exit codes separate the three outcomes: settled, contradicted, or could not look. The registry is
never populated or edited from what a provider lists; a server offering a model is not authorization
to use it.

`custom` supports native text, image-capable configured models, history, selection, signed tool
approval, interrupt and resume. It does not advertise fork, compaction, rollback, steering, native
question input or caller application-policy mutation. Unsupported operations refuse before mutation.
Host-defined resources use the published lazy resource tools. `nativeProfile` reports only the actual
model, approved tool names and safe resource IDs/digests, never resource bodies or private paths.

The chat ledger remains the FIFO/defer queue. Its one-item native mailbox records accepted options
before Harness submission. The canonical user input ID and run ID bind the original message;
run input IDs, not a nonexistent user-message run field, prove that binding. Signed approval ends
the producing native run without completing the managed message. Its response admits a tool-role
input and a distinct successor. Bounded `continuations` retain the original `turnId`, parent run,
request, response operation/fingerprint, actual successor and decision. A repeated exact response
reconciles; a changed answer conflicts. An uncertain response is not blindly replayed.

Queued canonical work may resume. An interrupted owner with unresolved executing effects remains
held as `prior-owner-execution-unresolved`; automatic replay is prohibited. Completed inputs and
pending signed approvals are restored from the same store, with a stable host signing secret.
Client detach never closes the Harness. Worker shutdown cancels commands, drains observation,
closes the engine and then releases its owner resources.

Transient event epoch/sequence and durable event IDs are distinct. Duplicate events are ignored;
a gap invalidates content until bounded canonical reconciliation. Status is limited to 128 KiB,
128 metadata items and 16 requests; correlation reads at most 128 recent canonical records and
32 continuation runs. Existing content/history limits apply separately. Prepared status reads do
not submit model work or open a second canonical-store writer. Tool exit 7 is a failed tool even
when the enclosing model turn reports success. Internal model errors are retained through an
operator-only bounded observability sink, not public content or stderr mirrors.

The installed CLI embeds a digest-verified Custom runner and the published Darwin file addons.
`custom/package.ts` materializes immutable private package bytes under the configured state root;
no execution depends on the source checkout, network installation or temporary release repository.
Linux uses the package's contained-files backend. Package directories and native history survive
archive and are not deleted to make an incompatible rollback appear successful.

## Diagnostic journal boundary

`src/runtime/journal.ts` provides a metadata-only factory over the published StitchKit journal.
Its strict schema accepts lifecycle categories, registration/message UUIDs and hashed native
correlation, not names, prompts, tool arguments or raw failures. Raw causes remain in the separate
private diagnostic facility. Daemon and worker identities resolve distinct fixed journal paths.

The limits are 8 KiB per event, 256 queued items/1 MiB, 2 MiB per file and four files per writer.
Admission refusal counters, physical-write status, rotation and partial-tail evidence remain
observable. Admission into memory is not durable delivery, fsync or native-turn completion.
Startup inspects the last line of every retained generation under the writer lock. Recovery status
reports corrupt rows with their file and byte position while preserving the evidence. A file the
journal cannot keep in place — an unreadable generation, a name that is not a regular file, a torn
active file with no retention slot — is renamed to `<file>.quarantined-<epoch>` beside the journal
and never deleted, and the journal starts (StitchKit's default `onStartupRefusal: 'quarantine'`):
the daemon's control server depends on the journal, so a diagnostic facility must not stop it.
Four retained slots allow a torn active generation to rotate intact. The status the journal writes
beside itself (`<journal>.status.json`) is read by `stitchmux doctor`, which names how many records were
skipped on open, where the first one was, and every quarantined file until the operator removes it.
`src/runtime/journalOwner.ts` integrates the daemon and Custom worker lifetimes. An owner lock
serializes this machine's writers; inside it the journal opens with stitchkit's `reclaim-stale`
policy. Every lock record carries its holder's boot and process birth, so a lock is reclaimed only
when that writer is provably gone: another boot, the pid absent, or the pid now held by a process
born later — the pid reuse a crash reboot produces. A live matching owner, an unreadable identity
and a record from before identities were recorded refuse; journal data is retained. On macOS the
birth is read through stitchkit's native backend, which the installed bundle lays down at
`native/` beside its directory (`src/boot/nativeBackendInstall.ts`). Status
counters are persisted with a one-second cadence and at bounded close. Request, answer, interrupt,
gap and terminal transitions carry only allowlisted metadata. Other native engines retain their
existing private diagnostics; no journal is used as their canonical execution state.

At build time the public `stitchkit/files/packaging` (`createNativePackaging`) resolves where the
native assets come from; stitchmux decides where the installed files go. One JS bundle carries both
Darwin targets through one multi-target plugin. The main bundle, the routed programs and the Custom
driver set an exact `naming.entry`, disable splitting, refuse a build that produces more than one
artifact, and go through `scripts/native-companion.ts`. StitchKit compares each addon with the digest
it published at its own build and hands back the verified bytes; the bundle embeds those bytes and
that digest, and the installer checks the same digest. A substituted addon fails the build with
StitchKit's `NATIVE_ASSET_DIGEST_MISMATCH` (`test/native-companion.test.ts` holds the embedded
digests equal to the published manifest). Packaging is read once per build and reused.
The main installer materialises only the current machine's addon; the Custom package lays down both,
and its loader picks by `process.arch`. A missing, corrupt or foreign-architecture addon is never
replaced by another one.

## Memory pressure: who the OOM killer takes

On Linux every session shares one memory cgroup with what it starts, and the kernel picks an OOM
victim by size and `oom_score_adj`. The daemon keeps the supervising spine below its work
(`src/runtime/oomPriority.ts`): itself, the tmux server holding the panes, each pane's `_run` and
the agent `_run` started run at `oomScoreAdj` from the machine config (default `-300`, `null`
turns it off). The value is inherited at fork, so the same pass, every two seconds, returns each
descendant of an agent or of the daemon that is still at exactly that value to 0: an agent's tools,
browsers and builds are the victims before the agent. A descendant that set itself higher — a
headless browser at 200–300 — or lower on purpose keeps its value, and a spine process already
protected further is not raised.

The OOM pass takes its pane and server roots from the same bounded tmux inventory the observation
pass already reads; it starts no tmux process of its own. When that inventory is older than
`INVENTORY_FRESH_MS` (10 s) — observation lags on a loaded host, which is exactly when this pass
matters — the pass takes a fresh inventory itself (`processRoots` in `src/monitoring/tmux.ts`)
rather than protecting only the daemon. One unreadable inventory row is skipped with a bounded
warning, and its session counts as uncertain: healing neither takes it down nor starts it. A wholly
unreadable answer is an observation error. The inventory keeps each Linux root's start time; a root
whose PID no longer matches that identity is dropped. `procTable.ts` chooses discovery by the cost
of the previous complete pass: a sparse tree reads `task/*/children` across all threads, a
thread-heavy tree reads one `stat` per host PID and builds the PPID graph. Only descendants of the
given roots are authorised. The cache holds a cost, never a process list or a permission; every
pass discovers descendants anew, and a fork from a worker thread is found by both paths. Process
stat and interpreter argv identify the same supervising spine. Every adjustment is still read each
pass, preserving intentional changes rather than trusting a remembered value. The stat start time
pins process identity; reads and writes reject PID reuse, and a write uses an opened procfs fd after
that check. `test/oom-priority.test.ts` covers multiple task children, the mode switch in both
directions, unrelated roots, PID reuse and permission refusal. `test/oom-linux.test.ts` checks a
real fork from a worker thread without OOM privileges, which a main-task-only negative control
misses. Another check uses an isolated real tmux tree to verify spine
protection, a tool fork inheriting the target, release to zero and an intentional browser value. Lowering needs `CAP_SYS_RESOURCE`: a daemon
refused it logs one warning and leaves the mechanism off until it restarts. macOS has no such knob
and is untouched.

## Upgrade and rollback

Runtime selection defaults to Codex at the public create boundary; accepted create identities remain
immutable. Current content/control clients must match the released descriptor. An older observer
cannot produce the new content projection: a daemon-only update does not upgrade existing native
writer code. Resume those writers at a safe boundary and verify the new projection generation.
Do not interrupt unrelated active work merely to manufacture parity. Native state requires this release or newer,
including archived rows: archive retains their runtime and continuation fields. A bundle-only
rollback cannot make an older parser understand them. Before native admission, retain a registry
backup. If rollback is necessary, stop native writers and the daemon, preserve the current registry
and journals, and restore a verified compatible registry snapshot before starting the older daemon.
Do not roll back if that snapshot would discard later registrations or identity changes; use a
forward fix instead. Never delete native history or silently relabel a row as Codex.

## Reference implementations

the external reference harness
separates its provider registry, owned-server lifetime and native continuation cursor. Its OpenCode
adapter handles prompt-admission races and correlates assistant messages with native parent IDs.
StitchMux uses those ownership principles, not its UI, orchestration framework or application loop.

[OpenCode 1.18.20](https://github.com/anomalyco/opencode/tree/7248bc1964b13fa67e601733f89ee9dc6dfa0563)
provides authenticated HTTP control and structured SSE. `prompt_async` acknowledges admission, not
completion. `message.updated` carries assistant terminal evidence; `session.status` alone does not
prove that a particular prompt completed. Native session deletion is not StitchMux archive.


## Native Claude execution mode

Opt-in and off unless the host enables it, because the mode changes which authentication a
deployment leans on and that decision is the operator's. `claudeNativeRuntime` permits it and
`claudeNativeSdk` names the package root of the agent SDK to run it with — a path on the host, like
`codexBin` and `opencodeBin`, since only this project's own harness is embedded. `src/agent/claude/native/`
drives that SDK exclusively through `stitchkit/agent-executor/claude-sdk` (`createClaudeSdkDriver`,
`probeCapabilities`, `forkSession`, `findInput`, `readUsage`, `onPermissionRequest`, `onTurnUsage`,
`onEvent`, `onQueryExit`, `verifyDelegation`), without maintaining a duplicate SDK classifier,
prompt queue, permission mapper or cumulative usage differencer in StitchMux. `runtime.list`
reports both Claude modes and separates three answers that call for three different actions:
the CLI is not configured, the mode is not enabled here, or no SDK is present at the configured path.

Dispatch is keyed on the `(agent, runtime)` pair for this one pair alone. A native row must not
inherit the interactive provider: its pane scanner, menu answerer and transcript reader describe
something that does not exist for it, and its fork detector would start from a missing file and adopt
an unrelated conversation, mismatching the session's identity permanently. The native provider it
receives instead has none of those, so the heal pass leaves it alone by construction rather than by a
caller remembering a guard.

The conversation id is **pinned**, not discovered. The runtime accepts the id a conversation should
have, so the managed identity and the runtime's own are the same value and no pairing is stored. A
first start names the id; later starts resume it. Both ids are excluded from external discovery, so a
conversation this machine already drives is never offered for adoption.

Tool permissions arrive as answerable requests carrying the arguments the tool would run with, and
are answered through the same native response path the other runtimes use. They have no timeout: an
unanswered request leaves the session visibly `waiting-approval`, which a person can act on, whereas
a timeout that declined on its own would make a decision nobody made and record it as the operator's.

`AskUserQuestion` comes through the same permission callback, but is published as an `input` request
with its questions and options (`askRequest`), and the session reads `waiting-input`. The reply allows
the call with the runtime's own input plus `answers`, keyed by the text of each question; several
choices are joined with a comma, as the SDK documents. Allowed without `answers`, the tool tells the
model that nothing was chosen. A call that cannot be asked this way, such as two questions with the
same text, stays an approval.

Interrupt uses the runtime's own interrupt so the writer survives and answers `accepted` or
`rejected`, which is what this project's interrupt contract requires.

The mode runs as Claude Code rather than as a bare agent loop: the product system prompt preset and
the user, project and local setting sources are all requested, so `CLAUDE.md` and the operator's
settings apply exactly as they do in a terminal session. Incremental output is enabled, and the
deltas are the transcript — the finished message and the terminal result repeat the same text, and
recording all three wrote every answer three times. When a turn fails with an executor error delta
(for example, a `rateLimited` plan-limit refusal or `authRequired`) or an unexpected stream exit,
`OwnedCodexProjection` retains the structured `NativeTurnError` (`code`, `message`), publishes it on
the `terminal` content record (`text` and `error`), on `turn.error`, on the `terminal` native item,
and in `snapshot.reason`, flushes pending content before publishing turn completion, and clears the
error when the next turn starts. The ACP (`antigravity`) projection applies the same `ExecutorDelta`
error mapping so failed turns share one error shape across `ExecutorDelta` drivers.

Model, effort and images are turn options here, exactly as they are for the other native runtimes.
The catalog is published by the session owner into `models.json` beside its status file — only that
process holds a connection, so a reader elsewhere would have to invent the list. A live native
session's published catalog in the same profile is preferred; when no live native session is
running in that profile (including when only stopped or archived sessions remain on disk), StitchMux
asks the installation directly instead: the probe opens a connection whose prompt never yields,
requests the model list, and closes it, so no conversation is created and nothing is sent. The
probe answers in seconds, is deduplicated per profile, reuses its result for minutes, detaches its
lifetime from any single caller's abort signal, and cancels cleanly on daemon shutdown. If the
direct probe fails (and the caller did not abort), StitchMux degrades honestly to the newest
stopped session's catalog marked `stale`, or — when no session has ever published one — refuses with
the command that publishes one, because a host with no runtime to ask leaves the caller with
something to do rather than something to know. Create-time model validation follows the same
authority order (live session → host probe → stopped-session fallback → cannot judge). A row's `model` is
the alias a caller selects with, not the remote transport id it resolves to, because that is the value a stored
selection carries. Effort levels are published per model from what the runtime reports: some models
accept five levels and some accept none, and `effortAccepted` refuses a level its row does not list.
The runtime reports no input modalities at all, so the catalog states `text` and `image` — a
text-only claim would make the control plane refuse an image the runtime accepts. Attached images are
resolved to base64 blocks in the owner process, where the bytes are allowed to be, and a turn whose
images do not all resolve fails rather than quietly asking a different question.

Effort is session-scoped, not per-turn: the runtime has no per-turn setter, only
`applyFlagSettings`, so the level applies from the turn that asked for it onward.

Session control is typed, not typed-in. The runtime names its own slash commands and a caller runs
one as a turn of its own: it travels through the same runtime mailbox a message uses, and
deliberately NOT through the chat ledger, because ledger delivery frames every message with its
sender attribution and a slash command carrying that prefix is no longer a command. The permission
mode a turn runs under is published and settable, applied between turns — changing it mid-turn would
move the boundary under a tool call already judged against the old one.

Context fill comes from the runtime's own measurement rather than a statusline scrape, and carries
the window it was measured against: a model's hard limit and a smaller compaction window mean
different things at the same percentage, and a scrape sees only one number.

History, compaction and fork are the shared context operations, served here by the transcript the
runtime writes — the source of truth for a conversation — rather than by the live content buffer,
which is a bounded window over recent items. Compaction is the runtime's own command on the path
above; its boundary is read from the record the runtime writes, not inferred from a token count
dropping. Fork is the runtime's own fork, admitted once through the shared ledger; the destination
continues the conversation the runtime created for it, so its identity is that id rather than the
pinned generation a first-start session uses. Rollback stays refused: the runtime will not un-say a
conversation.

Which account a session runs on and what it has spent are published and travel through the fleet
slice, because a limit belongs to an account rather than to a machine. What is carried is an
identity — never a token, a key, or the name of where either lives.

How full that account's plan windows are travels beside it, in one vocabulary over two runtimes
that agree on nothing but the percentage. Claude names its windows and leaves their length implied;
Codex numbers them and states the length — and a measured `primary` held a WEEK, so a window carries
its provider's own key AND the declared duration, with neither derived from the other. The set is
open: a live answer carried buckets the published types do not declare, so known windows are read by
name and anything else shaped like a window is carried under its own. Claude's push and its pull are
both consumed: the pull answers "how full is it now" and the push — including the refusal itself —
names one window and merges onto the reading rather than replacing it. On native Claude, plan-limit
pulls and MCP server status probes run asynchronously after initial readiness is published so cold
session creation and turn completion are never blocked on remote usage or MCP server latency; a
deduplicated follow-up pull runs automatically when a turn completes while an earlier pull is still
in flight. Codex is asked on the account, not on the thread, so a session that has taken no turn
can still answer.

StitchKit normalizes the native usage response. StitchMux stores each window's label, model scope,
percentage and UTC reset time. The Codex account plan and its windows can accompany per-model
limits in the same sample. Claude model windows with a measured zero keep that value even when
the provider omits the display name.

Three answers stay distinct, because collapsing any two of them tells an operator the plan is fine
when it may be exhausted: a filled window; no plan limit at all (an API key, Bedrock, Vertex); and a
runtime that does not publish the fact. A zero would read as an empty window in all three. The fleet
slice groups the sessions by account and reports one window per account rather than one per session,
since ten sessions on one plan share one budget and ten identical bars would be a wrong model.

File checkpoints are off unless a session asks for them. With them on, the runtime keeps a copy of
every file a turn modifies and a caller can preview or perform a rewind; the preview and the act are
answered by the same code, and a path the runtime refuses to restore is reported rather than counted
as success. This is the one place the project answers for the working tree and not only for the
conversation, which is why it is a decision somebody makes rather than a default somebody discovers.

MCP servers are readable and controllable per session: status, tool count and the runtime's own
error sentence. Their configuration is not read at all — the URL, headers and any token the host put
there have no business in a status projection. Before a capable native runtime publishes its first
background MCP server snapshot, `mcp.list` and `mcp.control` return `UNAVAILABLE` rather than
`UNSUPPORTED`.

Termination signals (`SIGTERM`, `SIGINT`, `SIGHUP`) cancel native runtime startup on drivers whose
open accepts an abort signal (`claude`, `antigravity`, `codex`, `opencode`) and prevent pending
promotion across all native drivers (including `custom`), so timed-out or cancelled creates stop
cleanly without promoting stale registrations or recording spurious lifecycle blocks. Per-session
chat capability files under `chat-auth/` are removed under the session registry lock whenever a
create rolls back or a session is removed, archived, or renamed, ensuring an active or concurrently
pending registration of the same name never loses its token.

Custom and native Claude command loops watch their input mailboxes and registry files. Notifications
received during a tick are retained for the next pass; shutdown releases a waiting loop immediately.
A one-second reconciliation covers missing filesystem notifications. Directory events compare
the exact input files' identities and timestamps: a coalesced notification can name a neighbouring
lock instead of the command on macOS. Unchanged inputs cannot wake their producer, even when status,
content or locks change. Provider event streams publish directly, without waiting for this loop.

No dialog kinds are declared, because none can be rendered yet. The runtime reads that as "cannot
display" and degrades the affected flows, which is honest; declaring a kind promises to render it,
and a declared-but-unrendered dialog parks until a deadline.
