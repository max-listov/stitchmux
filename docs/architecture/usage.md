---
title: Incremental session usage accounting
description: Native usage, SQLite checkpoints, bounded queries and explicit measurement completeness without exporting the conversation.
status: active
created: 2026-09-09 15:37 +07:00
updated: 2026-12-23 14:50 +04:00
type: architecture
---

# Contract

`usage.read` (`POST /control/usage`) takes `address` and `query`.
`usage.list` (`POST /control/usage/list`) takes `query`, a machine-page `cursor` and `limit`.
Both operations are available through the canonical control contract, the Unix/injected client, the contract CLI and MCP.

```sh
stitchmux usage host-a:agent-a --json
stitchmux usage host-a:app/11111111-1111-4111-8111-111111111111 --json
stitchmux usage host-a:agent-a#abc123 --json
stitchmux usage --fleet --since 2026-01-01T00:00:00Z --until 2026-02-01T00:00:00Z --timezone Europe/Berlin --json
```

Query: a half-open UTC interval `[since, until)`, an IANA `timezone` (default `UTC`, reflected in
the response), `cursor`, `pipelineCursor`, `limit` 1–100. An interval with both bounds is up to 366 days.
Unknown event time and the opening balance go into `unattributed`, are not attributed to a day and are
excluded from the interval self. Without an interval, unattributed is already included in the lifetime self.

The bucket cursor is bound to the source, the query and the revision. An append/correction gives the old cursor
`reset=true` and the first page. `reportedPipeline` has a separate cursor (`--pipeline-cursor`).
The machine-list cursor pins the composition of addresses, **not** a simultaneous snapshot of their usage:
each row carries its own revision and observation time.

The CLI without an address reads the local page. `--fleet` makes one request per machine, not a process
per session; unavailable nodes remain separate unavailable rows. Machine cursors
are continued by requests to the corresponding machines, not by a common `--fleet --cursor`.
Exit 0 — available, ready, complete data; 2 — partial/building/stale/unsupported;
1 — a request refusal or an accounting failure. The output is always JSON.

# Meaning of the data

`identity` separates the managed session UUID from the native session ID; external does not pretend to be managed.
`sourceEventRange.first/last` are the extreme known timestamps of the whole indexed source,
not a guarantee of continuous coverage and not the query's bounds. Null means there is no event time.

`self.values`: independent nullable input/output/cache-read/cache-creation/reasoning/total.
Missing is not equal to a measured zero. `measured` and `fieldCoverage` describe each field;
`observations` are contributions, not user turns. An unsupported field may be unknown
with full coverage of the available fields; a missing measurement of an available field means partial.
Cache/reasoning are not added to total automatically. A bucket carries nullable
`inputIncludesCache`/`outputIncludesReasoning`, the model/provider and the available provenance.
Costs are grouped by currency/provenance, are not converted and are not passed off as a provider's bill.

| Source | Identity / reducer | Coverage |
| --- | --- | --- |
| Claude JSONL | Message ID, entry UUID when there is no native ID; replacement | Native history. Content blocks do not multiply usage. Input excludes cache; the available thinking details are included in output. |
| Codex JSONL | Raw `token_count.info.total_token_usage`, cumulative within a session epoch | Native history independent of display messages. The first counter is the opening balance, subsequent ones are deltas. |
| OpenCode | Native assistant message ID, replacement before terminal filtering | Observed live, including tool-call/compaction steps; a full historical backfill is not claimed. |
| Custom | Native conversation/run ID, terminal run metrics | Observed live; cacheWrite and cost provenance are preserved, a replay gap does not become full. |
| Claude SDK | Query epoch + result UUID + model, cumulative | A separate query-pipeline-inclusive: main/Task/sidechain/compaction, not the transcript self. |

A decreased cumulative counter without a native epoch boundary is ambiguous/partial, not an invented
reset. Known non-negative contributions are kept; a partial total is not an exact sum and not a
guaranteed lower bound. A missing field baseline attributes the value that appeared to unattributed.
SDK epochs are created at `query()`; a result without an event timestamp is not attributed to the receipt time.
SDK cost is an estimate. The available canonicalModel/provider/costBasis/thinking/webSearchRequests/
contextWindow/maxOutputTokens are kept in the metadata buckets; these are facts of the source, not sums
of context windows or web-search counters across buckets.

