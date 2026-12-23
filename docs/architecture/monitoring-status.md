---
title: Resident managed-session monitoring status
description: A bounded local snapshot from the daemon observation loop, with no per-reader transcript or pane scans.
type: architecture
status: active
created: 2026-08-27
updated: 2026-12-14 10:55 +04:00
---

# Monitoring status

The daemon's existing session observation loop owns this projection. It captures each running
ordinary managed pane once per pass, maintains lifecycle evidence, and atomically publishes a compact
snapshot. It is not another supervisor or mutable session registry. The snapshot, like the inventory
and pane-activity files beside it, is written atomically but without fsync (`writeEphemeralSnapshot`):
it is rewritten every pass and belongs to one daemon generation, so a write lost to a crash is
replaced by the next daemon's first pass, and skipping fsync keeps the write off the I/O thread pool.

Opt-in [owned Codex App Server sessions](owned-codex-runtime.md) instead supply a prepared native
snapshot from their existing session supervisor. The daemon does not capture their pane for turn
state or create another provider observer. Native approval/input waits map to the existing `prompt`
state here; the per-session native reader preserves their distinct states. A live native producer
can prove a running session even where the caller cannot inspect tmux; missing uptime stays null.

## Native resident reader

For pushed snapshots and exact-session commands, use the separate [local control API](control-plane.md).
It consumes this same observation pass and preserves native approval/input distinctions. File-reader
protocol, bounds and discovery below are unchanged.

Import `readMonitoringStatus` from **`@stitchmux/client/monitoring`** in a Bun or Node application.
GitHub releases also publish a self-contained `monitoring-reader.js`
ESM library and `monitoring-reader.sha256`. Download both from the same immutable versioned
release, verify the SHA-256, and import the local JS file. `MONITORING_READER_VERSION` identifies
the library; `snapshot.version` independently identifies the running producer. The library is
a consumer dependency, not another service and not something the daemon updater executes.

```ts
import { readMonitoringStatus } from '@stitchmux/client/monitoring';

const result = await readMonitoringStatus({ timeoutMs: 250, signal: stop.signal });
if (result.status === "live" && result.snapshot) {
  render(result.snapshot); // replace the entire inventory; use provider + address + UUID
} else {
  showUnavailable(result.status, result.reason); // never retain old rows as live
}
```

`examples/monitoring-reader.ts` is an executable resident loop with signal cancellation.
The API accepts only `timeoutMs` and `signal`. Unknown options (including path, command and
refresh) return unavailable/invalid. Importing the module starts no process, observer or timer.
There is no registry read, tmux call, transcript read, shell or expensive fallback.

### Discovery, authorization and reconfiguration

The owner library, not the consumer, resolves the location. It reads the same `STITCHMUX_CONFIG`
selection as the daemon (default `~/.config/stitchmux/machine.json`), taking only stateDir and
rcPrefix through the shared owner schema/resolver. With no config file, defaults apply:
stateDir comes from `STITCHMUX_STATE_DIR`, otherwise absolute `XDG_STATE_HOME` plus `stitchmux`,
otherwise `~/.local/state/stitchmux`; rcPrefix is `local`. A nonempty `STITCHMUX_RC_PREFIX` overrides
the configured prefix. No provider executable detection or full launch configuration is needed.
These are launch environment settings, never request options or returned environment values.
Daemon and consumer must run with the same selected configuration and OS user.

Every I/O batch reads configuration, the fixed `monitoring-status.json`, then configuration
again. A changed configuration/selection returns unavailable/config-changed without a retry.
The next call follows the new root; it cannot fall back to the old root. A new root without a
snapshot is unavailable/missing. The prefix must match the snapshot identity. Module-level
XDG/state defaults are captured at process startup, like the daemon: changing those launch
settings requires restarting the relevant process; edits to machine.json are picked up live.

