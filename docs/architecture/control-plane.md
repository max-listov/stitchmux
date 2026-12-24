---
title: Local resident session control
description: Typed same-user IPC, bounded live snapshots and managed daemon lifecycle without a second provider writer.
type: architecture
status: active
created: 2026-08-28
updated: 2026-12-20 22:35 +04:00
---

# Terminal menu

`terminal.prompt` / CLI `stitchmux control terminal_prompt` takes an exact managed target and
returns the recognized menu with option ids, the current selection and a one-time `observationId`
with a 30-second lifetime. `terminal.respond` / `terminal_respond` takes the target, the observationId
and the optionId. The supported ones are the interactive Claude folder trust, declared permissions, the resume picker,
external imports and the permission request "Do you want to…?". An unknown menu is observable, but gets
no right to be answered; its screen comes in `detail`.

A permission request (`permission`, `src/agent/claude/permissionMenu.ts`) also occurs when
permissions are off, for example for `rm -rf` on a variable that may be empty. It is not in the transcript:
Claude writes the message after the answer, so the question is read from the screen. `detail` carries the visible
part of the command and the reason, `permission.hiddenLines` — how many lines of the command remain above the screen,
`permission.autoDenySeconds` — after how long Claude will refuse by itself. On the wire the `kind` of such a menu is
`unrecognised`: a new enum value would break released clients, and this way they read the question and
can answer. The ticking seconds and the
key hint under the answers (it changes with the cursor) are not part of the fingerprint.
The supervisor does not answer such a question under any setting.

The owner reads the current screen without scrollback and pins the pane id, the tmux server pid, the pane pid and the
session creation time. Before each key the lifetime and the menu fingerprint are checked; after
an arrow the owner waits for the selection to change, and does not repeat it. The observation is consumed before the first
mutation. The tmux client's input is blocked for the duration of the check and restored in `finally`.
A repeated or stale answer is rejected. The `submitted` receipt confirms that Enter was sent,
not the successful completion of the provider's action.

The terminal runtime does not provide an atomic compare-and-submit: an autonomous screen change
between the capture and the handling of the key remains a limitation of the TUI. The contract does not promise a native CAS.
For native approval/input, `native.respond` with the provider request identity is used.

# Model of a terminal session

`terminal.model` sets the model, and with `effort` its effort, of one interactive Claude session
(`src/control/terminalModel.ts`). `model` is a name `model.list` of the same session gives; that list
is what the installation offers under the profile of the session. The capability is `terminalModel`.

Claude's `/model <name>` and Enter in its picker also make the choice the default of every new session
of the profile. So the picker is opened, the cursor is moved to the row by its name, one key at a time
and each seen on the screen, and `s` is pressed: for this session only. The older models are unfolded
when the name is not among the first. A conversation that is cached for another model gets a second
question, answered only when it names the model asked for. The receipt carries what Claude said.

It is refused, before any key, while a turn runs, at a menu and with unsent text in the composer; and,
with the picker closed again, when the model or the effort is not offered. A person's keys are held
off while it lasts, one to two seconds.

# Stopping a turn in a terminal

`terminal.interrupt` stops the turn of one interactive Claude session
(`src/control/terminalInterrupt.ts`); the capability is `terminalInterrupt`. It presses Escape, as a
person does, and only while the screen shows a turn: between turns the same key pressed twice opens the
list of messages to go back to. Messages that wait in Claude's own queue take the first press back into
the composer, so up to three are made, each after a look. At a menu it is refused with `MENU_OPEN`.

# Ownership

Message admission, application attribution and notification suppression follow the
[message origin and audience contract](message-origin.md). Transport identity alone never proves
a human author, and conversation receipt is not a notification request.

StitchMux owns session identity, the durable chat journal, delivery receipts, native provider adapters
and supervisor restart policy. StitchKit owns the typed request contract, HTTP/CLI/tool execution,
bounded Unix transport, stream framing, operation admission and process-local resource ordering.
It does not replace the Codex/Claude inference loop, authentication or conversation history.

```
native session supervisors → existing daemon observation pass → prepared snapshot
                                                               ├─ HTTP client
same durable chat + native turn operations ← control contract ← ├─ CLI/tool proxy
                                                               └─ resident stream
```

Managed operations and `list`/`watch` contain only registered managed sessions. The same listener
also exposes a separate read-only [external native projection](external-resident-status.md).
External conversation reads use [bounded external content](external-content.md): exact
provider/machine/thread identity, authored-text pages and explicit unsupported controls, without
adopting an external writer.
Desktop-owned threads are not imported, adopted, restarted or counted as managed sessions.
Their observation prerequisites remain separate. No TCP listener or fleet-routing replacement is added.

# Connection and identity

The daemon binds `control/api.sock` under the configured state root. Its directory is owned by
the daemon user with mode 0700, the socket with mode 0600. A live listener, foreign/permissive
directory, symlink or regular-file collision is refused; only a stale owned socket is reclaimed.
The OS user is trusted. This is not isolation against another process running as that same user.
Browser Origin requests are refused. Forwarded identity headers have no authority by themselves.

Without a managed claim the authenticated local user acts as `cli`. To preserve managed sender
identity, pass both `session` and its inherited `STITCHMUX_CHAT_CREDENTIAL`. The daemon checks the
registered session, chat enablement and current capability; rotation invalidates an old client.
Provider account credentials are neither copied nor returned. Every target includes
`kind=managed`, `source=stitchmux`, `machine`, `agent`, `session` and exact `threadId`. Commands refuse
replacement UUIDs, providers and machine identities, even if the name matches.

`createControlClient()` discovers the configured socket using StitchMux's shared configuration
selection and location rules. Discovery needs no provider binary. An explicit local `socket`
option selects another isolated instance; it is deployment configuration, never a request-body
path to make the daemon read. A client captures its location at construction. After root/identity
configuration changes, the existing socket refuses commands and publishes `config-changed`;
restart the daemon and construct a new client to bind/discover the new socket. The existing file
monitoring publisher continues to follow live configuration independently.

# Contract

`src/control/schema/contract.ts` is the single schema-derived HTTP/CLI/tool declaration. HTTP paths have
no implicit `/api` prefix. The CLI is `stitchmux control <command>`; `--help` renders contract inputs.
Object-valued flags such as `--target` accept JSON; `--json` selects compact output.

| Client method / CLI | HTTP | Result |
| --- | --- | --- |
| `usage.read` / `usage` | POST `/control/usage` | Measured usage of an exact address without the conversation |
| `usage.list` / `usage_list` | POST `/control/usage/list` | A bounded machine page with coverage |
| `list` / `sessions` | GET `/control/sessions` | Prepared complete bounded snapshot |
| `get` / `session` | POST `/control/session` | One exact registered identity |
| `create` / `create-session` | POST `/control/create` | Idempotent workspace-scoped runtime selection; omitted runtime is Codex |
| `runtimes` | POST `/control/runtimes` | Host runtime availability and explicit capabilities |
| `archive` / `archive-session` | POST `/control/archive` | Exact archive/stop receipt; history retained |
| `message` | POST `/control/message` | Durable acceptance, duplicate flag and pinned turn options |
| `start` | POST `/control/start` | Start existing non-archived identity; no duplicate writer |
| `interrupt` | POST `/control/interrupt` | Interrupt the exact active or suspended native turn |
| `native` / `native-items` | POST `/control/native` | Bounded content baseline/replay after an optional cursor |
| `models` | POST `/control/models` | Bounded provider-owned model catalog after an optional cursor |
| `directories` | POST `/control/directories` | Bounded names-only workspace directory page (optional `kind` filter, exact `total`, `allowedWorkspaces`-confined for App Grants) |
| `respond` / `respond-native` | POST `/control/native/respond` | Exact current approval/input response receipt |
| `wait` | POST `/control/wait` | Between-turn outcome, timeout or unavailable |
| `watch` | GET `/control-events/` | Absolute snapshots over typed NDJSON |
| `external` | GET `/control/external` | Prepared external native status; no lifecycle rights |
| `watchExternal` / `watch-external` | GET `/control-events/external` | External absolute snapshots, separate from managed rows; the CLI encodes them as snapshot and renewal frames |
| `watchNative` / `watch-native` | POST `/control-events/native` | Cursored native item frames with explicit resync |
| `watchTranscript` | POST `/control-events/transcript` | The stored conversation of a session on any machine: its recent end, then every change by message id |
| `selection` / `select` | POST `/control/selection` / `/control/selection/update` | Revisioned defaults, compare-and-swap between turns, or while no owner runs (Claude native, Antigravity, OpenCode) |
| `permissionRead` / `permissionUpdate` | POST `/control/permission` / `/control/permission/update` | Observed permission mode with its observation time; replacement checks the observed value |
| `attachmentBegin/Chunk/Finalize/Cancel/Read` | POST `/control/attachment/<operation>` | Bounded authenticated PNG/JPEG transfer and preview |
| `steer` / `steeringOperation` | POST `/control/turn/steer` / `/control/turn/steering-operation` | Exact active-turn input and durable receipt |
| `messageOperation` | POST `/control/message/operation` | Caller-scoped retained message UUID → exact native turn/outcome |
| `history` | POST `/control/history` | Bounded provider-owned history page |
| `compact` / `contextOperation` | POST `/control/context/compact` / `/control/context/operation` | Native compaction admission and completion evidence |
| `fork` | POST `/control/fork` | Same-workspace native fork with a new managed identity |
| `session.idle` / `session.sleep` / `session.wake` / `session.pin` / `session.chat` | POST `/control/session/{idle,sleep,wake,pin,chat}` | Idle proof (`read`), reversible sleep with optional `forcePolicy`, wake, pinned flag, and per-session inter-agent chat override (`write`, default-deny for App Grants); all five forward across fleet peers |
| `external.discover` / `external.adopt` | POST `/control/external/{discover,adopt}` | Host-local bounded external thread discovery (`read`, timeout 15 s, no host `path`/`lastMessage`; `title` is the provider's own conversation name — Antigravity's `conversation_summaries.title` — and `null` until the provider names it, and for Codex and Claude) and cold/takeover adopt (`write`, timeout 30 s, requires `(confirmWriterPid, confirmWriterStartTime)` for takeover); `managed` callers forbidden, default-deny for App Grants |