A Claude child is read by `<managed-address>#<agent-id>`. `delegated.addresses` is limited to 100,
the completeness of the tree is not claimed. Child self and the SDK pipeline are not added to the parent.
`additivity=session-only`: fork/cross-machine copies have no proven global charge identity.
The fleet therefore returns `total=null`, `totalReason=cross-session-lineage-unproven`, not a double count.
A managed Codex identity is excluded from the external list of the same machine.

# Storage, limits and refusals

One UsageFact reducer serves the CLI/control/transcript stats/subagent usage. The JSONL checkpoint,
facts and contributions are committed in one SQLite transaction in a derivable cache. The checkpoint stores
newline/read offsets, pending UTF-8 bytes, inode/head digest/mtime, the malformed count and the indexing
time. Truncation/replacement/runtime change invalidate the derived index; the JSON index
is not read as a compatibility source. The native transcript is not modified.

The live-only ledger lives in `stateDir/usage`, outside the cache and rotating diagnostics. A replay by
identity does not change it. A correction atomically replaces the contribution and the affected buckets; a cumulative
correction also updates the next delta. SQLite serializes writers.

The storage runs in WAL: a reader does not wait for a writer, neither in the queue for the write lock nor while it
commits or holds a transaction flushed to disk. A rollback journal does not give even a
shared lock at those moments, and the reader's plain `SELECT` failed after the busy timeout. The mode is stored in the file and
is set on open if it is not there yet; a switch that another process's open connection prevents
is repeated on the next open. The `-wal` and `-shm` files lie next to the index in the cache directory.

Opening the storage is a read: the schema and the initial `revision` row are written only when they are not in
`sqlite_master`, so a reader does not queue behind a process that is advancing the same
index. Of two processes advancing the index of one transcript, one gets the write lock;
the second, after the busy timeout (1 s), takes the last committed index — it is correct up to its offset —
and reads the rest of the file in memory, writing nothing: the `tail` window includes the lines appended
after the last commit, while the usage facts for that remainder are written by the process holding the lock.
An index that no longer matches the file, and any other SQLite error, remain a refusal.

A usage read writes too: the query cache (totals and buckets) is completed in the same write transaction.
If another process holds the write lock longer than the busy timeout, the read answers with only a read from
the committed state — the last saved query cache, `building` if it was incomplete, and with no cache
an empty `building` — and leaves the completion to the next read that gets the lock. The cache makes an answer
cheap but is not the answer, so a busy lock does not turn usage into `accounting-unavailable`.

The daemon performs bounded portions of up to 4 MiB every 100 ms, skips overlap,
shutdown/cancel through the application lifecycle. Three ticks out of four are given to a round-robin queue of
explicit address + normalized query; the fourth to the background walk of the managed/external inventory.
Without a queue all ticks are available to the inventory. One pass hands its fresh registry snapshot
to the preparation and the identity projection; `usage.list` uses one snapshot per page.
A reader does not start a full history scan.

For managed and external history the inventory stores only the fingerprint of a successfully prepared source,
without SQLite handles and without ready responses. On every visit to an address the source path,
inode/size/mtime/ctime/ownership, session/config, child inventory and the main/WAL/SHM metadata of the
index and the live ledger are checked. An unchanged ready source does not trigger indexing,
aggregate queries or response assembly. New and changed sources use the same bounded
portions; an unfinished query cache continues catch-up. A fully read source with a partial
record waits for a file change; its readiness stays `building`. An error is not remembered as
readiness. A source change during preparation requires a new pass. Deleted addresses
are removed from the fingerprint inventory. The fingerprint lives in the schedule instance; a new instance
starts without it.

The archive enters the same round-robin: a cold source is prepared, then its metadata is checked
without keeping SQLite continuously open. An explicit `usage.read`, a new temporary query and a requested queue
go through the ordinary preparation regardless of the fingerprint inventory. For an external source every
pass performs a canonical lookup checking the configured roots, permissions, ownership, symlink
and thread identity. The fingerprint shortens only the usage preparation; a remembered path does not replace
the access check. If `inspectExternal` has already established that the external source is missing or
unreadable, the background tick does not start a repeated `readSessionUsage`. Codex's compressed `.jsonl.zst` storage
is considered a normal state and is logged at `debug` level, while warnings about other
unreadable external sources are deduplicated by `(stateDir, provider, threadId)` until the state or the reason
changes. Changes by another writer are visible
on the next visit to the address; the schedule's frequency and the rule of three requested ticks out of four
are preserved.
The head check during indexing additionally reads up to 4096 bytes. An unfinished line
is carried between portions; a record over 16 MiB is skipped with malformed evidence.
The transcript keeps the full initial indexing and the previous absolute-line cursors.