Both files must be same-user regular files, not symlinks or FIFOs, and must not be group/world
writable. Reads use O_NOFOLLOW and O_NONBLOCK and close their handles in finally. Configuration
is capped at 128 KiB, the snapshot at 512 KiB, each plus one overflow-detection byte. Invalid
JSON/schema, excessive bytes, access failure or unsafe ownership/mode fail closed. The directory
and configuration are trusted owner-controlled local state, not a sandbox against the same UID.

### Deadlines, cancellation and bounded concurrency

- Default deadline: 250 ms; allowed timeoutMs: 1..1000 ms. Time is measured monotonically.
  Expired calls return unavailable/deadline, including when the event loop delayed delivery.
  JavaScript scheduling is not hard real-time: an unresponsive consumer event loop cannot be
  interrupted by this library, but a result past its deadline is never delivered as live.
- An aborted signal returns unavailable/cancelled and removes that caller immediately. It
  never cancels the daemon, another reader or a supervised session.
- One filesystem read batch is in flight per loaded library instance. Overlap is coalesced,
  with at most 128 callers; excess calls return unavailable/busy. There is no request queue.
  Each caller receives its own result data; one consumer cannot mutate another's snapshot.
- There is **no completed-snapshot cache**, polling timer or retained history. A cancelled or
  expired caller is removed from the bounded set, not left attached to a pending I/O promise.
  If a local filesystem operation stalls, only that single bounded batch remains in flight;
  later calls can time out but never create additional I/O batches. Handles close when the OS
  operation completes. This interface is intended for local filesystems, not remote mounts.
- PID liveness and freshness are rechecked at delivery. SIGKILL leaves a file but not a live
  result; graceful shutdown removes it. Generation/sequence and every row identity are preserved.
  Liveness is an observation at delivery, not a future lease. As with the CLI, PID reuse is
  ultimately bounded by the ten-second observation expiry; this is not process authentication.

Additional native reasons are unauthorized, config-changed, cancelled, deadline and busy.
All share the existing protocol-1 envelope and have snapshot=null. No private error details,
configuration contents, arbitrary paths or transcript bodies are returned.

## CLI reader contract

Run **stitchmux status --json**. No selector, path, shell, refresh or mutation flag is accepted.
The command reads the fixed monitoring-status.json under the configured state root. The reader
does not start the daemon, launch a session, read the registry, open transcripts or invoke tmux.
Existing list, fleet, external and transcript commands retain their contracts.

The schema lives in src/monitoring/schema.ts. The result envelope has:

| Field | Meaning |
| --- | --- |
| protocol | Integer 1, independent of the application version |
| status | live, stale, or unavailable |
| reason | null when live; otherwise a bounded reason code |
| snapshot | Valid fresh snapshot, otherwise null |

Exit codes: 0 live, 2 stale, 3 unavailable, 1 invalid command arguments.
A missing/invalid/oversized file or dead producer is unavailable. An observation older than
10 seconds, or dated in the future, is stale. Failure never masquerades as an empty live fleet.
Consumers must branch on status, not infer availability from an empty session array.