The service uses the unversioned prefix `/stitchmux/control`, envelope revision **current** and sole
native stream profile **stitchmux-native**. There is no numbered dispatcher, compatibility client or
text-only alias. Request input schemas (exported by `@stitchmux/client` for typing and optional
local validation, enforced by the daemon on ingress with `400 VALIDATION_ERROR` and
`unrecognized_keys`), envelope/cursor format guards, and persisted trust stores remain `.strict()`;
wire-output, stream-item, and standalone client-frame schemas strip unrecognized additive fields so
an auto-updated daemon does not break `N-1` `@stitchmux/client` consumers (see
[2026-12-08-control-response-additive-tolerance.md](../decisions/2026-12-08-control-response-additive-tolerance.md)). See
[native content and turn controls](native-content-and-turn-controls.md) for the current model,
attachment, content-replay, steering and context contracts.

`create` accepts an absolute workspace, a legal registry name, explicit native flags and a
caller-generated immutable request UUID. The workspace is normalized before the request fingerprint
is persisted. It reuses the same pending/promotion transaction as `stitchmux new`; a lost reply or retry
reconciles the stable registration generation and cannot mint a second writer. Reusing the request
UUID for another name, workspace or flag set is `IDEMPOTENCY_CONFLICT`. Create receipts in
`control/create-requests.json` are retained for a 24-hour idempotency window while the registered
session exists, pruned automatically on session removal, receipt reads/writes, daemon startup and
periodic cache prune; the 256-receipt capacity counts live non-expired receipts and evicts the oldest
`failed` receipt if needed so failed attempts cannot starve live session creation. `archive` marks the exact
identity before stopping its process group, so healing and routing stop while registry and provider
history remain available for deliberate resume.

`workspace` and session `dir` describe an execution directory, not a Product Project, Repository,
Checkout identity or harness workspace membership. Create accepts an existing directory without
requiring a Git root; multiple exact sessions can share that directory. Normalization belongs to
create idempotency, while fleet transport preserves the registered directory unchanged. Neither
normalization nor path-prefix matching establishes product membership or grants control authority.

Product-to-repository membership is explicit and many-to-many. A private companion repository may
belong to the same product; consuming a dependency does not automatically make it a member.
The consumer owns that private catalogue, independently of harness project labels. StitchMux exposes
execution facts and exact session identities, not a project registry or inferred membership.

An optional `runtime` selects Claude, Codex or native OpenCode independently of inference selection.
Custom is discoverable but unavailable until the published optional harness is integrated and
verified. Native OpenCode stores its native continuation separately from the managed UUID; all
existing exact target fields remain required. Runtime/selection changes conflict with the original
request ID. Every `create` receipt (including Codex with omitted or explicit `runtime`, native
forks, and duplicate retries) carries `driverCapabilities` computed from the registered session,
matching `session.get` and `native_items`. See [managed runtime drivers](managed-runtime-drivers.md)
for capabilities, native protocol budgets and the supported host configuration boundary.

A Claude create can select a named host profile with `profile: "work"`. The host resolves it
before registration and returns the name in the receipt. A retry keeps its original account
binding and a native fork inherits its source's binding. A delegated create cannot select another
account. For host-scoped `model.list` requests the same field selects the profile whose offerings
are requested. Session-scoped model reads use the session's own profile.

An optional `launchRecipe: { id, revision }` selects an execution-host definition. In that form
caller flags must be empty: native flags, an optional existing session `envFile`, required
environment variable names and model-provider configuration are all owner configuration. The host
validates the native allowlist and environment availability before writing a receipt, reserving a
registry generation or spawning Codex, then fingerprints the canonical recipe digest with the
request. Unknown, removed, changed or unavailable definitions return the generic
`LAUNCH_RECIPE_UNAVAILABLE`; the owner log retains the exact cause. A same-ID retry can only
reconcile the accepted digest and one writer.

The session persists `{ id, revision, digest, capabilities, collaborationMode? }` beside the already-existing resolved
`flags` and `envFile`. App Server bootstrap, provider restart and daemon reconciliation revalidate
that immutable host definition before spawn and resume the same UUID. Create receipts, managed rows
and native snapshots may carry only that safe metadata. Recipe fields, paths, environment names and
values never cross the control boundary. Recipe-less create omits the field and keeps the existing
behavior. The rationale and failure model are recorded in
[server-owned control launch recipes](../decisions/2026-08-29-server-owned-control-launch-recipes.md).

The permission mode is read and replaced by a pair of operations, because a capability declared and
served by nothing is a promise: `runtime.list` reported `permissionModes` while the plane had no
operation for it. The runtime owns the value and there is no register beside it. Replacement carries
`expectedMode`, not a revision — a revision would version our own record of intent, while the thing
a caller must not do blindly is overwrite a mode changed somewhere other than through us, and only a
comparison against the observed value catches that. `native` is null while the runtime is not live,
because not knowing the mode is a different answer from running without one, and the receipt reports
the mode read back afterwards rather than the one requested. `supported` reports the modes the
runtime accepts rather than assuming a set.

The spend of a completed turn is a `usage` record in the content stream, at item id
`<turnId>:usage`, its numbers a JSON body — one place for every runtime, because that is the surface
consumers read. The body declares its `scope`: `run` for Claude native and Custom, `session` for
Codex, `last-assistant-message` for OpenCode. Declared rather than inferred from the shape of the
numbers, since a per-turn figure read as a session total is wrong by every previous turn.

`modelSelection: { provider, model }` is separate from the launch recipe. One authenticated host
profile can launch different catalog models without one recipe per model. Typed selection refuses
caller flags; the selected provider must match effective native host configuration. OpenAI model
selection is checked against the native catalog before a create receipt or registry mutation.
The catalog is the only authority on which model keys exist: `modelSelection.model` is bounded and
refuses whitespace and control characters, never a character allowlist — an allowlist is a second,
staler authority that refuses keys the runtime itself publishes.
Validation is a bounded metadata read, not a conversation. The selection is included in the create
fingerprint, durable session, launch stamp and immutable create receipt. A same-ID retry
with another selection is `IDEMPOTENCY_CONFLICT`; an accepted identical retry reconciles without
depending on catalog availability. Native start/resume passes the exact selection and checks the
provider's response. Revisioned `selection` in status describes future-turn defaults; `nativeSelection`
is separately sourced from native admission/settings or assistant evidence, never from that desired
default. Calls without selection retain
the native default and existing known-model recipe behavior. Custom-provider configuration remains
host-owned; this interface does not aggregate or proxy external inference services.

An optional recipe `collaborationMode` selects only an installed App Server preset. Before each
managed `turn/start`, including deferred delivery and delivery after restart, StitchMux
reads `collaborationMode/list`, verifies the requested mode and combines the preset with the loaded
thread model. It sends `developer_instructions: null`, which delegates instructions to the
provider's built-in preset. Missing support returns generic `COLLABORATION_MODE_UNAVAILABLE` before
pickup intent or turn acceptance; the owner log keeps the exact probe failure. The existing native
pending request and exact response contract remains the sole input path. See the
[managed collaboration policy decision](../decisions/2026-08-29-managed-codex-collaboration-policy.md).
The accepted turn model always wins over `preset.model`: a Plan preset may supply mode and effort,
but cannot replace that model. Provider/authentication changes still require another runtime.
Create admission checks immutable identity; later turns use their own durably pinned options.

`message` requires a caller-generated immutable UUID. Retrying
the same sender/target/body/defer/notBefore/task with that UUID returns `duplicate: true`.
Reusing it for different content or identity is `IDEMPOTENCY_CONFLICT`. Acceptance means stored,
not delivered or completed. Existing delivery gates hold messages during busy turns, approvals,
input requests, partial composers and ambiguous native pickup. The API never types into those UI
states. `session.get` projects a native session's `ControlRow` from the session's own runtime status file at
read time, the same file `stitchmux wait` and `native.read` read; so once `wait` reports a turn
ended, `session.get` reports that turn ended (`turn.status`, `turn.error`) too. `session.list` and
`watch` rows follow the daemon's observation pass (every 2 seconds) and are also refreshed by any
`session.get` of that session (`src/control/publisher.ts` `upsertNativeSession`).
When delivery is actively held, the daemon surfaces an optional `deliveryHold` object
(`{ messageId: string | null, kind, reason, since }`, omitted when no active hold exists) on
`ControlRow` (`session.list`, `session.get`, `watch`, cleared on stale expiry),
`ControlNativeSnapshot` (`native.read`, `watchNative` via a live hold watcher), and
`ControlMessageReceipt` (`message.send` when a live hold matches the message or active hold);
`ChatHoldKind` classifies the cause (`working`, `queued-input`, `menu`, `input-busy`, `not-drawn`,
`rate-limited`, `human-typing`, `not-settled`, `sleeping`, `other`). `interrupt({target,generation,turnId})` requires the exact session identity, observer
generation and in-progress native turn ID. Working, waiting-approval and waiting-input are
cancellable; stale generation, unknown/idle state and a different turn refuse. The existing owner
rechecks before native cancellation and never answers or accepts an approval/input request.
Native acknowledgement means accepted cancellation, not terminal completion. Observe the exact
message operation or terminal stream event for completion. OpenCode retains an accepted interrupt
receipt for an idempotent repeat; an uncertain acknowledgement is never automatically replayed.
Codex native CAS refuses a turn that has already settled.