A new temporary query is built in portions of up to 500 contributions and is registered in the background queue:
one request is enough to complete it in a running daemon. `building` returns
`retryAfterMs=1000`. Up to 32 prepared queries per ledger; unfinished queries are not evicted by new ones.
A warm read takes the totals and its page,
does not parse history and does not write aggregates. A correction does not recompute the whole ledger or all days.
Bucket page: up to 100 rows and 64 KiB. Summary/machine page: up to 256 KiB. Control reads: concurrency 4,
admission 6 seconds, contract 7 seconds; cancellation passes through to the external lookup.
The queue is limited to 512 queries. It lives in the daemon; after its restart a read registers
the unfinished request again, while the persistent checkpoints and query caches preserve progress.

For a window with `until`, `sourceCoverage` fixes the byte boundary of the observed source.
`basis=source-snapshot`, `targetBytes`, `throughBytes`, `complete` describe exactly the coverage that was
read. After the boundary is reached and the query is built, the response becomes `ready`, even if
the source keeps growing. This is the completeness of a snapshot, not a guarantee that no correction
records will come in the future: event timestamps need not increase. Further indexing corrects totals
and the revision for late data. Replacing the file invalidates the boundary. An empty ready window answers
`reason=no-usage-observations`; `null` metrics do not turn into zeros.

`source` (readable/missing/unreadable/unsupported) is independent of `state`
(building/ready/stale/failed). Malformed/index lag/replay gap/backfill absence do not look full.
`observedAt` is the indexing time, not the mtime. A vanished external keeps only the previously
checked identity/cache as stale/partial. A persistence failure is accounting-unavailable
and the full reason goes to the internal log. Erroneous provider counts do not turn into zeros.

External uses the configured roots, the metadata UUID, ownership/permissions/symlink/identity
checks. An unchanged metadata cache requires the same identity/size/mtime/ctime. The caller's path is not accepted.
The response contains no messages, prompt, tool arguments, credentials, storage paths or original errors.

# Verification

`test/usage*.test.ts`: normalization/correction, timestamps, byte pages, restart/rollback,
invalidation, live metadata, daemon fairness/shutdown, a real Unix/CLI/remote-prefix path.
`test/usage-preparation.test.ts` checks fingerprint invalidation, correction, a partial source,
cold query catch-up, the live ledger and SQLite contention. `test/daemon-idle-usage.test.ts` starts
a full isolated daemon: the prepared managed archive and external thread are not opened
again, a requested window
is completed and a late correction is visible through a real Unix control client. A return to
unconditional preparation is refuted by changing the ctime of the corresponding index.
`test/usage-external-preparation.test.ts` checks append/archive, permissions, managed ownership,
symlink and an identity replacement with a restored mtime. An error creating `UsageStore` closes
an already opened SQLite connection; the store counters reflect opens, active and peak handles.
`bun scripts/daemon-idle-bench.ts <seconds> <output.json>` measures the CPU/memory of the full application
with 29 managed sessions (18 running, 11 archived), 9 external synthetic Codex threads,
separate tmux/config/state/cache/provider roots and a 15-second cold window. The native provider
is replaced by a read-only synthetic App Server without inference. The worker is in `daemonIdleWorker.ts`
and is part of the TypeScript gate; `--baseline=<bundle>` uses a prebuilt worker.
`--only=<schedule-id>` is a separate diagnostic mode: after the common warm-up one
schedule remains, the other callbacks stop running; 3.5 seconds are given for them to finish.
The `--only=none` mode measures the application's residual cost. These CPU/I/O numbers refer
to the isolation of a schedule, not to its exact share in a simultaneously running full daemon.
The ordinary full benchmark keeps all schedules. The duration is checked by a monotonic clock
and does not end earlier than the specified steady-state interval.
The Mac workload does not measure a Linux OOM pass. `--attribution` separately enables detailed CPU windows;
an ordinary measurement keeps tracing off. Worker sampling profiling is started separately
through `--profile`; its costs must not be mixed with the result of an ordinary benchmark.
The packed client gate includes a typed usage call. `bun scripts/measure-usage.ts` measures a synthetic
history: max/P95 backfill/warm, append, reply bytes and sampled RSS, without access to a native runtime.