Snapshot fields are protocol, producer version, boot generation UUID, monotonic per-generation
sequence, producer pid, rcPrefix, scope (managed), observedAt, generatedAt,
refreshDurationMs, maxAgeMs, limits, omitted, idleSleep and sessions.
`idleSleep` is the machine's automatic-sleep rule as the daemon applies it, with its defaults filled
in — `enabled`, `idleAfterMinutes`, `minAwakePerProfile`, `checkIntervalSeconds` — so a disabled rule
reads as `enabled: false`, not as an absent field. A consumer reads the rule here and never opens the
machine configuration, whose format belongs to StitchMux.
observedAt is the start of the observation pass, not the instant a reader fetched it.
A pass shares the daemon's one event loop with control calls and delivery, so the snapshot is only
as fresh as that loop lets it be: every state file is written with the promise forms of `chmod` and
`rename`, which wait on a pool thread, and a loop that was nonetheless blocked for five seconds or
more is logged as `daemon event loop blocked` with `blockedMs` and `cpuMs` — the CPU time the
whole process spent in the same window. `cpuMs` close to `blockedMs` means the process was busy with
synchronous work of its own; close to zero means it was not running — waiting in a blocking system
call or not scheduled by a loaded host. The two call for different fixes, and the second is split
by two more deltas of the same window: `majorFaults`, page faults served from disk — the process's
memory had been paged out and it waited to get it back — and `preemptions`, the times the scheduler
took the CPU away while it wanted to run. A stall with neither was a blocking call (Bun on macOS
reports no voluntary switches, so that one is read by elimination). A filesystem that stalled a rename
for fifteen seconds on the main thread was measured on a loaded host; it made the snapshot expire.
Generation changes on daemon restart; sequence alone is never a durable cursor.

Each row carries:

| Field | Meaning |
| --- | --- |
| plane | Always managed |
| name, agent, uuid | Registry name, explicit provider and pinned conversation identity |
| address | Full host:session selector; identity also includes provider and UUID |
| rc | Remote-control display label, not a routing selector |
| dir | Declared launch directory from the registry, not a measured current process cwd |
| archived, running | Registry lifecycle intent and observed agent-pane presence |
| state | working, idle, prompt, starting, stopped, blocked, or unknown (`starting` covers a running native session host inside its bounded startup window before its new driver publishes a live status snapshot; sleeping sessions publish `state: "stopped"` beside `sleeping: true` for protocol-1 compatibility) |
| sleeping | Optional boolean: true when non-archived, not running, and held off by an active sleep receipt |
| pinned | Optional boolean: true when marked pinned against automatic and unforced sleep |
| memoryBytes | Optional measured process-tree memory in bytes (`0` when stopped or sleeping; `null` when unavailable for a live session — never `0`). Sampled every 20 s without subprocesses (`bun:ffi` `libproc` `ri_phys_footprint` on macOS, `/proc/<pid>/smaps_rollup` `Pss + SwapPss` on Linux) using observed tmux pane PIDs and native runtime PIDs. Deliberately omitted from `InventoryRow` so memory fluctuations do not flood `events.jsonl` |
| registrationGeneration | Optional UUID identifying the active session registration required by exact lifecycle controls (`session.idle`/`sleep`/`wake`) |
| model | Raw provider model ID from native selection; for an interactive Claude session from status-line metrics drawn after its last turn moved (a model chosen between turns is in no answer yet); else from the transcript, falling back to fresh status-line metrics (`modelId`, or `model` for older metrics files) before the first assistant turn, or null |
| modelReason | Typed reason why `model` is null (`stopped`, `blocked`, `metrics-unavailable`, or `no-assistant-turn`), or null whenever `model` is known. Optional in `MonitoringRowReadSchema` for older daemons; unknown future values read as `unknown` |
| contextPercent | Status-line metrics, then the conversation file, then the pane; null when unknown, before the first answer and between a compaction and the next answer (`context.fresh` of `list --json` tells these apart), never an invented zero |
| statusLineRendersPerMinute | How often the agent asks this session's status line to render, over a rolling five-minute window; null until a window exists. Counted where the tee already writes, because the process is too short-lived for a sampler to count |
| uptimeSeconds | Age of the observed tmux session at observation, or null |
| startedAt | Optional start/restart instant of the observed running session process (ISO), or null when stopped or unknown |
| lastActivityAt | Timestamp of the last real conversation message or step (from the transcript or live native items, excluding provider bookkeeping and runtime task-notification notices), or null when none exists yet — never bare file mtime |
| turnStartedAt | Lifecycle start of the current working turn, or null |
| step | Optional structural shape of the last transcript or live native entry (`kind`, `role`, `toolName`, `at` — never message text), or null |
| atPrompt | Optional title of an active blocking prompt the session is sitting at, or null |
| waitingFor | Optional fleet address of the session this one is waiting for, or null |
| profile | Optional provider profile the session runs in (`src/monitoring/profile.ts`): `name` is what this machine calls the profile now, and `source` is `default` for the login the agent uses by itself, whatever its name, and `machine` for a profile with a directory. Never the profile's directory or account digest. An unknown future `source` reads as `unknown` |
| observedAt | Time this row was projected |