`native` projects assistant text, provider-public reasoning summaries, tool type/status, numeric
usage, terminal lifecycle and exact pending requests. Each tool record/history entry has a shared
typed `tool` observation; lifecycle completion alone never implies success. User messages belong to
authenticated `history`, not the hot content feed. Commands, output, diffs, arbitrary tool payloads
and credentials are not copied. Pending approvals may include bounded native filesystem patterns
needed for informed authorization; this explicit scope is separate from raw tool input.
Generation/sequence cursors return `records` for retained replay
or a bounded `baseline` with `reset=initial|generation|gap|context`. There is no old `items` field.

`models({ runtime: 'antigravity' })` discovers the host's model choices over ACP. The daemon
opens a temporary metadata session, reads its model and thought-level options, and closes it
without submitting a prompt. Effort choices describe the active model only. The result is
cached separately from Codex; discovery does not create a managed session.

`models({ runtime: 'claude' })` prefers a catalog published by a live native Claude session in the
same profile. When no live session is running in that profile (including when only stopped or
archived native sessions remain on disk), StitchMux probes the installed Claude runtime directly
and returns a fresh `live` catalog; it falls back to the newest stopped session's catalog marked
`stale` only when the probe fails (never on caller abort or unsupported host). Concurrent callers
share one in-flight probe per profile whose lifetime is detached from any single caller's abort
signal and bound to daemon shutdown. Create-time Claude model validation uses the same authority
order (live session → host probe → stopped-session fallback → cannot judge).

On managed Antigravity creation and resume, the ACP driver supplies the native conversation ID.
The owner builds both the runtime projection and the content buffer from this admitted session and
flushes the initial content snapshot before advertising readiness. `native_items` can then read the
first frame immediately after `create_session`. A different native conversation ID is refused.

`models({})` reads the native App Server catalog before the first conversation, with no managed
target or registry row. An optional `launchRecipe: { id, revision }` selects host-owned configuration;
a host-catalog env source must be absolute or home-relative, not workspace-relative. StitchMux starts
one short-lived metadata App Server with the existing native flags/session-environment mechanism,
connects once it accepts connections — the socket path appears at `bind()` before the server
listens, so a refused or vanished endpoint is retried until the caller's signal or the provider's
exit, and any other refusal stands —
initializes it, reads `config/read` and `model/list`, then closes the socket and reaps its entire
process group through `stitchkit/process` with `ownerLoss: 'terminate'`. A native guard owns the
group and kills it when its inherited kernel channel closes after owner death, including SIGKILL;
JavaScript disposal is used for normal completion and cancellation. The guard adds one process
per metadata read. The narrow `stitchkit/process/bootstrap` (`bootstrapPackageProcess`) runs before CLI
dispatch and claims only the package's own invocations, so the full process runner stays behind a lazy import.
An unavailable guard refuses the catalog before provider startup. Release-bundle tests cover
catalog reads and owner loss without installed dependencies beside the bundle. It never calls `thread/start`
or `thread/resume`. Failure retains only the last
bounded diagnostic in owner-only `control/catalog-diagnostic.json` (0600), never in the response;
an in-process caller also gets the reason as the error's `cause`, which the wire envelope omits.

That read outlives the call that asked for it. A metadata App Server's cold start can exceed a
single call budget on a loaded host, so each host catalog read carries its own 60 s background
budget and keeps the last answer per input with `source.observedAt` and `freshness`. Within ten
minutes of `source.observedAt` a call returns the cached copy immediately as `live`. Once the
ten-minute window expires, callers wait up to seven seconds on one deduplicated live refresh so
strict callers receive `live` on the first call whenever the host probe responds in time, and
degrade honestly to `stale` only if the probe fails or outruns that seven-second wait while the
single 60 s background read continues. A call that finds no answer yet waits seven seconds and is
then refused as `UNAVAILABLE` with a message that says the read is still running. Pre-aborted
callers and closed caches fail immediately without starting a probe, a failed read keeps the
previous answer for the next caller to retry, and recent provider `observedAt` timestamps are
preserved instead of stretching the ten-minute freshness window across cache reloads. Session-scoped
and OpenCode catalogs are not cached: they answer from a runtime that is already running.

An optional exact `target` instead connects to that session's own socket; target and launch recipe
are mutually exclusive. There is no fallback to a machine socket or another session. The returned
`source: { kind: "host" | "session", machine, provider, launchRecipe?, profile? }` names the actual scope;
`target` is echoed only for a session read. Unsupported custom-provider catalogs are refused, never
relabeled from OpenAI picker metadata. The caller supplies no credentials, paths, argv or executable.
Every read uses the existing global read admission and deadline. Other inputs are
`cursor` (opaque, ≤ 4 KiB), `limit` (1–64, default 64) and `includeHidden`; one call returns one
page plus the provider's `nextCursor`, so pagination is deterministic and never loops the
provider internally. Only selector metadata crosses the boundary: preset `id`, native `model` when
reported (use `model ?? id` for create selection), display name, description,
default and hidden markers, input modalities, service tiers and supported/default reasoning
efforts when present. Provider errors, deadline and malformed or oversized pages fail closed as
`UNAVAILABLE`/`TIMEOUT` — no static or local catalog is ever substituted, and a model from a
different runtime is never reported.

Every catalog source requires `runtime`, including the default/explicit Codex host read before
the first chat and exact managed-session reads. Runtime comes from the selected execution adapter,
never the inference provider. Session source runtime/machine must match its target; a mismatched
explicit selector is refused before provider contact. Pagination retains the same source identity.
Missing optional model metadata remains absent, not guessed from the runtime.

`models({ runtime: "opencode" })` instead uses OpenCode's configured-provider catalog, never the
universal model database or an OpenAI picker. Its source identifies the runtime and has nullable
provider because one native catalog can contain several configured providers. Each model row names
its provider. Source/runtime and exact session target must agree; no fallback switches runtimes.

`directories({ path?, cursor?, limit?, includeHidden? })` is a read-only folder-picker operation.
Omitted path means the service user's home; explicit paths must be absolute. Results contain the
resolved `path`, nullable `parent`, and names/paths/kinds (`dir`, `file`, `symlink`, `other`), never
contents, sizes or timestamps. Dotfiles require `includeHidden: true`. Symlink entries are reported
but a symlink in the requested path is refused (`SYMLINK_REFUSED`). This is same-user convenience,
not a filesystem sandbox or an adversarial path-swap security boundary.

The listing scans at most 20,000 entries, returns at most 512 (default 128) within 240 KiB of entry
data, and shares the four-reader, five-second budget. The opaque cursor binds path, hidden selector,
a directory version and last name. The version digests the directory's stat identity together with
every scanned name and kind: a directory's mtime comes from the kernel's coarse clock, so an entry
added within the same tick leaves the stat unchanged and only the names reveal it. Changed
directories yield `STALE_CURSOR`, requiring a fresh listing instead of silently skipping entries. Errors include `NOT_FOUND`, `NOT_A_DIRECTORY`,
`PERMISSION_DENIED`, `DIRECTORY_TOO_LARGE`, `DIRECTORY_UNRESPONSIVE` and `INVALID_CURSOR`; messages
do not leak another path.

A listing has its own four-second deadline (`src/control/directoryDeadline.ts`), under the read
budget. A system call cannot be cancelled, and on a Mac without access to a protected folder
(Desktop, Documents, Downloads, iCloud Drive, `/Volumes`) `opendir` blocks until a person answers
the system dialog. At the deadline the call ends with `DIRECTORY_UNRESPONSIVE` (504, retryable) and
frees its read slot while the call stays blocked underneath; the message names the macOS permission
dialog for those folders. A path still blocked is refused at once without a new system call, and at
most four listings may be blocked at a time. A folder macOS has refused outright reaches the listing
as `EPERM` and is answered `PERMISSION_DENIED`, naming Privacy & Security.
Listing is advisory: create still accepts any accessible absolute workspace, not a listing whitelist.

`respond` addresses the exact target, projection generation and current request ID. Approval
decisions are restricted to the provider-advertised simple choices: `accept`, `acceptForSession`,
`decline` or `cancel`; structured policy amendments are not exposed. Input answers must cover the
exact question ID set; a question that offers options and no free answer takes only one of them,
and one that declares a single answer takes exactly one. A private same-user mailbox forwards the
command to the session's owner, which responds over the same connection that received the request.
Claude, Codex and OpenCode owners apply it through one reader (`answerNativeCommand`,
`src/runtime/response.ts`): the receipt is `uncertain` before the runtime is told and `submitted`
after, so a lost acknowledgement is never replayed. A refusal names its reason —
`projection-generation-mismatch`, `request-is-not-pending`, `request-kind-mismatch`,
`decision-is-not-available`, `answers-are-required`, `question-id-mismatch`,
`answer-is-not-available`. For Codex, `submitted` means the JSON-RPC response was written;
`serverRequest/resolved` remains the provider's separate resolution boundary. A timeout returns
`uncertain`, never false delivery.