The registry and machine config check the disk revision on every access. The file version includes
nanosecond mtime/ctime, dev/inode, size, mode and uid; a configured symlink is checked by its target.
An unchanged file is not parsed again. The ready registry and the pending journal have separate
snapshot readers, so the journal → ready order on promotion is preserved. Each reader
holds one parsed snapshot and returns its own objects to the caller. An error in a new parse
does not hand out the previous snapshot. Machine binary detection and env overrides are performed on every
call; the results are not cached as a whole. `test/file-snapshot.test.ts` checks a separate
writer, caller mutation, atomic replacement, a restored mtime, a symlink target, a malformed config
and a promoted journal. The file metrics separate revision checks from repeated loads.

# Machine-level summary (`usage.summary`)

For fleet analytics and local dashboards (the usage of a whole machine, including unmanaged and external
sessions of all five providers), a separate `usage.summary` operation was added to `controlContract`
(`POST /control/usage/summary`, timeout 20 s, `CLI` `stitchmux usage --summary`, `MCP` `usage_summary`).

```sh
stitchmux usage --summary --since 2026-12-01T00:00:00Z --until 2026-12-07T00:00:00Z --resolution day --json
stitchmux usage --summary --resolution hour --provider claude --provider codex --await-refresh --json
```

## Providers and normalization

| Provider | Sources | Key invariants |
| --- | --- | --- |
| `claude` | `~/.claude/projects` + the directories of the configured `claudeProfiles` | Streaming byte-level JSONL (`iterateStreamLines` strictly on `0x0A`, preserving RFC 8259 `U+2028`/`U+2029` and an O(1) drain of lines over 16 MiB); 6 token channels (`cacheCreation1hTokens <= cacheCreationTokens`, `reasoningTokens <= outputTokens`); `speed`, `costUSD`, nested `advisor_message` iterations; `<synthetic>` is excluded; duplicate streaming snapshots are merged by a per-channel `max`. |
| `codex` | `codexSessionsDir` and `archived_sessions` (`.jsonl` and `.jsonl.zst`) | Streaming decompression with `createZstdDecompress()` + byte-level `iterateStreamLines` (strictly on `0x0A`, RFC 8259 `U+2028`/`U+2029` and an O(1) limit for lines >16 MiB); priority of `token_usage_record` (`codex:resp:<id>`) with a rebase of `lastCumulative`, without a 2× double count against `token_count`; `uncachedInputTokens = input - cached - cacheWrite`; `service_tier` → `speed`; suppression of burst copies on a fork (<1 s); non-usage compaction lines >16 MiB are skipped without a false `malformed`. |
| `antigravity` | `antigravityDataDir/conversations/*.db` + sibling profiles | Read-only SQLite; a BigInt protobuf decoder with a sentinel guard (`>= 2^63`); asynchronous pagination of `gen_metadata` (16) and `steps` (`idx, metadata`, without `step_payload`, 256); the `ANTIGRAVITY_MODEL_IDS` table + `rememberModel` canonicalization + iterative stripping of compound suffixes (`-xhigh`, `-minimal`, `-tiered` and others) in `normalizeAntigravityRateModel`; Union-Find deduplication of steps/retries. |
| `opencode` | `opencodeDataDir` (`opencode*.db` + `storage/message/**/*.json`) | Reading both schemas (`session_message` v2 `type IN ('assistant', 'compaction')` and `message` v1 without overwriting v2) + a recursive legacy JSON + filtering of `session_v2` fork boundaries; `outputTokens = output + reasoning`; a SQLite `json_object(...)` projection and an incremental scan by `(dev:ino, rowid, time_created)` with idempotent accounting of malformed IDs. |
| `custom` | `stateDir/usage/*.sqlite` (`contributions`) | Strictly `fact.runtime === 'custom'` (via `UsageFactSchema`), USD-only `reportedCostUsd`, records without a timestamp are kept in `unattributed`. |

## Schema, budget and privacy

- **Browser-safe schemas** (`src/usage/summarySchema.ts`, re-exported from `@stitchmux/client`):
  `MachineUsageSummaryInputSchema`, `MachineUsageSummarySchema`, `MachineUsageBucketSchema`,
  `MachineUsageTokenTotalsSchema`, `classifyPromptTier`, `promptTokensOf`, `totalTokensOf`,
  `USAGE_SUMMARY_MAX_BYTES` (768 KiB).