No transcript message, prompt text, environment value or launch configuration is returned.
The usual working-state resolver and turn-evidence rules still apply. A failed capture is
unknown, not idle; a tmux inventory failure prevents publishing a new generation of observations.
An absent tmux server is positive evidence of no running managed panes.
External App/CLI threads remain in the separate external inventory. Their writer evidence is not
a managed lifecycle promise and is never relabelled as one in this snapshot.

## Bounds and lifetime

- Maximum 256 rows and 512 KiB snapshot bytes. Rows exceeding a field or total byte limit are
  omitted with an explicit count. Invalid or omitted data is not silently truncated into identity.
- One producer pass in flight; the next starts two seconds after completion, with no queued
  catch-up work. Observation subprocesses are serial, each with a one-second deadline and
  64 KiB per-output-stream cap. A slow pass expires honestly rather than promising fresh data.
- Each transcript metadata cache has a 1 MiB accounted payload/key budget and 512-entry cap.
  Accounting includes UTF-16 serialized payload, keys and fixed per-entry overhead; it is not a
  promise about total JS heap/RSS. The monitoring path uses the last-tail (message + conversation
  activity timestamp) and model caches. File device/inode, size, mtime and ctime invalidate
  replacement, rotation and truncation; active-turn liveness (`lastSignOfLife` / `turnState`)
  uses the latest real conversation record's timestamp (falling back to raw file mtime only when
  that conversation record has no timestamp) and ignores activity at or before an idle
  `SessionStart` or supervisor turn-close boundary, so non-turn bookkeeping appends
  (`data-flow-records`, `file-history-snapshot`, `bridge-session`, `cost-state`) and local
  slash-command harness wrappers (`/clear`) never flip an idle session to `working`.
- Transient transcript reads retain bounded windows: a 120-line / 512 KiB fast tail for
  last-message and conversation activity that widens via `readTailUntil` up to 2000 lines / 4 MiB
  when trailing bookkeeping exceeds the fast window, and up to 4 MiB for model metadata. Raw
  history is not retained in the snapshot.
- A running session's row carries `boundary` (`src/session/boundary.ts`): `unit` is the cgroup unit
  of its root processes on Linux — each session is launched in its own transient scope
  `stitchmux-session-<uuid>-<start>.scope` where systemd can create one (probed once per process) — and
  `null` on macOS; `roots` are the session's pane and native owner/provider PIDs, each with its
  `ProcessInstance` from `stitchkit/process`, at most four. It is sampled with memory and follows the
  same freshness rule; a stopped session's `boundary` is `null`.
- The snapshot has two schemas (ADR `docs/decisions/2026-11-27-monitoring-snapshot-read-tolerance.md`):
  the producer's requires every field the daemon writes; the reader's (`MonitoringSnapshotReadSchema`,
  used by `readMonitoringStatus`) reads an unknown `state`, `agent`, `modelReason` or profile `source` as
  `unknown`, drops unknown fields and accepts rows without the fields added after protocol 1 and a
  snapshot without `idleSleep`, while identities, timestamps
  and byte/item limits stay strict. Caller read options remain strictly validated.
- The producer has zero in-flight reader requests: readers open an atomic file independently.
  Each snapshot read opens one nonblocking, nonsymlink regular file and reads at most 512 KiB plus one
  overflow-detection byte. Cancelling a reader cannot cancel the producer or a supervised session.