`wait` is native-runtime-only and requires an observation made after the call began. It checks
the delivery cursor and unresolved pickup as well as idle/terminal state: reading inbox does not
cancel a queued delivery. Outcomes distinguish `idle`, `completed`, `interrupted`, `failed`,
`timeout` and `unavailable`. They do not assert that a business task is complete. Client cancellation
only cancels that wait. Deadlines never acknowledge a message or declare a running operation done.

## Reads that used to be only a command

A person's command and a contract operation are two representations of one domain function. `stitchmux whois`,
`search`, `fleet`, `chat log`, `transcript --message`, `msg` and `msg sent` read the flags and
print; a program gets the same answer by name, the same object that the command prints under
`--json`. The schema of this answer is printed by the command under `--schema` from one table
(`src/commands/answerSchemas.ts`) that reads it from the contract itself; a test compares what
each command prints with the contract, so a command cannot describe an answer that its
operation does not give. The command grammar — short flags, positional arguments, the words `chat log` and
`msg sent` — stays in `src/commands/help.ts`: it is for the human, while the meaning of the request is checked by
the operation's input schema.

| Operation | Answer | Domain function |
|---|---|---|
| `identity.whois` | `WhoisAnswerSchema` | `session/whoisFleet.ts` |
| `identity.list` | `WhoisListSchema` | `session/whoisFleet.ts` |
| `watchIdentities` (stream) | `WhoisEventSchema` | `followIdentities` |
| `search` (stream) | `SearchFrameSchema` | `context/searchFleet.ts` |
| `message.read` | `ExactMessageResultSchema` | `context/exactMessage.ts` |
| `letter.list` | `SentListSchema` | `chat/sentLetters.ts` |
| `letter.send` | `SendReceiptSchema` | `chat/sendLetter.ts` |
| `chat.log` | `LogPayloadSchema` | `fleet/chatLog.ts` |
| `watchChatLog` (stream) | `LogFrameSchema` | `readLog` in `chat/logFeed.ts` |
| `fleet.list` | `FleetAnswerSchema` | `fleet/fleetList.ts` |
| `session.stop`, `session.remove` | `ControlStopReceiptSchema` | `session/lifecycle.ts` |
| `session.restart`, `session.keys` | `ControlActionReceiptSchema` | `session/lifecycle.ts`, `session/keys.ts` |

The search request is `SearchRequestSchema`: the command builds the same one from its flags, so the command and the
operation cannot start to mean different searches.

**Search answers in frames.** One answer may be everything a person wrote in a day, in whole
texts — this is larger than any bounded answer. The frames: `conversation`, `match`, `mark` and the
last `end` with which machines were asked and which were not. `collectSearch` assembles from them the object of
`stitchmux search --json`. A stream cut off before `end` is a `SearchStreamCutError`: the reader did not learn
what was asked, and has no right to treat what it received as the answer.

**Search is not executed in the daemon's loop.** The daemon answers about the state of all sessions from one loop;
reading gigabytes inside it is a wait for everything else. The handler is StitchKit's
`createOperationProcesses(...).stream(searchContract, 'search')`: on a call it starts this same
binary with the hidden command `_operation`, which executes `searchContract` through
`runOperationProcess`. A cancellation by the caller terminates the process; no more than two
searches run at once, the third gets `OPERATION_BUSY`.

**The client knows which daemon it is talking to.** The daemon updates itself and on each machine at its
own moment, so the client is often newer than the daemon. The daemon mounts `withContractIdentity`; the client
reads `client.identity()` — the fingerprint of its contract and of the daemon's, per operation. If an operation is not
in `server.operations` — this daemon does not have it; a different digest — the schema changed, and a missing
field means "this version does not send it", not "there is no value". A daemon before 0.90.0 does not know the fingerprint
(`server: undefined`); since 0.90.0 an unknown route is `UNKNOWN_OPERATION` with the operation's name.

**The schema is separate from the code that fills it.** The client is built into one file and must not
pull in journal reading, SQLite and process launching. So the answer schemas lie in modules without
logic (`searchRequestSchema.ts`, `exactMessageSchema.ts`, `messageSenderSchema.ts`,
`fleet/fleetSchema.ts`), and the contract imports only them. The packed-client check fails
if this is broken.

Fleet answers (`identity.*`, `search`, `fleet.list`, `chat.log` with `fleet`) poll the
other machines themselves and name each one that did not answer.

**An operation on another machine's session is executed by that machine's daemon.** `message.read`, `message.now`, `message.cancel`, `session.idle`,
`session.sleep`, `session.wake`, `session.pin`, `session.chat`, `session.start`, `session.stop`, `session.restart`,
`session.remove`, `session.rename` and `session.keys` with a target on another machine
are neither executed nor rejected by the daemon: it passes on the same call — the operation name and the validated input —
to the target's machine (`src/control/peerOperation.ts`). That machine runs `stitchmux _peer-operation <operation>` with
the input on stdin; the program asks its own daemon through the local socket and prints one line —
the answer or a refusal with its code. The transport is the same as for fleet reads: a remote route where it is
configured, ssh otherwise. A refusal by the target machine is returned under its code; a machine whose release does not yet know
`_peer-operation` or whose daemon does not know the operation gives `UNKNOWN_OPERATION` with the operation's name.

Rights are decided where the session is. The target's daemon sees the call as a command line of its own machine —
exactly as `stitchmux stop <machine>:<name>` has always arrived there — so a delegated session
is refused if its machine's rules do not allow it to a command line. A caller through a
declared service (`declared-service`) is not passed on by the daemon: its reach is the machine whose service
authenticated it, and a passed-on call would act on another machine with the rights of its command
line, which nobody gave it there. Such a caller addresses the target machine's service.

**A letter is one function.** `stitchmux msg` and `letter.send` call `sendLetter`
(`src/chat/sendLetter.ts`): who may send, where the name resolves, what is written to the journal and what the
receipt answers are the same for the two roads. The sender is whoever called: a session with its own
credential, a command line (`cli`) or a program on the socket (`service`). `message.send` is
a different operation: input of a managed session's turn from an application, with turn parameters, attachments and
origin; it is not a letter.

**The chat feed as a stream.** `watchChatLog` returns this machine's feed from a cursor that it itself gave:
first the machine's frame, then each line as it is written. These are the frames of `stitchmux chat log --follow` from
the same files; a cursor that the feed did not give is `INVALID_INPUT`, not "from
this moment". Nothing is queued for a reader (`readLog` in `chat/logFeed.ts`): a cursor says where it is, and the
rest is read from the files when it takes the next frame, so a slow one or one that starts from zero is
never refused.

**Older letters.** `chat.log` returns the newest `limit` letters. A page whose letters are
larger than one answer leaves the oldest of them for the next page; `more` says whether older letters may exist, and
a reader stops on it, not on the number of rows. `until` moves that end back to a moment,
inclusive: several letters may share it, so a page begins with the last one of the page before and is joined by
`messageId`. `between` with one `machine:session` keeps the letters from or to it, with two the letters between them;
the addresses are compared in the short form of `shortenSenderLabel`. A fleet answer passes both to every machine.
`cursor` is where this machine's log ended before the rows were read, and `watchChatLog` goes on from it.

# Resident consumption

Install `@stitchmux/client` from npm (`zod` and `stitchkit` are peer dependencies). Import the
browser-safe contract, schemas and helpers from `@stitchmux/client`, and the local Unix-socket
client from `@stitchmux/client/socket`. Importing the package starts no runtime. The command-line
bundle remains self-contained and offline.

```ts
import { currentControlSnapshot } from '@stitchmux/client';
import { createControlClient } from '@stitchmux/client/socket';

const client = createControlClient();
const stop = new AbortController();
try {
  const stream = await client.watch.withOptions({ signal: stop.signal });
  for await (const snapshot of stream) {
    const current = currentControlSnapshot(snapshot);
    // Render current.sessions; retain expiresAt, not a locally extended TTL.
    console.log(current.status, current.sessions);
  }
} finally {
  await client.close();
}
```

Create and follow an owned workspace without polling provider history:

```ts
const catalog = await client['model.list']({}); // no conversation required
const choice = catalog.data.find((model) => model.isDefault);
if (!choice) throw new Error("No model available");
const created = await client['session.create']({
  requestId: crypto.randomUUID(), name: "worker", workspace: "/absolute/workspace", flags: [],
  modelSelection: { provider: catalog.source.provider, model: choice.model ?? choice.id },
});
const native = await client['native.read']({ target: created.target, cursor: null });
const feed = await client.watchNative.withOptions({
  target: created.target, cursor: { generation: native.generation, sequence: native.sequence },
}, { signal: stop.signal });
```

Selecting a host recipe sends only its safe immutable reference:

```ts
const created = await client['session.create']({
  requestId: crypto.randomUUID(),
  name: "worker",
  workspace: "/absolute/workspace",
  flags: [],
  launchRecipe: { id: "provider-a", revision: "r1" },
});
console.log(created.launchRecipe); // id, revision, digest, public-safe capabilities/mode
```

One possible execution-host declaration is:

```json
{
  "launchRecipes": {
    "provider-a": {
      "revision": "r1",
      "envFile": "~/.config/stitchmux/provider-a.env",
      "flags": [
        "-c", "model_provider=\"provider-a\"",
        "-c", "model_providers.provider-a.name=\"Provider A\"",
        "-c", "model_providers.provider-a.base_url=\"https://api.example.invalid/v1\"",
        "-c", "model_providers.provider-a.env_key=\"MODEL_SERVICE_TOKEN\"",
        "-c", "model_providers.provider-a.wire_api=\"responses\""
      ],
      "environment": ["MODEL_SERVICE_TOKEN"],
      "capabilities": ["external-provider", "responses", "input-requests"],
      "collaborationMode": "plan"
    }
  }
}
```

The env file contains the value and never crosses the API or appears in process argv. Changing any
definition field requires a new revision for new calls; accepted receipts and sessions additionally
pin the computed digest. Machine configuration changes require the normal daemon restart before the
control service accepts the new definition.

`close()` releases this client's connections. Iterator return and `AbortSignal` also release a
subscription, including a quiet stream or an iterator not yet consumed. Both contracts use
StitchKit's configured HTTP client. Unary calls use a finite Unix transport; subscriptions use
a separate streaming Unix transport. The header deadline ends at response headers, while caller
cancellation remains attached through body ownership. Both retain framework validation and framing;
there is no custom HTTP parser, stream decoder, cancellation shim or application event engine.

`createControlProxy()` exposes the same unary contract as a peer-free StitchKit `ServiceDef`.
`createToolInvoker(proxy, { transport: 'MCP' })` exercises canonical tool dispatch; an application
can pass the proxy to its own MCP/agent mount. Authorization is always checked at the daemon,
not trusted from an in-process tool context. Close the proxy with `proxy.close()`. StitchMux does not
install an MCP server into existing provider sessions or change Desktop configuration.

# Declared service and native stream binding

When the StitchWire route has a `serviceDirectory`, the StitchMux daemon serves
`stitchmux.control` at `POST /invoke` on its existing, same-user control socket. The local Wire
agent authenticates the calling node. The public SDK validates the envelope and attaches
the caller to the request. StitchMux checks the local grant and dispatches as a
`declared-service` principal through the ordinary control handlers and mutation admission.
The envelope is the only way a request becomes a service call: no header on the socket names a
caller, so a same-user process that sends one is still this machine's local caller.

Configure the agent's `services.descriptors` with the absolute path to
`stitchmux.control.declaration.json` inside the private service directory. StitchMux writes the
declaration and the sibling `stitchmux.control.json` from its running version and contract.
The operator owns the sibling `stitchmux.control.callers.json`. For example,
`[{"caller":"host-a","scope":{"kind":"service-read"}}]` grants reads. A write requires
an entry with `"scope":{"kind":"operation","operation":"letter.send"}`. StitchMux rereads the
file every five seconds. A missing or invalid policy withdraws the grants. Stopping the daemon
withdraws its declaration. Outbound command routing works independently of this service.

**The service is the contract, and each operation says what it does.** The declared service carries
every operation of `controlContract`, and each one declares in `effect` whether it is a `read`
or a `write` (`effect` on each endpoint in `src/control/schema/contract.ts`; the daemon projects its
descriptor from them in `src/control/wire/descriptor.ts`). There is no default — an operation that says
nothing does not compile — because the failure this replaced was a silent one: a transport kept its
own list of reads beside the contract, written at one release, which called every later operation a
write, and the descriptor built from it was never regenerated, so every operation added after it was
absent from the service on every machine, with nothing saying so.

- A `read` changes nothing on the owner, so a grant to read the service admits it without naming it;
  a `write` needs a grant naming it. Idempotent is not read: `session.archive`, `letter.send`,
  `daemon.performance.configure` and every lifecycle operation are writes.
- The daemon holds the boundary itself: the ingress dispatches only operations its descriptor
  declares, and a `declared-service` caller is answered `FORBIDDEN` (403) for anything else on the
  socket — the contract identity, the event streams, the peer reads.
- Every operation is a POST with a static route and a unary JSON answer, the only shape a service
  descriptor carries (`test/control-service.test.ts`); a parameterised route or a stream would make
  the projection refuse the whole service.

The npm package `@stitchmux/client` (built by `scripts/package-client.ts` through StitchKit's
`buildClientPackage` from `stitchkit/files/packaging`) has three code entry points and two
exported JSON files. The root (`src/client.ts`) exports the contract, the schemas, `refusals`, the
resident status frames and `createInjectedControlClient` for a caller's transport, and loading it
runs no Node code: a browser imports it as it is (`test/client-browser-entry.test.ts`;
StitchKit bundles the installed root with its peers and checks its exports in a VM without Node globals).
`./socket` (`src/client-socket.ts`) has `createControlClient` for the local daemon socket, which
reads the machine's configuration and loads the Unix transport; `./monitoring` exports the
monitoring snapshot reader. `buildClientPackage` builds all entry points over one module graph with
shared chunks, keeps `zod` and `stitchkit` as peers, replaces the root `package.json` import with
`{ version }` via `replaceModules`, refuses CLI/daemon/self-re-exec modules (`src/util/env.ts`; the
default state root takes its home directory from `src/util/home.ts`) via `forbiddenModules`,
checks module names in declarations and across the browser graph, normalizes declarations for
ESM and proves the installed archive in Node and Bun plus a
strict consumer typecheck (`proof.typecheck`, including `@ts-expect-error` assertions for narrowed
refusals and operation effects) under both `bundler` and `NodeNext`. `scripts/package-client.ts`
also writes `client.sha256` beside the tarball, and the GitHub release carries both. The package
exports `./native-stream.json` and its own `./package.json` via `exportedFiles`: each operation's
`effect` travels with `controlContract`, and the package version is the service revision, so a node
serving a descriptor from an older client says which release that is. `scripts/verify-client.ts`
checks the archive hash against the build result and runs StitchKit's browser proof on a
consumer of the installed root for prebuilt archives and registry installs. It also checks archive
privacy, StitchWire descriptor projection
from the installed package, and runtime `refusal()` checks for `session.sleep`. The package grants
nothing and opens no connection. The operator owns the transport's socket path, node binding,
credentials and exact service/revision/operation/effect grants.