- **Bucket key:** `(sourceFingerprint, day, hourStart, provider, model, rateModel, speed,
  promptTier, costBasis)`. `day` is computed in the requested IANA timezone with a DST-safe 15-minute
  cache; `hourStart` is a strict UTC hour (`YYYY-MM-DDTHH:00:00.000Z`) with `resolution: 'hour'` and
  `null` with `resolution: 'day'` (checked by `.refine()` on `MachineUsageSummarySchema`).
- **Money:** `costUsd`, `cost` by kind of token and `cacheSavedUsd` of each bucket, reckoned as the next
  section says. `costBasis` (`provider-reported` | `unreported`) tells money an agent reported from money
  priced here; `cacheCreation1hTokens` and `reasoningTokens` are strict subsets of `cacheCreationTokens`
  and `outputTokens`. `promptTier` groups requests by length and is not what prices them.
- **Exact sessions and opaque identifiers:** `distinctSessions` is counted exactly at the
  source, provider and machine levels (the sum of `buckets[].sessions` does not equal the number of sessions because of multi-day and
  multi-model sessions). `source.fingerprint` (SHA-256 of `machine + provider + canonicalPath + dev`)
  identifies the machine's root; `source.physicalSourceId` (SHA-256 of the host-local `provider + dev + ino`)
  detects physical directory aliases **within a single host**. Raw OS paths and OS
  error texts do not get into the response (`reason` is a closed enum).
- **Response budget:** `768 KiB` fail-closed in total across `buckets` and `unattributed`. When the
  budget is exceeded, the excess elements are dropped with the explicit flags `truncated: true` and `omittedBuckets > 0`.

## What it costs

`costUsd` is what the requests of a bucket cost at the API prices their makers publish. It is not a
bill: work under a subscription costs what the subscription costs, and the two are compared below.

- **Each request is priced on its own** (`src/usage/pricing/rates.ts`), before it is added to a bucket.
  A long prompt costs more from another length for each model (100,000 tokens for one, 272,000 for
  another, never for a third), and the whole request is then priced higher. The sum of a day cannot
  tell which requests those were, so a consumer must not price the totals again.
- **Kinds of tokens:** input, cache read, cache writes for five minutes and for an hour, output.
  Reasoning is inside the output. Fast mode takes the price the table names for it, otherwise twice
  the standard one; a speed nobody publishes a price of has none.
- **A cost the agent reported is kept as it is**, without `cost` by kind: that money is paid by the token.
- **Unknown is `null`, never zero.** One request without a known price leaves its bucket without one.
- **`cacheSavedUsd`** is the same tokens at the price of plain input, less what the cache cost. It is
  below zero where a cache was written and not read.
- **The price table** (`src/usage/pricing/prices.ts`) is the public one of LiteLLM (MIT licence), cut to the
  makers' own rows; a reseller's price of the same model is not used. A copy travels with the build
  (`bun scripts/model-prices.ts` writes it, its licence beside it), so a machine without a network prices too. When usage is
  asked for and the table is older than a day, it is read again behind the answer and kept in
  `CACHE_DIR/model-prices.json`; nothing is read while nobody asks, and a failed reading is tried again
  after fifteen minutes. `refreshModelPrices: false` in `machine.json` keeps to the copy of the build.
  `prices` of the answer names the source (`live` or `bundled`) and the moment the table was read.
- **Another machine** is asked with `machine` (`--machine`): the daemon passes the question to that
  machine's own daemon, and one that cannot answer is refused by name. An App Grant reads its own
  machine only. A machine on an older build answers without `prices` and `costUsd`.

### What a subscription costs

An account carries `monthlyUsd`, `monthlyUsdSource` and `monthlyUsdOptions` (`src/fleet/planPrices.ts`). A
plan sold at one price has it (`list`). The providers tell plans of one name apart, and so does the
price: `pro`, `prolite` and `promax` of ChatGPT are all sold as Pro, and the tier `id` of Google says which
AI Ultra it is (`src/agent/antigravity/catalog.ts` adds `5x` or `20x` to its name). A name that still stands for
several prices is not guessed at: the options are listed, and a person says which one it is with `stitchmux accounts --price ACCOUNT=USD`, with
`account.price` of the control API or in the macOS app. That is kept in `planPrices` of `machine.json`
on the machine where it was said (`set`), and `ACCOUNT=list` forgets it.

A login is joined to its account by machine and profile: `sources[].profileLabel` of the summary is
`profiles[].name` of the account, and Codex's `archived` belongs to `default`.