- Every publication replaces the complete row set; removed rows disappear on the next pass.
  Old rows are never returned once freshness expires. Daemon shutdown removes its live snapshot;
  abrupt death is detected by producer liveness or the freshness deadline.

## Verification and rollback

The monitoring-status tests check limits, identity replacement, stale/unavailable state,
working/idle/prompt/unknown/stopped evidence and metadata-cache rotation. The bundled CLI tests
exercise concurrent readers, large pipe output and cancellation without invoking the configured tmux.
The isolated real-daemon test uses its own tmux socket: transcript replacement, session stop/start,
daemon restart with a new generation, and registry removal all reach the reader. Daemon shutdown
leaves the supervised pane alive. Its non-UTF-8 locale also covers boot-service execution.
Run bun scripts/monitoring-bench.ts 900 for a 15-minute real-pane observation/read workload using an
isolated archived registry copy, so it does not heal sessions or emit lifecycle events.
It reports producer and observation-child CPU, reader CPU including children, exec counts,
latency, freshness and sampled RSS. The temporary config/results are local, never publication data.

Run `bun scripts/monitoring-native-bench.ts 900` for the native 15-minute resident workload against
the existing daemon, without starting an observer. It begins with 100 sequential and 100 concurrent
reads, then reads twice per second. Subprocess entrypoints are instrumented to throw and counted;
any read failure aborts the benchmark. Samples use fixed rings and periodic GC, reporting native
reader CPU, latency, freshness, heap/RSS and zero retained snapshot cache entries.
Native regression coverage includes stuck I/O with repeated timeouts/aborts, capacity, config
changes mid-read, root migration, schema/size/permissions/symlink/FIFO failures and result isolation.
The real isolated daemon test reads through the native API, survives graceful restart and SIGKILL,
and proves cancellation/restart leave the supervised pane alive. The release-asset test loads the
self-contained library offline outside the checkout and performs 100 concurrent native reads.

Rollback uses stitchmux update --rollback. Existing managed sessions outlive the daemon bounce.
Bundle replacement and rollback share an owner-aware filesystem lock. Reinstalling identical
bytes does not replace the predecessor backup; backup failure aborts installation.
An older producer does not publish this surface; callers receive unavailable/stale rather than
falling back to an expensive scan. There is no implicit consumer-side fallback.


## Account quota: every signed-in account, from every source

`stitchmux accounts [--json] [--refresh] [--local]` is the one request that answers "which accounts do we
have and how full are they": every Claude, Codex and Antigravity account — those with sessions on
any fleet machine, and the signed-in profiles on this machine or on peers that no session runs
under — with the plan windows, where each number came from and how old it is. `fleet --json` carries
the same `accounts[]`, and every session row (`list --json`, the fleet slice) carries its account's
`account` and `planLimits`.

**Profiles.** A profile is a directory the vendor's program keeps a login in: a Claude config
directory, a Codex home, or an Antigravity data directory (the default `antigravityDataDir` plus
configured `antigravityProfiles`; see [the profile layer](launch-recipe.md)). They are found from
the registered sessions, from the default profiles, from configured `claudeProfiles` and
`antigravityProfiles`, and from sibling directories in the home folder
(`.claude-*`, `.codex-*`) that hold a login — so an account signed in by hand, with no session, is
found too. The per-row view uses only what sessions name; the full scan runs for `accounts`,
`fleet`, `_peer-read list` (`profiles[]`), and the refresh pass, with the large login file cached by
modification time. A measured profile without an email label renders as its own machine-scoped row
rather than being dropped or merged across machines.

**Three sources, monotonic two-phase merge.** The same account is measured by (1) a native
runtime's own session (`source: native`), (2) a probe of the vendor's SDK/program (`probe`), and
(3) the status line of any terminal session under the profile (`statusline`). On a tie in time,
`native` beats `probe`, which beats `statusline`. Merging runs in two order-independent phases:
- Phase 1 merges authoritative readings (`native` + `probe`) newest-first while preserving
  monotonic `max(percent)` inside any active window bucket (matching `key` and `resetsAt` within a
  5-minute tolerance across timestamp-precision differences), advancing cleanly to a strictly later
  `resetsAt` cycle on reset, and backfilling missing keys (such as per-model windows) while still
  within their staleness age and unexpired.