`message.cancel` withdraws one letter the caller itself queued and that has not been delivered. The
mechanism was already there — a cancel tombstone in the ack log — reachable only from the command
line, so a consumer's stop button answered "nothing to stop" about a letter it had sent and that was
sitting waiting for a turn boundary. By id, and only the caller's own (and within the caller's App
Grant session scope when targeting a managed session). Its five outcomes stay apart because they ask
different things of a caller: `cancelled` will not arrive, `delivered` already has, `undeliverable`
never did and never will — the recipient session was removed while the letter waited, and reporting
that as a delivery would credit a letter nobody read — `unknown` is no such letter here, and
`not-yours` is one that exists and belongs to someone else (or outside the grant's session scope) —
said plainly rather than disguised as `unknown`, which would make a permissions answer look like a
missing one. Both deferred/dated and immediate (`defer: false`) letters are withdrawable while still
unacked / behind the recipient's delivery cursor, and while held in a native runtime's `intent`
pickup before owner dispatch starts (`input.json` in `queued` phase or absent — e.g. held by
`input-busy`,
`human-typing`, `menu`, or `not-drawn`). Native withdrawal runs under the session's admission lock
in crash-safe order (`clearRuntimeInput` → `cancel` ack → `clearChatHold` → unadmitted
`message.operation` cleanup → per-recipient pickup removal) and wakes observation and delivery so
`deliveryHold` clears immediately and queued follow-up mail proceeds; once native dispatch has
started (`dispatching`, `uncertain`, or `accepted`) or a non-native TUI pickup has been pasted,
`message.cancel` reports `delivered`. A letter that waits on another machine is withdrawn there: the optional `target`
names the session it waits for.

`message.now` (`POST /message/now`, `effect: 'write'`) has one waiting letter read now, by the `target` it waits for
and its id: the same letter, not a second one ([peer-routing.md](peer-routing.md)). Outcomes: `now`, it goes into the
running turn or starts one; `next`, the program of the session takes nothing while it works, so it comes when the turn
ends; the others are those of `message.cancel`. The session that sent the letter may ask, and the person at the
machine; an App Grant only for its own letters. Asked twice, it changes nothing. A letter on another machine is hurried
by that machine's daemon.

A letter that joined a running turn has no turn of its own. `message.operation` names the turn it is in as `admitted`,
and once that turn has ended, how it ended.

`message.pending` (`POST /message/pending`, `effect: 'read'`, covered by `service-read` and App
Grant session scoping) lists all undelivered, uncancelled letters waiting for one managed `target`
in planned delivery order (unadmitted active native `intent` pickup → immediate `defer: false`
Track A → due conditional `defer: true` Track B → future `notBefore` ascending), returning
`{ items: [{ messageId, ts, from, body, defer, task, notBefore, cancellable, hurryable }] }` where
`cancellable` shares `canCancelControlMessage` with `message.cancel` and `hurryable` shares `canHurryLetter` with
`message.now` (`false` for a letter that already breaks in, absent from a machine that does not know it yet). `turn.interrupt` runs under a
dedicated per-session `interrupt/<session>` mutation key without holding `withSessionRegistryLock`
across mailbox polling and wakes delivery/observation on acceptance, so concurrent or back-to-back
`turn.interrupt` + `message.send({ defer: false })` proceed without `429 BUSY` and preempt queued
`defer: true` mail cleanly.

`transcript.read` answers a bounded window of a session's conversation — the newest `tail`,
everything after a `cursor`, or a page `before` a line — with the same builder and the same cursor
the `transcript` command uses, so a consumer pages through one conversation rather than two views of
it. It exists because a consumer watching several conversations was paying a process launch per
question; the read itself costs its window rather than the file (see the transcript index), and this
removes what was left. The window is bounded in the request schema, so an over-large ask is refused
by name instead of by a transport size error after the work is done.

`transcript.image` returns one picture of a conversation by the address a message gives it. Messages carry
no bytes, so a reader asks for a picture when it shows it
([transcript-adapters.md](transcript-adapters.md)).

`watchTranscript` is the same conversation as a stream (`src/context/followTranscript.ts`), so a
consumer does not ask again on a timer. It sends the recent end, then only messages that are new or say
something else, and with each the totals of the whole conversation. The consumer sets the pace: the next reading starts when the last frame is taken, and
nothing is queued for a slow one. Lines are read again from a fixed one, which moves up as the
conversation grows; a result whose call is above it arrives as a message of its own and the client joins
the two. A local file is watched, with a slow check for a lost event. A session of another machine is
read through its own daemon: one small request asks what comes after the last line, less often while
the answer is nothing.

For managed Codex, `nativeHistory: true` additionally projects saved assistant items, tool observations,
terminal records and client-message bindings from the registered thread. The bounded result carries
an omission count. The live sequence is independent of replay. A consumer merges by item identity
and gives the live stream precedence. The reader omits private reasoning and the original service
initialization turn. A normal reply containing `READY` remains a normal reply.

A `toolImage` request names a turn, an image-view item and an offset in the base64 representation.
The daemon checks the thread metadata in the owning profile and resolves that exact item from its
recorded result. It returns at most 128 KiB per slice with the encoding length and raster media type.
A missing or ambiguous result is unavailable. A filesystem location can never select an image.

The public `controlContract` declares the current operations and their individual deadlines. A remote
wait is capped at 25 seconds inside a 30-second service deadline (`session.wake`, `session.start`,
and native `message.send` stay within their remaining call deadline and refuse `WAKE_PENDING` naming
the stuck stage and elapsed budget; CLI/attach and daemon wake-on-demand run without a transport
deadline and use `WAKE_READY_BUDGET_MS` = 90 seconds). The daemon serves the declared
service itself and projects its descriptor from the contract (`src/control/wire/`). Delivery is never retried by the owner client. If transport
delivery is unknown, the caller retains that uncertainty.

**Refusals come from one table.** `src/control/schema/refusals.ts` declares every refusal with
StitchKit's `defineErrors`: its code, its one HTTP status, `retryable` and a default sentence. A
throw site raises `refusals.errors.<CODE>()` and may give its own `message`; no code is typed as a
string where it is thrown (`test/refusals.test.ts`). The table is exported to clients, so a consumer
shows a code's sentence and branches on its `retryable` without a dictionary of its own.

**The session lifecycle operations declare their refusals.** `session.idle`, `session.sleep`,
`session.wake`, `session.pin` and `session.list` carry `refuses` in `controlContract`: the catalog
codes each handler can reach, on the local path, through the hand-over to the target machine and
through the mutation and admission wrappers. A typed client's `client['session.sleep'].refusal(error)`
narrows `code` to those codes plus StitchKit's own, and a code the operation does not declare does
not type-check (`scripts/client-consumer.typecheck.ts`, under `Bundler` and `NodeNext`). The server holds the
handler to the list: an undeclared code leaves as `INTERNAL_SERVER_ERROR` (500), and the daemon logs
`control operation refused with a code it does not declare` with the code it replaced
(`test/peer-operation.test.ts`), which is how a missing entry, or a target machine on another
release answering with a code this one does not have, shows up. The other operations declare
nothing yet and answer any catalog code. An idempotent
`session.create` may deliberately retry the same immutable `requestId`: the durable create receipt
reconciles one registration generation and one writer. Other mutations require their own exact
idempotency identity or an authoritative read before any caller-selected retry.

Operation IDs are dot-delimited authorization identifiers and satisfy
`^[a-z0-9][a-z0-9._-]*$`. The published client is generated directly from `controlContract` and accepts
an injected fetch implementation. There is no second operation catalog, descriptor copy or legacy
translation path inside StitchMux.

Native updates use a separate fixed stream producer, not unary polling. An allowlisted profile is
created with `createStitchMuxNativeStreamProfile(<absolute standard stitchmux executable>)`. The standard
installer writes that executable as a POSIX `/bin/sh` shim with absolute Bun and bundle paths and
replaces it atomically. It therefore runs with the profile's empty environment; `PATH`, a
caller-authored wrapper and copied argv are not prerequisites. Bundle upgrades and rollback retain
the same stable executable while atomically replacing the bundle it launches. Every other field is
owner-fixed: command `control-native-stream`, no caller argv, one strict target on bounded stdin,
no inherited environment, stable-cursor NDJSON, four concurrent producers, a 15-minute deadline
and a 64 MiB total ceiling. The typed stdin request contains the exact target and an optional
owner cursor; it contains no path, executable, credential or operation selector.

Each producer line is exactly `{ channel: "data", data, cursor }`. `data` is a validated bounded
`ControlNativeSnapshot`; `cursor` binds exact target, generation and sequence and is capped at 512
bytes. The producer repeats an unexpired snapshot every two seconds as a heartbeat with the same cursor;
the shared subscription refreshes native lease/settings metadata without manufacturing content sequence.
An expired lease terminates the producer instead of repeating a falsely live frame.
Reconnect passes that cursor back in the next typed stdin request: a matching generation resumes after the sequence, while a new
generation or retained-window miss returns the canonical `generation` or `gap` reset snapshot.
Cancellation aborts the local subscription and closes both Unix transports. No workspace path,
provider credential, arbitrary executable, shell text or consumer-owned parser crosses this API.

The frame budget belongs to the remote transport, not to this project: the transport buffers the producer's
NDJSON at twice its chunk bound and separately refuses a framed chunk whose `data` exceeds that
bound, and both the schema maximum and the default of that knob are 32 KiB. Frames are therefore
measured against 32 KiB of `data` inside a 64 KiB line, and the measurement is taken on the
serialized line rather than on the payload — `data` is JSON inside a JSON string, so content
carrying code is escaped twice over.

A snapshot larger than that has an honest smaller form and is sent in it: oldest records go first,
then baseline entries, both counted into `omittedRecords`; pending requests go last and only when
nothing observational remains, counted into `omittedPending`, because they are the one part of the
frame a human can act on. Shedding pending frees budget, so content is searched again afterwards
rather than staying shed for a reason that no longer applies. A single approval prompt at its schema
maximum is larger than the whole budget, so this path is reachable from legal data alone.

When identity or fixed metadata alone exceeds the budget there is no honest smaller frame, and the
producer refuses rather than emitting a line no consumer can parse. Refusals are one stderr object,
`{ error, retryable }`: structured refusals from the control plane or stdin/cursor validation
preserve their exact catalog code and `retryable` flag (`SESSION_SLEEPING`, `ARCHIVED`,
`SESSION_BLOCKED`, `DELEGATION_REFUSED`, `IDENTITY_MISMATCH`, `NOT_FOUND`, `UNSUPPORTED`,
`FORBIDDEN`, `UNAUTHORIZED`, `INVALID_INPUT`, `VALIDATION_ERROR`, `INVALID_CURSOR`,
`CURSOR_MISMATCH`, `TOO_LARGE` as `retryable: false`; `UNAVAILABLE` and `BUSY` as `retryable: true`),
`FRAME_UNREPRESENTABLE` and `INPUT_TOO_LARGE` are `retryable: false` because a reconnect returns to
exactly the same input, and `STREAM_UNAVAILABLE` (`retryable: true`) is reserved for genuine
transport or daemon unavailability (such as an unreachable socket or truncated stream). Inactive
native sessions that are archived, delegation-stopped, blocked by a current-version lifecycle block,
or sleeping (`sleeping`/`requested`) refuse directly from `nativeFeed` and sibling native control
operations instead of masking those states behind transient `UNAVAILABLE`, while `waking` stays
retryable. `ControlNativeSnapshot` (`native.read` and `watchNative`) also projects optional live
`state`, `turn`, `chatEnabled`, `permissionMode`, and `contextUsage`, and `transcript.read`
populates optional `sender` and typed `envelope` (`TranscriptMessageEnvelopeSchema`: `kind`,
clean `body`, `from`, `peer`, `application`, `channel`, `attributedAuthor`, `onBehalfOf`, `task`,
`messageId`, `reply`, `delivery`) from the single `transcriptJson` builder. An oversized frame does not degrade a consumer — it ends its stream, and the reconnect
that follows fetches the same line again.

# Bounds and freshness

- One existing observation pass every 2 seconds; subscribers create no provider connection,
  pane capture or transcript scan. Native state comes from the session supervisor's prepared file.
- Snapshots: at most 256 rows and 512 KiB, with explicit `omitted`. No transcript or message body,
  private launch settings or provider credentials appear in status DTOs.
- Availability (`live/stale/unavailable`) is distinct from execution state. Native approvals and
  input waits stay distinct. Expiry or clock skew clears positive execution claims. Consumers
  must re-evaluate `expiresAt` while retaining a snapshot; disconnect is not idle.
- Managed status streams begin with a full baseline. Native streams begin with a cursor-relative
  frame and carry an explicit reset when a baseline is required. Pending revisions coalesce to one
  latest notice per reader. Native content replays only its bounded retained window; generation
  changes or gaps explicitly reset it. Provider history is a separate bounded native read.
- At most 32 subscribers (including active resident waits); framework output buffering is at most
  16 framed items per connection. Native stream frames are capped at 64 KiB of line carrying at most
  32 KiB of payload — the transport's bound, not this project's — heartbeats every 2 seconds.
  Unix transport applies physical socket backpressure; no cumulative lifetime cap on a stream.
- Mutations: 8 concurrent globally, 1 per target, at most 256 active target keys, no queue.
  Waits: 16 concurrent, deadline at most 60 seconds. Reads (history, discovery, usage, transcript,
  search and the other read operations): 4 concurrent; the next ones wait for a slot in arrival
  order, at most 64 waiting, each within its own caller deadline
  (`src/control/operations/waitingAdmission.ts`). A read is refused `BUSY`/429 only when 64 already
  wait or its deadline passes while waiting; one client's burst no longer refuses its neighbour's
  read. Inside a read, building an external history snapshot and scanning an external source are
  memory-bound: 2 of each run at once, and the next wait for a slot the same way, within the
  read's own deadline (`src/util/waitingSlots.ts`); `RESOURCE_EXHAUSTED` only past 64 waiting.
  Provider model reads: 4 concurrent with an
  8-second deadline (inside the 10-second `model.list` contract timeout); one page holds at most 64
  models and the declared-service response budget is
  256 KiB. Body/request cap: 64 KiB; client response
  header cap: 16 KiB; shared unary response cap: 1 MiB + 1 KiB to accommodate external snapshots.
  Managed snapshot bounds remain 512 KiB. Client header deadline at most 65 seconds.
- Mutation admission budgets are 60 seconds (create), 30 seconds (start, sleep, wake, external adopt),
  15 seconds (message, archive, stop, restart, remove, keys, pin, chat, permission update), and 10 seconds
  (interrupt, command). A timed-out
  call retains its admission lease until its underlying operation really settles; retries must
  reconcile an immutable message ID. Capacity refusal is `BUSY`/429; draining is 503.

With `remoteTransport.kind` set to `stitchwire`, StitchMux sends the peer, argv, stdin and
deadline directly to the local Wire agent through `@stitchwire/client`. The agent owns the
broker connection, credentials and node policy. A custom command transport can implement the
public StitchKit Unix adapter contract. Both return the same delivery and refusal information.

`RemoteResult.delivery` is independent of command exit: `not-sent` requires local pre-dispatch
evidence or a structured pre-execution refusal; timeout, malformed reply and after-dispatch loss
are `unknown`; a valid command/exec verdict is `received`. SSH exit 255/timeouts are unknown.
Mutating CLI relays warn against blind replay when execution is unknown. The chat outbox alone
retries an immutable envelope through atomic receiver deduplication, including a lost first ACK.

# Daemon lifecycle and verification

`createApplication` orders managed/external projections, local control owner/server, independent
managed/external observation, freshness, delivery and healing schedules. Schedules do not overlap;
healing retains the configured interval. Stop
closes admission and streams, drains up to 5 seconds, then spends at most 2 seconds on forced
cleanup. SIGINT/SIGTERM retain exit codes 130/143 for boot-unit restart policy. `_run`, native
provider writers and tmux sessions are not application resources and survive daemon shutdown.
Operation audit records contain action/outcome/duration, never payloads or capability headers.

The process ledger belongs to StitchKit: `createProcessLifecycleLedger` with an atomic
`createFileStateStore` keeps up to 20 launches in `native-diagnostics/daemon-lifecycle.json`.
`lifecycleLedgerResource` starts after the diagnostic journal's lifetime lock is acquired;
ready is marked after the required resource graph is ready. A normal shutdown, a forced cleanup
and a crash of the previous process are distinguished, and runId is not replaced by the PID. A corrupted ledger
stops startup and is kept for diagnostics. This is a new diagnostic file,
not a migration of the registry, the conversation history or the delivery receipts.

The journal receives a projection of these same lifecycle facts, not an independently computed restart reason.
The process facts give no right to declare provider sessions ready: those are observed separately.

Structured logs go through StitchKit's `createBoundedLogger`: secret fields, URLs with a query,
fragment or userinfo are masked, Error and circular values are serialized safely.
A record together with the envelope is limited to 16 KiB; `ts`, `pid`, `src`, `level` are assigned by the sink.
StitchMux keeps its own JSONL sink, rotation, dynamic threshold and a switchable stderr mirror.
The logger does not replace the metadata-only audit and does not make arbitrary text safe to publish.

`RuntimeWake` uses `createRevisionSignal` for the single waiting runtime owner:
a monotonic revision preserves a notification while it is working, a deadline allows reconciliation,
abort/close releases the wait. Watching the exact command files and filtering output-only
filesystem events stay in StitchMux; provider outputs do not wake their own producer.

StitchKit 0.70.5 owns cooperative HTTP stream cancellation when admission closes. Native feed
sources receive their existing signal and finish before the server resource reports closed;
consumers do not have to abort first or install a separate shutdown wrapper. Finite requests keep
their drain budget, and uncooperative cleanup is still reported as pending/failed. The native
stream regression and real-provider acceptance keep a reader subscribed during daemon replacement
and require a clean self-report plus preserved session/message identity, not merely healthy restart.

### Exact message correlation

The declared service operation `message.operation` (effect `message.read`) and both typed clients'
`messageOperation({target, registrationGeneration, messageId})` expose retained native receipts.
Request/response are capped at 8 KiB each; the descriptor deadline is five seconds. `message.send`
still means durable queue acceptance only. Persist the create receipt's target/generation and your
message UUID, then read the operation without replaying a mutation:

```ts
const operation = await client['message.operation']({ target, registrationGeneration, messageId });
if (operation.outcome === 'available' && operation.evidence?.state === 'completed') {
  // Join native content/history by this exact turnId, never by text or sequence order.
  const turnId = operation.evidence.turnId;
}
```

`outcome` is `available`, `expired` or `unavailable`; only available results carry `evidence`.
Evidence contains `state`, `nativeSession: {runtime,id}`, `turnId`, `observedAt` and `expiresAt`.
Queued/uncertain states have no proven turn ID; admitted/completed/interrupted/failed do. Preparing
acceptance is publicly uncertain. Native bootstrap/other-caller turns need not have an accessible
binding. An unauthorized caller, wrong generation, missing/corrupt/evicted record gets unavailable.

These are durable last-observed receipts, not provider-liveness claims. Reads are bounded metadata
only and never call a provider, scan history or repair/replay. When a non-terminal receipt exists
and the session's active `input.json` is already in `accepted` phase for the same `messageId`
(`kind: 'message'`), `message.operation` projects the owner-confirmed `turnId` and `continuations`
read-only without waiting for the next delivery pass. Retention is 256 records per managed
registration, at most 512 KiB, and up to seven days after terminal completion (capacity may evict
terminal rows sooner). Pending rows are not evicted. Inbound peer letters (`managed` and
`codex-app` senders) are recorded with `visibility: 'session'` during native delivery so callers
already authorized to observe the recipient session (`service`, local host `cli`, or an active
in-scope `app-grant`) can correlate `messageId -> turnId` (and `continuations`), while non-peer
control/CLI receipts remain strictly caller-isolated and native bootstrap (`READY`), autonomous
wakeups, and slash commands (`kind: 'command'`) never receive a `messageId` binding.
`ControlNativeSnapshot.turn` also carries an additive optional `messageId` whenever the active or
latest non-autonomous turn matches an accepted `message` input or retained receipt. See the
[decision](../decisions/2026-08-30-public-message-native-turn-correlation.md) for crash ordering.

Automatic updates return a verified-installation outcome to the healing schedule. A subsequent
event-loop turn requests the normal SIGTERM/exit-143 path, allowing that schedule to settle before
drain; the existing boot unit starts the new artifact. The daemon never awaits a service-manager
restart of itself. Manual CLI updates retain their ordinary service-manager restart. The bundled
daemon regression in `test/daemon-update.test.ts` verifies install, clean shutdown and restart.

Tests: `test/control.test.ts`, `test/control-lifecycle.test.ts`, `test/control-models.test.ts`, `test/codex-owned-connection.test.ts`,
`test/control-client-bundle.test.ts`, `test/monitoring-daemon.test.ts`
and `test/bundle-selfcontained.test.ts`. `scripts/verify-client.ts` installs the SDK
by version into an empty consumer, runs Bun and checks both TypeScript resolution modes without
`allowImportingTsExtensions`. CI repeats this check against public npm. Explicit provider E2E: run
`scripts/codex-owned-runtime-probe.ts`, then
`scripts/codex-control-lifecycle-probe.ts <isolated-config>`,
`scripts/control-native-e2e.ts <isolated-config>`, `scripts/control-models-e2e.ts` and the native
safety/recovery probes. These spend
provider usage and only target isolated test sessions; the model-catalog probe is read-only. Rollback to the preceding
native-runtime-capable release removes the new control API
without changing conversation UUIDs, chat storage or ordinary CLI behavior.

`scripts/remote-image-acceptance.ts` exports `remoteImageAcceptance(service, options)` for a typed
service client backed by an authenticated cross-machine transport. Supply a dedicated existing
test workspace and unique fixture prefix; no host names, credentials or transport configuration
are embedded in the script. `models` names a model per runtime (otherwise the first preferred
image model the catalog lists), and `environment` is passed to every create. The sandbox is the
authenticating App Grant's: a sandboxed run authenticates with a grant whose policy sets
`sandbox: 'workspace-strict'`, and for OpenCode its `sessionEnvironment` names the provider key
passed in `environment`, because a sandboxed OpenCode does not see the host's login. It creates and archives exact managed Codex/OpenCode fixtures, uses
explicit conversation-only notification audience, and transfers locally generated PNG/JPEG bytes
only through attachment operations. Acceptance includes image-only input, both multiple-image
orders, same-ID retry/conflict, an input larger than the message envelope and a near-limit image
on each runtime. Native completion is correlated by message ID and registration generation;
bounded history, retained preview and safe native content are checked against that exact turn.
Run against the checksum-verified published client and installed owner for release qualification.

`scripts/control-model-selection-acceptance.ts [stitchmux-entrypoint] [published-client-module]` uses isolated
state and an isolated tmux socket with native authentication. The optional client module is the
extracted, checksum-verified service package's `dist/src/client.js`; supplying it together with the
installed StitchMux entrypoint tests the published boundary rather than only source imports.
It proves empty-inventory service discovery, directory reads,
two catalog models under one profile, native shell execution in Plan, same-ID refusal/retry, and
provider/daemon restart. Tool acceptance requires a completed native `commandExecution` item and
the terminal response, not merely any tool item. Its differing-preset test explicitly substitutes just that capability field
before sending the resulting policy into a real native turn; the installed preset itself may report
`model: null`. The probe records this distinction rather than claiming a provider-advertised mismatch.


# Delegated executors and sleep

`session.create.delegation`, `delegation.cancel`, `session.idle`, `session.sleep` and
`session.wake` use the exact registration, native evidence and the shared admission lock.
Authority, support boundaries, receipts and the durable state machine are described in
[Rights of delegated executors and reversible sleep](./delegation-and-sleep.md).

## App Grants and local host administration

Local multi-application isolation on `control/api.sock` uses scoped capability tokens carried in the
dedicated `x-stitchmux-grant` header (mutually exclusive with `x-stitchmux-session` and
`authorization: Bearer`). Requests without auth headers retain unrestricted local owner authority.

- **Local-only `controlHostContract`:** grant issuance, listing, revocation, pairing requests,
  inspection and session bindings (`grant.*`, `session.bind`, `session.unbind`) live in a separate
  contract (`prefix: 'control-host'`, `scope: 'local'`) that never enters `wireControlDescriptor`.
  `refuseOutsideService` enforces an explicit allowlist of `controlContract` operations so
  `declared-service` callers cannot reach host-local endpoints.
- **Same-user local app self-scoping (`grant.issue`):** a trusted local application running as the
  same OS user may legitimately call `grant.issue` on `control/api.sock` without authentication
  headers (`principal.kind === 'service' && principal.transport === 'local'`) and switch its
  subsequent traffic to the returned `x-stitchmux-grant` token without terminal approval. This is
  voluntary privilege drop (blast-radius reduction, namespace/workspace/profile confinement and
  revocability), not isolation against a malicious same-user process; when reconnecting, updating
  allowed workspaces/profiles, or disconnecting, the application revokes its superseded `grantId`
  via `grant.revoke` over owner local IPC. See
  [local same-user App Grant self-scoping](../decisions/2026-12-05-local-same-user-app-grant-self-scoping.md).
- **Durable private store:** `<stateDir>/control/grants.json` (`0600`) stores SHA-256 token hashes
  (verified with `timingSafeEqual`) and supports pre-seeded grant lists for embedded deployments.
- **Centralized enforcement and zero existence oracle:** `hooks.authorize` applies default-deny
  operation allowlists per grant (`fleet.list`, `letter.*`, `directory.list`, `session.keys`,
  `session.chat`, `external.*`, `daemon.performance*`, `peerRead.*` and host-admin operations are denied unless
  explicitly permitted). `forwardable(principal)` is always `false` for an App Grant. Target-scoped
  calls verify `appNamespace` / `appBindings` via `controlTarget()` and return the same
  `IDENTITY_MISMATCH` error for foreign and missing sessions.
- **Visibility scopes (`owned-only`, `explicit-bindings`, `all`):** `owned-only` exposes sessions in
  the grant's `appNamespace` plus sessions explicitly bound to `appId` via `session.bind`;
  `explicit-bindings` exposes **only** sessions bound via `session.bind` (sessions created by the
  grant receive `appNamespace`, not `appBindings`, so they remain invisible until bound); `all`
  exposes every managed session on the host and is required for `allowedWorkspaces: null`.
- **Workspace and profile boundaries:** `session.create`, `session.fork`, `external.adopt` and
  `directory.list` check `allowedWorkspaces` after `realpath` resolution (blocking prefix collisions
  and symlink escapes); `session.create`, `session.fork` and `external.adopt` also pin
  `appNamespace` from the grant and validate named profiles against the grant's `profiles` allowlist
  (empty = `default` profile only). For a scoped App Grant, `directory.list` returns `FORBIDDEN`
  for paths outside `allowedWorkspaces` (including omitted `path` when `HOME` is outside them and
  non-existent outside paths, avoiding an existence oracle), sets `parent: null` at allowed root
  boundaries, and still refuses symlinks strictly below the matched root (`SYMLINK_REFUSED`) while
  tolerating OS-level ancestor symlinks above it (such as `/tmp` → `/private/tmp`).
  `grant.request` rejects requests that include any workspace-gated operation with an empty
  `allowedWorkspaces` list (`INVALID_INPUT`), and `stitchmux control grant requests`/`approve`
  display `scope`, `allowedWorkspaces`, `profiles` and operation count before/at approval (warning
  if a pre-existing request allows workspace-gated operations with no workspaces).
- **Scoped streaming and immediate revocation:** `ControlPublisher.subscribeForGrant()` filters rows
  per subscriber, recomputes `omitted` inside scope, suppresses idle ticks from foreign sessions,
  and registers active `watch`/`watchNative`/`watchAccounts` streams in `GrantStreamRegistry` so
  `grant.revoke` immediately aborts every stream owned by that grant.
- **Per-grant `messageOrigin` bindings:** `grant.issue`, `grant.request` → `grant.request.approve`,
  `stitchmux control grant issue --message-channel <ch>... [--message-actor <actor>]...`, and
  pre-seeded `grants.json` accept an optional `messageOrigin` binding for the grant's own `appId`
  (`revision: "grant-<grantId>"`, `actors` defaulting to `['human']`, `ownerNotifications: false`;
  requires `message.send` in `operations` and rejects reserved `stitchmux-terminal`). `admitMessageOrigin`
  reads `grants.json` live without editing `machine.json` or restarting the daemon, gives
  `grant.messageOrigin` precedence over `machine.messageApplications[appId]`, and fails closed as
  soon as the grant is revoked, expired, or pruned. See [message-origin.md](./message-origin.md).
- **Per-grant `sessionEnvironment` allowlists:** `grant.issue`, `grant.request` →
  `grant.request.approve`, `stitchmux control grant issue --session-env <NAME>...`, and pre-seeded
  `grants.json` accept an optional `sessionEnvironment` list of uppercase non-reserved environment
  variable names (default `[]`). An App Grant calling `session.create` or `session.wake` with
  `environment: [{ name, value }]` is checked against `grant.sessionEnvironment` before any session
  is created or woken (`FORBIDDEN` on unapproved names, `IDEMPOTENCY_CONFLICT` on `requestId` /
  `operationId` digest mismatch, `NOT_SLEEPING` on rotating an already-awake session). Secret values
  are stored only in `<managedRuntimeRoot>/env-overlay.json` (`0o600`), replaced atomically on
  `wake`, and deleted on `session.remove`. See
  [managed-runtime-drivers.md](./managed-runtime-drivers.md).
- **Host-local accounts, doctor and profile management (`controlHostContract` + `watchAccounts`):**
  `account.list`, `account.probe` and `watchAccounts` project local `FleetAccount` rows with
  `ProjectedPlanLimits` without exposing `fleet.list`; sessions and configured profiles are filtered
  by the caller's App Grant scope and `profiles` allowlist strictly before calling `fleetAccounts()`.
  `account.probe` enforces fail-closed non-invasive auth checks (never triggering interactive OAuth)
  and refreshes `AccountPublisher`. `host.doctor` reports daemon version, operating mode
  (`system` / `plugin`), provider binaries, `PATH` version conflicts and explicit
  `unconfiguredReasons`. `profile.list`, `profile.doctor`, `profile.authStatus` (default-allowed for
  App Grants within their `profiles` allowlist) and opt-in/owner mutations `profile.create`,
  `profile.authStart` (non-hanging discriminated outcomes, including Antigravity headless
  `code-entry` flows), `profile.authRespond` (`POST /profiles/auth-respond`, submitting an
  authorization code or callback URL to a principal-owned active flow), `profile.authLogout`
  (`POST /profiles/auth-logout`, performing an ACP `initialize` → `logout` handshake while refusing
  with `PRECONDITION_FAILED` if active or starting sessions use that profile), and
  `profile.setProviderBin` allow GUI onboarding without CLI commands or manual `machine.json` edits.
  `profile.update` (`POST /profiles/update`) changes the name and the label of a Claude profile. It is the
  owner's alone and cannot be granted: grants name profiles. `profile.list` gives each profile its `label`,
  with `ownLabel` where a person gave it.
  `account.price` (`POST /accounts/price`) says what a subscription costs a month where its plan is sold at
  several prices ([usage.md](usage.md)); it is the owner's alone too.
  None of these `controlHostContract` operations are exported by `wireControlDescriptor`.