### The pace of the last hour (`usage.pace`)

`POST /control/usage/pace`, `stitchmux usage --pace [--machine NAME] --json`, tool `usage_pace`. It answers for
the last sixty minutes with the sum of each minute, oldest first, and with who spent it, the most
expensive first: a managed session by its name, and one row of `session: null` for each provider's
conversations that belong to no session. Prices, unknown prices, `machine` and the rule for grants are
those of `usage.summary` (`src/usage/paceSchema.ts`, `src/usage/summary/pace.ts`). Only journals changed
within the hour are read, up to what the agents wrote at that moment; `refreshing` says that some
history was not read in time. A request is counted in the minute its answer was written down.

## Read-only SQLite, cache and concurrency

- **`src/util/sqliteReadOnly.ts`:** the shared read-only helper (synchronous and `withReadOnlySqliteAsync`,
  also used in `antigravity/subagentDb.ts`). It rejects symlinks (`lstatSync` + `O_NOFOLLOW`),
  checks the 16-byte SQLite magic and the 20-byte header before opening the live file: for WAL without `-shm`
  with an empty/missing `-wal` it opens `pathToFileURL(resolve(dbPath))?mode=ro&immutable=1` with
  the explicit flags `SQLITE_OPEN_READONLY | SQLITE_OPEN_URI` (with no size ceiling and without copying
  on Linux and macOS; the in-memory downgrade up to 64 MiB remains the last fallback), with a non-empty
  `-wal` without `-shm` it copies `.db` + `.db-wal` (up to 128 MiB) to a private `0o700` temp directory
  (`0o600` on the copies, protected from read-only `0o400` sources and from the `-wal` checkpoint race). Exceeding the
  size limits is propagated as `reason: 'too-large'` in `UsageSourceReasonSchema` without
  collapsing into `'unreadable'`. The live `.db`, `-wal`, missing sidecars and the directories' mtime are not
  modified; for active WAL databases with an already existing `-shm` the standard read-only
  mapping of the existing `-shm` is used.
- **Cache (`src/usage/summary/cache.ts`):** a relational SQLite/WAL (`files` + `records`) under
  `CACHE_DIR/usage-summary/<sha256(stateDir)>.sqlite`, created with `0o600` permissions at birth
  in a chain of `0o700` directories via `writeFileAtomicSync({ replace: false, mode: 0o600 })`.
- **On-demand single-flight (`src/usage/summary/service.ts` + `walkAndRefresh.ts`):** there is no background
  polling at idle. The `usage.summary` operation runs outside the `reads` pool (so that disk scans
  do not displace quick `session.*` / `usage.read` requests). One inflight refresh is maintained per root;
  `awaitRefresh: false` (default) returns the cache at once with `provisional: true`,
  `retryAfterMs: 1000` (background errors are intercepted without unhandled rejections), while
  `awaitRefresh: true` waits within a 12-second budget and re-checks the calls that
  joined. On daemon stop all scans are aborted through a service-owned `AbortController`, the caches
  are closed after the active passes finish, and requests get a typed refusal
  `CANCELLED` / `UNAVAILABLE`.
- **A journal is read on from where the last reading ended** (`src/usage/summary/appended.ts`). Claude and Codex
  append to files of hundreds of megabytes, and a page that shows today asks every few seconds. The
  cache keeps a cursor for each journal: the identity of the file, the offset after its last whole line
  with a hash of the bytes before it, and what the parser had learnt by then. A file that was replaced, cut
  or rewritten there does not match and is read whole. A last line without its end is counted and read
  again when it is whole. New records join the kept ones by the rule that joins duplicates everywhere, so an
  answer written in two halves is one request. Compressed journals are read whole.
- **Adding up gives way:** records are read in pages, each a finished statement, and between two of them the
  daemon answers others (`cache.recordPages`, `aggregateMachineUsage`). Ninety days with several hundred
  thousand requests are over a second of work, and held the daemon for all of it.
- **Access boundaries and isolation:** `usage.summary` is absent from `DEFAULT_APP_GRANT_OPERATIONS`
  (default-deny); an App Grant needs the explicit operation `usage.summary` and `scope: 'all'`, and the provider
  roots are filtered by `grant.profiles` (Codex `archived_sessions` is authorized as the profile
  `default`). With `STITCHMUX_TEST_HOME` and `pluginMode: true` root discovery fails closed and does not
  go into the operator's ambient `HOME` / `XDG_*`.