- Phase 2 applies passive `statusline` readings strictly as an upward or next-cycle live
  accelerator: a stale or frozen status line with a lower percent in the same active bucket never
  rolls back an authoritative reading or steals `source`/`observedAt`, and `statusline` is ignored
  when the profile's latest probe recorded an error (such as signed out).
- `stitchmux status-line` itself never forges a fresh `rateLimits.at` on idle/cleared renders
  (`pct === null && (costUsd === null || costUsd === 0)`), renders carrying an already-expired
  window, or repeated identical snapshots without strict `costUsd` growth.

Every `planLimits` says its `source`; the line `list` prints ends `(via <source>)`. A status line
speaks only while its session works, and probes run on a multi-minute cadence, so both are stale
after thirty minutes rather than five; a native runtime is asked every few minutes and is stale
after five.

**The probe asks the vendor's own program and reads no token.**
- Claude: `claude auth status --json` names who is signed in (`email`, `subscriptionType`,
  `apiProvider`, `authMethod`) — about 0.15 s of CPU. A profile that is not a claude.ai login or not
  served first-party (an API key, a cloud provider, a gateway) is `no-plan-limit`, decided from that
  answer and never from how usage is worded, and no usage probe runs. Otherwise, when the host has
  the native Claude Agent SDK enabled (`claudeNativeRuntime` + `claudeNativeSdk`), StitchMux asks
  `stitchkit/agent-executor/claude-sdk`'s non-inference `probeCapabilities({ includeUsage: true })`
  with `settingSources: []` and explicit default-profile Keychain handling (`claudeConfigDir:
  'default'` when `home === null`, `CLAUDE_CONFIG_DIR` omitted). Only when the SDK is unavailable
  or does not expose the `get_usage` control RPC (never on timeout or abort) does StitchMux fall
  back to `claude -p "/usage" --no-session-persistence --model haiku --strict-mcp-config
  --mcp-config '{"mcpServers":{}}' --settings '{"disableAllHooks":true}'` in a scratch directory
  under the state root. No conversation file is left behind. The environment is the profile's, not
  the caller's: tokens, keys, cloud switches, gateways and `STITCHMUX_*` are removed from what the
  daemon or a shell carries, then the env file a session of the profile declares is applied (and only a session
  signed in on the profile's own login lends its env file, while default-profile probes strip any
  redirected `CLAUDE_CONFIG_DIR`). Both paths normalize windows into `five_hour`, `seven_day` and
  `model_scoped:<model>` (excluding `extra_usage` from quota windows); a confirmed `claude.ai`
  account returning `unpublished` or `no-plan-limit` from the SDK fails closed instead of erasing
  its last known windows.
- A stopped daemon stops the program a probe is waiting on, and a killed program's pipes are released
  after a second even if a grandchild still holds them. A pass and a `stitchmux accounts --refresh` that
  ask the same profile together make one call (a lock per profile; the second reads the first's answer).
- Codex: a short `codex app-server` running in the scratch probe directory answers `account/read`
  (`email`, `planType`, `type`) first — returning early on signed-out or `apiKey` accounts — and
  then `account/rateLimits/read`, mapped by the same reader the native Codex runtime uses.
- Antigravity: before running `agy [--gemini_dir … --app_data_dir …] --log-file <file> usage --json`
  (global directory and log flags precede the `usage` subcommand, which answers without creating a
  saved conversation or `brain/` directory), a fail-closed preflight verifies cached login state (a
  valid `<dataDir>/antigravity-oauth-token` file for file-backed profiles, or
  `antigravityAuthPresent` plus metadata-only `security find-generic-password -s gemini -a
  antigravity` without `-w`/`-g` on macOS default profiles) so an unsigned profile never launches an
  interactive browser OAuth window. Responses must satisfy `status === "SUCCESS"`,
  `num_turns === 0`, and `command.name === "usage"`; `remaining_fraction` is inverted into used
  percentage, `reset_time <= 1970-01-01T00:00:00Z` normalizes to `resetsAt: null`, and buckets with
  `disabled: true` are omitted. Account identity comes from `id_token_email` / `auth_method` in
  `antigravity-oauth-token` (the `token` field is never read), or for Keychain-backed default
  profiles from the ephemeral `--log-file` written by the `usage` command itself (`applyAuthResult:
  email=…`), with zero Keychain secret reads. Named profiles pass `--gemini_dir`/`--app_data_dir`
  and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.

**Plan is the vendor's word or nothing.** `plan` is what the freshest measurement names (`max`, `pro`);
`subscription` is a display name when a source gives one (`Claude Max` from a native session). Neither
is derived from the other, from a price list, or from the organisation tier in a profile file — that
field is not a plan and is not read.

**Schedule.** Both the daemon's `quota-refresh` pass (once a minute) and non-forced control
`account.probe` calls share one skip predicate (`quotaProbeSkipReason`) and check freshness
strictly against the profile's stored probe record (`record.limits`), never against merged
`statusline` readings — so passive status lines cannot starve scheduled probes or leave App Grant
consumers with stale probe records and unrefreshed per-model windows. A profile is probed when its
probe record is older than `quota.refreshMinutes` (machine config, default 15) or describes a
window that has since reset (an answer with no windows — billed by the token — goes by age only);
a failed profile backs off 5 minutes, doubling to an hour, and keeps its last good answer with the
reason shown. A profile that is now signed in as a different account than its
record was taken for is asked at once, and the old record is not used meanwhile. A failed profile
whose login files were written after its last attempt is also asked at once, whatever its back-off:
that write is someone signing in (`src/quota/loginFiles.ts` — `.credentials.json` and `.claude.json`
of a Claude profile, `auth.json` of a Codex home; only the modification time is read). `refreshMinutes`
is capped at 25, below the thirty minutes after which a status-line or probe reading is called
stale. Profiles are asked one at a time. `quota.probe: "off"` stops the pass; `stitchmux accounts
--refresh` asks now regardless, on every machine: each peer runs `accounts --refresh --local`
for its own profiles at once, and a peer that could not be asked is named (`not re-read`) rather
than its old answer being printed as new.

**What a failure says, and where.** A Claude probe distinguishes "nobody is signed in" (`claude
auth status` answers `loggedIn: false`, or a `loginExpiresAt` already past) from a failure to ask;
the record keeps `signedOutAt`, the first attempt of the current signed-out run, across timeouts in
between, and `loginExpiresAt` from the last good answer. The account line shows a failure of a
profile that sessions use (`signed out: <machine> <profile> since …`, or `probe failed on …` with
its age). A failing profile on a machine where no session uses it is listed as `not in use: …`, so
it no longer reads as a failure of the account. A `login ends` line gives when each profile's
login ends, soonest first, with a warning mark within three days. `fleet`, `list` and `accounts`
print the same lines.

**Login watch.** After each quota pass the daemon reads the records of the profiles its own sessions
use (`src/quota/loginWatch.ts`) and writes the owner one letter per event: a profile signed out
(machine, profile, account, its sessions and the command that signs it in), a login that ends
within three days (once per end date), and a profile signed in again. On the last one it restarts
the profile's sessions that are running and between turns: a running Claude does not read a new
login. A session in a turn is named in the letter instead, and a sleeping one starts on the new
login when woken. What has been told is kept in `<state>/login-notices.json`, so a daemon restart
neither repeats a letter nor loses an open signed-out episode. The probe is the only source: the
`Please run /login` text in a pane is the same condition, which `claude auth status` reports.
`stitchmux profiles login --profile NAME` signs a Claude profile in with the vendor's own `claude
auth login`, run with that profile's directory and no credential of the caller's environment.

**Store.** One file per profile in `<state>/quota/` (atomic writes): who was signed in, the plan, the
last good windows, the newest error and the failure count, when the login ends and since when it
has been signed out. Keyed by the profile, not the account in it,
so a changed login does not inherit the previous account's windows.

**What is not covered.** Peers that run an older build report accounts only through their session
rows, so an account with no session on a peer is not in the fleet answer until that peer is updated;
costs of terminal sessions stay unreported (`cost unknown`).

## Producer capture cost

The observation pass captures every running interactive agent pane at the existing two-second
cadence. Up to eight exact pane targets share one bounded tmux command batch; unique delimiters
separate their text. Each pane retains its 64 KiB bound, and the whole batch has a proportional
output bound and the producer deadline. A failed batch falls back to independent captures so a
vanished pane does not remove evidence from surviving panes. Native sessions still use their
runtime projection. No unchanged-pane shortcut replaces spinner, prompt or interruption evidence.
`test/tmux-observation-batch.test.ts` exercises exact panes, two children for nine captures and
independent results after one session dies. Counters in `monitoring/tmux.ts` cover this bounded
producer, including its tmux root lookup for the Linux OOM pass; unrelated tmux callers are outside
those counters.

Monitoring and healing share one pane inventory parser. A recorded agent pane must exist even
when an auxiliary window keeps the tmux session alive; such a session is stopped. Legacy sessions
without a recorded pane retain their existing presence semantics. Session creation time comes
from this same bounded inventory. `test/daemon-pane-freshness.test.ts` exercises working, a quiet
real child tool, completion, prompt, interrupted-turn closure and agent-pane death through the
full daemon Unix service reader. Retaining the auxiliary session as running makes that test fail.


## CPU and schedule diagnostics

The control endpoint `daemon.performance` returns a typed snapshot: total process CPU, the count,
failures and duration of passes, CPU by scope, and `producers` — machineFile, pendingFile,
readyFile, usageStore and observation. It is the same counter source the benches read; there is no
benchmark-only channel. It is reachable through `control performance` and the same generated
client; the monitoring file (protocol 1) keeps its schema.

```sh
stitchmux control performance_configure --enabled --json
stitchmux control performance --json
stitchmux control performance_configure --no-enabled --json
```

Reading changes neither the mode nor the windows. `daemon.performance.configure` goes through the
shared mutation admission under the key daemon/performance. Changing the mode starts a new epoch
without a restart; repeating the current mode keeps it, and an explicit `--reset` starts a new
measurement. CPU tracing is off by default: `scopes[].cpu = null` means "not measured", not "no
work". Pass counts, duration and stalled work are always available. Detailed tracing has a cost of
its own; ordinary CPU benches run with it off, and profiling cost is measured separately.

Every process CPU interval is charged once, and only to an explicit synchronous span — a schedule
or operation's synchronous run, or a `measured`/`measureCpu` span inside it. CPU between spans stays
`unattributed` even when a single operation is open: an open operation is usually a wait, and
charging it the timers, transport and GC that ran meanwhile made a waiter look like the hottest code
in the daemon. The sum is never doubled, and window attribution is neither per-thread CPU nor
sampled stacks; the remainder is never spread over schedules to reach 100%. Up to 128 scope names
are kept per epoch; further names share the `other` bucket rather than failing the work they
measure. A stall record names the active and recent work and the last slow synchronous span, so a
following fast pass does not erase what blocked the loop. `test/daemon-performance.test.ts` covers
overlap, the remainder, a wait that must not absorb foreign CPU, the name bound, epoch changes and a
real stalled timer.
