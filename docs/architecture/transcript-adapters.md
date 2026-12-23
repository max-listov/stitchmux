---
title: Transcript adapters (multi-agent)
description: How stitchmux reads the session history of different agent CLIs (Claude Code, Codex) through a single contract
type: architecture
status: active
created: 2026-06-09
updated: 2026-11-11 09:42 +07:00
---

# Transcript adapters

`stats.usage` reads the [canonical usage ledger](usage.md), like the CLI/control and subagent usage.
The usage of display blocks is not summed: the native message identity and the cumulative semantics are handled by
one reducer. The index/checkpoint and the usage contributions are published atomically in the SQLite cache.

stitchmux is agent-agnostic: a session may be backed by different agent CLIs. Their history formats are
**structurally different**, so reading goes through an **adapter per format + a single contract**
`TranscriptMessage` (Zod, `agent/transcript/messageSchema.ts`). No union parser with if branches.

## Contract

`TranscriptMessage`: `{ id, seq, createdAt, role, kind, text, title, toolName, toolCallId, status, rawType }`.
- `role`: user · assistant · tool · system · unknown
- `kind`: message · tool_call · tool_result · thinking · event · unknown

The same message is reused as `lastMessage` in `list --json` ("where it left off").

### Pictures

The `image` field describes a standalone image; the optional `resultImages` describes the images of
a tool result on the same `TranscriptImageSchema` (`address`, `mediaType`, `bytes`,
`digest`, `unavailable`). Without such images the key is absent. The bytes are not included in messages;
`resultText` keeps the `[image]` text markers.

Claude Code and Codex keep pictures in their transcripts. The adapter collects the descriptors from the
original result before text clipping and links them to the `tool_call` by the id of the call. If the call is beyond the window boundary, the descriptors stay
on the standalone `tool_result`. Images add no user messages and do not change the
usage/stats counters. The control transcript and the CLI JSON use the same contract.

### Files a call changed

The optional `changes` of a `tool_call` is a list of `{ path, change, added, removed }`, where `change` is
`created`, `edited` or `deleted`. The source is only the runtime's own records, the words of the command are not
parsed (`src/agent/transcript/changedFiles.ts`):

- Claude Code: an edit's `structuredPatch` and a shell command's `bashEditDiff`, so an edit through
  `python` or `perl` is visible too. The first files of a large edit have a diff, for the rest
  `added` and `removed` are `null` — the runtime did not count them.
- Codex: completed `FileChange` items; they go into the rollout between the call and its output and
  belong to the last unclosed call.

The runtime wrote nothing — `changes` is taken from the edit itself if its tool names the file
(`namedChange` in `step.ts`); otherwise there is no key. A call beyond the window boundary leaves `changes` on the `tool_result`.

`transcript.image` returns one picture by its address, on any machine of the fleet, as `mediaType`, `digest`
and `base64`; `stitchmux transcript <target> --image <address>` prints it as a data URL. An address is
`<record>#<block>`, or `<record>#<block>/<part>` for a picture inside a Claude Code result; the numbers are
positions of the original blocks, including text. The record is an entry's `uuid` for Claude Code, and the
id of a message or of a call for Codex, whose `ImageView` events name only files that may be gone. The
address does not depend on pagination or the text limit; the consumer passes it back whole. A local file
path or an external URL is not allowed in the address.

`src/agent/transcript/pictures.ts` owns addressing and description, `images.ts` of each adapter where the
bytes are, and `src/context/transcriptImage.ts` finds the record without reading the rest of the file as
text. The base64 source is limited to
8 MiB of decoded bytes; the size accounts for padding, the digest is the SHA-256 of the encoded content.
An unknown source is `unsupported-source`, corrupted data/address or a missing
entry is `malformed`, exceeding the limit is `too-large`. A URL source is not downloaded.
The descriptor and the reader apply the same checks. The CLI output waits for the write to stdout to finish,
so that the pipe receives a whole data URL. The offset/stats index does not store messages; adding
descriptors does not require a parser revision change or a mass rebuild of indexes.

## The provider interface (`src/agent/index.ts`)

```ts
interface AgentProvider {
  id: "claude" | "codex";
  buildArgv(...): string[];
  launchEnv(...): Record<string, string>;
  historyFile(session, m): string | null;
  parse(lines, startLine, textLimit?): TranscriptMessage[];
  usedTokens(lines): number | null;
  lastModel(lines): string | null;
  scanPane(paneText): PaneScan;
}
```
The provider is chosen by `Session.agent` (`getProvider`/`providerFor`). IO + the tail/cursor window live in
`src/agent/transcript/transcriptRead.ts` (`readTranscriptFile`); the managed lookup and previews stay in
`src/agent/index.ts` (`readTranscript` / `lastTranscriptMessage` / `sessionUsedTokens`). The format
adapters stay pure transforms. `detect(lines)` is a format sniffer by content for an
unknown historical file.

The line window of all adapters goes through `transcriptEntries` (`src/agent/transcript/lines.ts`):
the absolute line number is the cursor (`transcript --cursor` returns the same), empty, unfinished
and non-object lines are skipped. The adapter decides only what an entry means.

The layout of `src/agent/`: `<provider>/` — the provider adapters; `transcript/` — reading, the index,
the format sniffer, normalization and tool summaries; `launch/` — launch inputs, the stamp, the session
environment (`providerLaunchEnv`) and the ssh agent; `prompt/` — the managed prompt and its modules; `index.ts` —
the provider registry; for Codex the App Server owner process has a separate folder `codex/owned/`.
The session status files live in `src/session/` (`status.ts`, `metricsFile.ts`), the model label in
`src/inventory/` (`modelName.ts`, `vendor.ts`).

## Exact external selection

`stitchmux transcript 'external:<provider>:<machine>#<UUID>' --json` accepts the exact key
from the inventory for Codex and Claude. The built-in machine selects the existing fleet transport,
the provider selects the regular parser. This is a storage selector, not a managed session alias and not a
new write address. The remote hop keeps the key whole; cwd/path are not accepted from the caller.

`stitchmux transcript app/<UUID> --json --tail 3` and the form with a machine prefix
`<machine>:app/<UUID>` read the persisted Codex JSONL without adopt, fork, starting the provider or writing the
managed registry. The task name and cwd do not take part in the lookup. Like the explicit CLI `external`, the read
does not require enabling automatic fleet scanning through `externalInventory`. Access is set by the
host account and the allowed remote CLI transport; a managed UUID requires a managed address.
The service API `external.history` keeps its own access policy and is not widened by this command.

`src/external/storage.ts` owns what is shared with the external-content lookup: the configured root,
no more than 8192 entries and eight levels, the exact UUID filename and a matching metadata identity.
Codex checks the first `session_meta`; Claude — bounded metadata with `sessionId`.
The Claude registry UUID and the native continuation ID are excluded from the external read equally.
A same-user regular file and the absence of group/world write are required; a symlink is not bypassed.
`src/external/transcript.ts` connects the confirmed file to the shared line reader.

The tail and backward limits are capped at 1000 lines. `seq` and `--cursor` are absolute numbers
of completed JSONL lines; `--before LINE --limit N` reads the previous window. An unfinished last
line appears only after a newline. The first request indexes the file in a streaming fashion, subsequent ones
index the append; the forward cursor keeps the existing meaning "everything after LINE".

The line index is chosen by the explicit provider and lies in `<cache>/stitchmux/transcript-index/`: revision 1
is `<sha256(path)>.sqlite`, revision n is `<sha256(path)>-v<n>.sqlite`. Claude and Codex are on revision 2:
the Claude parser does not count copies of model requests (`api-request-blob`) as messages, the Codex parser
reads custom tool calls. The `stats` counters are a running total over the file, so what is already counted
is corrected only by a rebuild: a revision change gives the index a new name, and the file is read whole once
at the first access; the usage facts are rebuilt in the same new storage, nobody
reads the old one. The namespace and the stored revision
change only when the semantics of the corresponding parser change; the metadata checks the revision
together with the provider. Ready offsets/statistics of an unchanged parser are reused without
re-reading the history. The transcript path is recorded in the metadata (`source`). Once a day (the first time a minute after start) the daemon
prunes the cache (`pruneTranscriptIndexes`): an index whose recorded transcript is gone; an index built by
a departed parser revision; an index that nobody has advanced for 14 days; files of the former JSON format. An index is opened for its `source` only
after a day of rest: closing the last connection to a database in WAL mode can remove its journal from under
a writer. The pass yields the loop every 100 indexes. A deleted index whose transcript is still being read
is rebuilt on the next read — this is the cost of a pass over the file, not a loss of data.
`--last-message` returns the last assistant text from the bounded window; external `--image`
is explicitly unsupported. This is a full transcript projection, not the authored-text external.history API
with its separate revision-pinned byte cursor.

The `user` role means the native role of the entry, not a cryptographic proof that a person
typed the text: the caller checks the origin of the permission separately. A missing
native timestamp stays null; the read time is not substituted for it.

Stored transcript: `source.available=true`, `kind=codex-jsonl|claude-jsonl`, exit 0; an empty successfully read
window stays available. Missing: `source.available=false`, error `transcript file not found`.
Unreadable, invalid metadata, ambiguous identity or a file change: false and `transcript file unreadable`.
In both refusals the JSON contains empty messages and a null cursor, exit 1; unknown cwd/path are empty
strings. An invalid UUID and a managed identity give an explicit CLI refusal. For external, `session.rc`
contains the passed inventory key or the exact `<machine>:app/<UUID>`; managed RC labels do not change.
An unsupported provider returns `external transcript provider is unsupported`, exit 1.

## Custom tools Codex

The Codex adapter keeps `custom_tool_call` with a text `input` and merges
`custom_tool_call_output` by the native `call_id`, like ordinary function calls. Structured output
is converted into text blocks; non-text parts get explicit markers. A native error
stays an error, and a call without a result stays unfinished. When different windows are read,
the result is linked through a shared fold, with no invented completeness.

`text-limit` limits every returned text entry. The completeness of the sequence
does not promise unlimited text, hidden reasoning or binary image payloads. The derived index
has schema version 2 and a separate file name: a reader of another version does not get an incompatible
cache. An invalid or former index is rebuilt from the unchanged provider transcript.
`test/codex-custom-transcript.test.ts` checks calls, errors, results in different windows,
malformed entries and the index rebuild.

## Native runtimes without a transcript file

Some native runtimes do not write jsonl: openCode and custom keep the conversation in their own
structured history. For them `stitchmux transcript` and the control `transcript.read` answer from
the same feed as `history.read`, and do not look for a non-existent file. The branch's criterion is the source, not the
mode: `providerFor(session).historyFile(session, m) === null`. This is NOT `hasNativeRuntime`:
the codex app-server is native, but its rollout file is real, and moving it to the feed would mean
trading a working transcript for a partial one.

The window is assembled by `src/context/transcriptWindow.ts`. The runtime pages the history backwards (the first page is
the newest entries, the cursor leads to older ones), so the reader takes pages until
`completeness: complete` and reverses their order: the whole conversation ascending results.
The same `tail`/`cursor`/`before`/`limit` arithmetic as over the lines of a file is applied over it,
and `seq` is the absolute number of the entry, so the consumer's cursor keeps its meaning. `mtimeMs` is
`null` (the feed has no file time), `source.kind` is `<agent>-native`.
`src/context/nativeTranscriptHistory.ts` accepts only a complete chain: without skipped
entries, repeated item IDs/cursors, a change of native identity/revision and contradictory boundaries.
Without the beginning of the conversation absolute numbering is impossible: an incomplete suffix gets no seq/cursor.
The read is limited by a shared 5-second deadline, 65,536 entries and 32 MiB of serialized entries.
Exceeding the budget, `unknown` or an incomplete chain give `source.available=false`, not a successful
empty window. An external cancellation acts also while waiting for the mailbox lock. For a large history
that does not fit these budgets, `history.read` is intended for paged reading.

OpenCode native pagination (`src/context/opencodeHistory.ts`) limits the number of **parts**, and
not only messages. A page returns the newest parts; the cursor keeps the opaque upstream
cursor and the pairs of native message/part IDs for the remaining prefix. The continuation reads these IDs through
the same authenticated SDK, does not re-read the changed head of the list and does not store copies of the text.
Reading the remaining suffix has a concurrency of no more than eight. A deleted anchor is rejected;
the generation/revision is checked by the shared history cursor. The feed's text and image budgets are kept:
the completeness of the sequence of entries does not mean an unlimited volume of text in each entry.

Claude in native mode stays file-based: the runtime writes its own jsonl next to its
`projects`, and the same claude parser reads it by `nativeTranscriptPath`, with absolute lines.
It does not go through the feed. An unsupported `--agent` (a subagent) for a non-Claude native runtime
gives `unavailable` with the words "this runtime keeps no agent transcripts"; for Claude native
the subagent file lies next to the main one and is read by the same path.

The absence of a live owner is "I don't know", not "empty": if the feed is unavailable, the answer is
`available: false` with a named reason, and not an empty successful stream.

## History search (`transcript --grep`)

`stitchmux transcript <addr> --grep PATTERN` searches the **whole** history of a session by the same address as
the other reads: managed, `machine:session`, App thread and `external:…`. The implementation is
`src/context/transcriptSearch.ts` (the search) and `src/commands/transcriptSearch.ts` (CLI, output).

The search does not open the storage itself: it reads through the same window reader as `--json`, in windows
`--before/--limit`. So file-backed, native and external runtimes give the same answer about the
content, and a match's `seq` is the absolute line that `--before` and `--cursor` accept.

- **What is searched.** The message text (`text`), the tool arguments (`input`) and its folded
  result (`output`). The arguments are decoded from JSON: string values are searched as written,
  without `\n` and doubled `\`. The id, uuid, paths, timestamps and the other service part of the entry are not
  searched.
- **Range.** By default — the whole history. `--cursor`, `--before` and an explicit `--tail` narrow it.
  The answer always names the range that was viewed and the number of messages, including an explicit zero: "found nothing"
  cannot be confused with "did not look".
- **Matches.** Up to 50 by default, `--limit` up to 1000; the **newest** are kept, the total counts
  all and says how to reach the older ones (`--before <SEQ of the oldest shown>`).
- **Pattern.** A JavaScript regular expression; `-F` is a literal. The case is smart-case: with no capital
  letter — case-insensitive (an escape like `\S` does not count as a capital); `-i`/`-s` set it explicitly.
  An empty, invalid or empty-string-matching pattern is rejected before reading.
- **Filters.** `--role` and `--kind` accept the contract's values separated by commas; an unknown
  value is rejected with a list of the allowed ones.
- **Output.** A table `SEQ AGE ROLE KIND FIELD MATCH` with an excerpt around the first match
  (`(+N)` — more matches in the same message); on a TTY the match is highlighted. `--json` is the same
  `session/source` header as the window's, plus `query`, `scanned`, `total`, `truncated`, `matches`
  with `excerpt: {before, match, after}`. Exit 0 — found, 1 — not found or not read
  (the line says which).

The file is read in batches of ~32 MB of source bytes (250–4000 lines), with garbage collection between them:
the line size of Claude (~2 KB) and Codex (~26 KB) differs by an order of magnitude, and the number of lines as the unit
gave either a slow search or a peak of 1.6 GB. Measured on the whole history: 94 MB of Claude — 0.4 s and
a 217 MB peak; 774 MB of Codex — 0.9 s and 571 MB. A tool result that landed in the next batch
after its call is not folded into the call, but is found as a separate `tool_result` on its own
line — the text and the line number are correct. A native runtime without a line index is read as one
window.

## Search across all conversations (`search`)

`stitchmux search` answers a question in which there is no session yet: where this was discussed, how it was fixed,
what was decided yesterday. It reads the **storage**, not the list of sessions, so it sees conversations whose session
was deleted, replaced by a fork or never was managed. The implementation is `src/context/storedConversations.ts`
(the enumeration), `src/context/corpusSearch.ts` (reading and matches), `src/context/corpusShards.ts`
(the layout across processes), `src/commands/search.ts` (CLI, fleet, output), `src/context/searchJournal.ts`
(the search journal); the wire form is
`src/context/corpusSearchSchema.ts`.

**The machine's list of conversations.** Claude: every `<uuid>.jsonl` in all known profile roots
(`knownProjectsDirs`). Codex: every `rollout-*.jsonl[.zst]` in `sessions` and the neighbouring
`archived_sessions`, grouped by thread. Transcripts of spawned agents (the files next to a
Claude session) do not count as conversations: this is the tool's work, it is read through the parent's `--agent`.

**Address.** The one that `stitchmux transcript` accepts: `<machine>:<name>` for the file that a managed
session reads now, and `external:<provider>:<machine>#<uuid>` for everything else. The `lines` field
says whether the address opens the found line: an early or compressed Codex file and a second Claude file
under an id owned by a session are searched, but not read line by line — in the output their `SEQ` is `-`.
The external reader looks for a Claude id in all known profile roots, starting with the machine's root.

**Three questions with one command.**

- `search PATTERN` — lines: the matches grouped under the conversation's address, with `SEQ`, age,
  role and an excerpt. The newest `--limit` (50) are kept, the total counts all.
- `search PATTERN --map` — where a topic lived: a row per conversation with counters (all, the user's,
  the agent's), the first day, the age of the last match and the newest line. All matches are counted,
  not only those that fit in `--limit`: a topic discussed for months gives thousands of
  lines, and the newest fifty are all from this week.
- `search --project X` or `search --since WHEN` without a pattern — an outline: each user
  message and the agent's last answer to it, in order. The agent's intermediate lines between
  tool calls are not part of the outline.

**What counts as said.** By default the `message` kind of the `user` and `assistant` roles is searched:
by volume a conversation is tool output, and a phrase found there is rarely the conversation that is
being looked for. Text that the harness inserted on the user's side (a reminder, hook output, a notification about a
background task, the summary after context compaction, `environment_context` and Codex instructions) the search
assigns to the `system` role: this is said by the harness, not by a person. `--kind` and `--role` choose otherwise;
a named `--kind` removes the assumption about the role, because the role of a tool result is `tool`.

**Filters.** `--project` — a part of the working directory, the session name or the project declared by the
directory's repository, case-insensitive;
`--since`/`--until` — `today`, `yesterday`, `7d`/`12h`/`2w`, a day or a timestamp (a day is the whole day
in the machine's timezone); `--provider`; `--machine`/`--local`. A file in which, by the time of its last record,
there cannot be a message from the range, and a Codex file that started after the end of the range, are not read and are
counted in `skippedFiles`. A message without a time falls into no date range.

**Reading.** Each file is read as a stream once, by the same provider parser and the same
`matchMessage` as `transcript --grep`; the lines are numbered as in the transcript index,
so `SEQ` is accepted by `--before`. There is no index and no background work between searches. The source path is not
passed to the parser: with it, the parser opens the transcript of every spawned agent to describe
the call, and that alone increased reading 5.8 GB from 10 to 46 s. Lines are cut at the newline byte:
a Codex line reaches 26 MB and arrives in pieces, gluing it as text cost the square of the length
(150 s on 2 GB with 7 s of decompression).

**Processes.** Reading a conversation is decoding and JSON parsing on one core. Conversations are
independent, so they are distributed by size among several copies of the program (`_search-shard`, up to 6, one
per 512 MB, one core is left to the machine); each returns its newest matches. A share whose
process did not answer is read in the main process — it does not stay unread. Measured on 14.8 GB
(269 conversations, 271 files): one process — 41–74 s depending on the machine's load, six —
10–13 s; a search over a day for one project takes under a second.

**Whose conversation, and the whole text.** Each match and each conversation in `--json` carries `repository`
(`owner/name` from the `origin` of the working directory, while the directory remains a checkout), `project` — the project
that this repository calls its own in `.passport.json` (no field if there is no declaration), and
`ofSession` — the session
that the conversation belongs or belonged to: the one reading it now or the one under whose title
the file it left at `/clear`, a fork or compaction is opened. The ownership rules are in
[session identity](session-identity.md). `--full` puts the whole message text into `text` instead of an
excerpt; without it `text` is `null`. `--full` is not accepted for human output: a line per
match cannot hold a whole message. `search --schema` prints the JSON Schema of the answer (`answer`) and
of the search report (`report`).

**Receipts by mark.** `search PATTERN --receipts` answers where each distinct value
found by the pattern landed: the match key is returned by the same matcher that searches lines, the collection goes in the
same pass, shares and machines are merged by one function (`mergeReceipts`). The form and the rules are in
[session identity](session-identity.md#where-a-labelled-message-landed). In the pattern `^` and `$` are
the edges of a line of the message, not of the whole message: a message is multi-line, and the search behaves as
line-by-line — both here and in `transcript --grep`.

**Fleet.** Each machine searches its own storage: the command performs the search here and asks the other
machines to perform the same with `--local --json`, passing the compiled pattern and absolute times.
Conversations do not travel between machines, only matches. A machine that did not answer or does not know the
command is named by a `NOT SEARCHED` line with the reason; its silence is not "no matches". Exit 0 —
found, 1 — not found, 2 — not found, and some machine was not searched.
The machine being asked is passed `--asked-by <machine>`: so it knows that the search belongs to the
asker, and does not record it in its journal.

**The search journal.** Each search leaves one line in `<state>/search-journal.jsonl` of the machine
where it was asked (`src/context/searchJournal.ts`): when, how it was asked (`cli` or `control`), who —
the managed session by `STITCHMUX_SESSION` (`<machine>:<name>`), the Claude or Codex conversation by the address that
`transcript` opens, the control API call's principal, or `null` when nothing named the
caller, — the command's directory, the mode (`lines`, `map`, `outline`, `receipts`), the question in the same form
as the answer's `query`, each machine's answer, how many were found and how long it took. The environment is the
caller's word about itself, not a proof. The command writes the line after the answer; the control API — in the daemon,
when the stream reached the last frame; a stream that the reader left earlier received no answer and
leaves no line. A machine asked on behalf of another (`--asked-by`) writes nothing, so
the fleet's journals add up without repeats. The file rotates at 8 MB, two previous generations are kept;
a line that the journal did not accept is named in the stitchmux log, and the search does not lose its answer.

**Report.** `search --report` (`src/context/searchReport.ts`, the output is `src/commands/searchReport.ts`)
reads the journals of all the fleet's machines for a period (`--since`, 7 days by default; `--until`): each machine
reads its own, the others are asked by the same command with `--local --json`. The output: the number of searches by
mode, the share of empty ones and the share with an unsearched machine, the time (median and nearest-rank p95,
maximum), a table of callers and the newest `--limit` (20) searches. Unreadable journal lines
are counted and named; a machine whose journal was not read is named by a `NOT READ` line, and the exit is then 2.
`--json` returns the journal lines with each one's machine.

## Files of one Codex thread

Codex keeps one thread in several files when it is long: Desktop splits it into
`rollout-<time>-<id>.jsonl` and subsequent `rollout-<time>-<id>_<segment>.jsonl`, and finished or
long untouched files it compresses into `.jsonl.zst` (the CLI does this to whole idle threads too).
In each file the first record is the thread's `session_meta`. There is one name parser:
`src/agent/codex/rolloutFiles.ts` (`parseRolloutName`, `codexRolloutFiles`, `currentRolloutFile`).

- Codex's `historyFile` is the current file: the newest uncompressed one. Transcript, status and usage read it.
  Earlier files are not part of the window; the transcript JSON reports their number in `window.earlierFiles`,
  and `reachedStart` refers only to the file that was read.
- Whether there is a conversation is decided by `codexHistoryPresent`: any file of the thread, including a compressed one. The supervisor
  (`src/commands/run.ts`) and the native launch no longer block the session as "missing rollout" if
  Codex compressed its journal; the resume of a compressed thread is done by Codex itself.
- External thread discovery shows a thread once, by its current file.

## Formats (verified on real files)

| | Claude Code | Codex |
|---|---|---|
| File | `~/.claude/projects/<enc-cwd>/<uuid>.jsonl` | `~/.codex/sessions/Y/M/D/rollout-*-<id>.jsonl`; a long thread also has `rollout-*-<id>_<segment>.jsonl`, finished files may be `.jsonl.zst` |
| Wrapper | `.type` = role; `.message.content[]` | `.type=response_item`; `.payload` |
| text | `{type:text\|thinking, …}` | `{type:input_text\|output_text}` |
| tool call | inline `{type:tool_use, name, id, input}` | top-level `{function_call, name, arguments(JSON string), call_id}` |
| tool result | user `{type:tool_result, tool_use_id, content}` | `{function_call_output, call_id, output}` |
| reasoning | `{type:thinking, thinking}` (the text is there) | `{reasoning, encrypted_content, summary[]}` → the summary text, with `summary: []` — `text: null` |
| tokens | `.message.usage` | a separate `event_msg/token_count → info.*_token_usage` |
| roles | user/assistant | user/assistant/**developer**(→system) |

For Claude two records are not read as a "role + `message`" wrapper. `type: attachment` with
`attachment.type: queued_command` is what was queued while a turn was in progress: a person's message
(`humanTurn: true`) or the runtime's own word (a notification about a finished background task); the text or
blocks are in `attachment.prompt`, the time in `timestamp`, and it is read as a user message.
`type: api-request-blob` is a copy of what was sent to the model, by hash, without a time: everything in it is already
recorded by its own dated entries, so it does not count as a message of the conversation.

The absence of a summary is a sign in the data, not a string. For encrypted reasoning `text` is `null`
with `rawType: 'reasoning'`; there is no placeholder in the text. A placeholder string would make the consumer recognize
it by comparing the text, and this comparison is wrong in both directions: a real summary that happened to be
written that way would be swallowed, and a change of our wording would silently turn all placeholders into
content. The control-service content stream has lived by the same rule from the start — it publishes
`reasoning-summary` only when there is a summary.

## Claude subagents and the end time of a call

Claude Code starts subagents with the `Agent` tool. In the session file this looks as follows: a `tool_use`
with `subagent_type`/`description`/`prompt`, a fraction of a second later a `tool_result` "Async agent launched
successfully" — and on the result record itself, in `toolUseResult`, lie `agentId`, `status:
async_launched`, `resolvedModel`. The subagent writes its transcript to
`<uuid>/subagents/agent-<id>.jsonl` next to the session file (plus `agent-<id>.meta.json`), and when it finishes,
the runtime inserts into the main feed a `user` message `<task-notification>` with `<tool-use-id>`,
`<status>` and `<result>` — the subagent's final text.

The adapter (`src/agent/claude/transcript.ts`, `src/agent/claude/subagent.ts`) makes one
entry of this:

- an `Agent` call has an `agent`: id, type, description, model, `state` (`running` | `finished`),
  start and end, the number of tool calls and the total usage from the subagent's file, `available`
  (the file was in place). Usage is counted once per API message: the blocks of one reply share
  `message.id`, and without this a two-block reply would cost double;
- an asynchronous call stays `done: false` while the subagent works. The end is decided by two witnesses, in
  order of strength: a notification in the window (it names the call and the status) or the subagent's file ending with its
  own text with no call after it (`idle`). The launch receipt by itself does not prove
  the end. `result` is "N tool calls", `resultText` is the subagent's report;
- the notification keeps the `message`/`user` kind, but gets `title: task-notification` and the
  `toolCallId` of its call — the link is read from the full text BEFORE the clip, so truncating a long
  report does not break it;
- every folded call (Claude and Codex) has a `doneAt` — the write time of its `tool_result`.
  Without it a consumer computing a chronology knew the start of a call and did not know its end.

The subagent's file is read by the same parser: `stitchmux transcript <session> --agent <id>` and
`transcript.read { agent }` substitute `subagents/agent-<id>.jsonl` for the session file; for
Codex the answer is `unavailable` with the words "this runtime keeps no agent transcripts". The subagent's facts are
cached by mtime (`MtimeCache`): a finished file no longer changes, but it is asked for in every
window containing the call.

`--text-limit CHARS` (control: `textLimit` up to 65,536) raises the entry's text limit: the default
clip (6000) is sized for a listing, not for a report, and a consumer parsing a notification or
showing a long reply whole needs the text without a cut.

## Reading the untyped boundary without `as`

Raw JSONL is an external untyped boundary (the format belongs to the agent). It is read
through the type guards in `normalize.ts` (`isRecord`/`str`/`rec`/`num`/`flattenContent`) — this is
the allowed exception "an isolated adapter over an untyped external", zero `as`/casts.

## Adding a new agent

1. `src/agent/<agent>/` — implement `AgentProvider`.
2. Register the provider in `src/agent/index.ts`.
3. Add a value to `AgentKindSchema` (`chat/identitySchema.ts`).
The core (`list`, `transcript`, TUI) does not change — it works with the contract.

## Codex lifecycle boundary

The Codex provider implements transactional first-rollout binding, resume, transcript, tokens and model
parsing. The pending generation lives separately from the ready Session and is bound by the exact persisted
launch marker; cwd/mtime never select a rollout. The production boundary remains the ordinary
per-session Codex TUI under tmux; an external App
Server does not become a second driver or transcript source. The decision and probes:
`docs/decisions/2026-08-10-codex-process-tui-driver.md`.

## What a message means

The meaning of a message is added once by the owning daemon, for all readers (`src/context/describeMessage.ts`).
A consumer's own list of tags, tool names or command forms is a defect of this place.

- `parts` (`src/agent/transcript/messageParts.ts`): what the person said, what they pasted and what the
  runtime inserted, in order. A tag counts only at the start of a line or right after another tag: one quoted
  inside a phrase stays the phrase's text. An insertion is closed by its own id. `isHarnessText` reads the same tables.
- `step` (`src/agent/transcript/step.ts`): what the call does, the same for all runtimes, and on what.
- `letters` (`src/chat/transcriptLetters.ts`): letters sent by a command. They are taken from the ledger and
  the outbox of this machine by sender, time and id. While the command is running or if it crashed before writing, the addressee and the text
  are read from the command itself, and `state` is `sending` or `failed`. The same field is carried by a call in the live stream.
- `turnId` (`src/agent/transcript/turns.ts`): the turn the message belongs to, with the same id as in the
  live stream and in `nativeHistory`. The transcript names a turn once, at its start, while the read window usually
  starts later, so the turn is searched upward from the window, and what is found is remembered. What starts a turn is decided by
  one runtime rule (`src/agent/{claude,codex,antigravity}/turns.ts`): the stored history
  is built by it too. A letter attached to a running turn is known from the steer journal. A turn longer than
  20,480 lines above the window is not searched: `turnId` is then `null`.
- `model`, `provider`: who answered, if the runtime recorded it.

There is no key when there is nothing to say: plain text has no `parts`.

## Who sent a message

Everything that enters a conversation from outside the model, the provider records as a user message: what was typed by
a person, a letter from another session, a hook return, a notification about a background task. A consumer that
acts on a person's words needs to know which of these a person sent, and only the owner of the history can answer: letters
lie in the stitchmux ledger, what it typed itself — in its journal, and the harness's record forms
are read by its own parser. The implementation: `src/context/messageSender.ts`,
`src/context/exactMessage.ts`, `src/session/sentKeys.ts`.

`transcript --json` and `transcript --grep --json` carry on every user message of a managed
session the `sender` field — a verdict and a reason:

| verdict | what it means | judged by |
|---|---|---|
| `person` | entered in the provider's client: typed, pasted, dictated, sent during a running turn | none of the conditions below |
| `session-letter` | a letter of another session, delivered by stitchmux | the envelope `[chat from …` (including inside a Stop-hook return) and its `id` is in this machine's ledger |
| `routed-input` | input through a router or an application; the author is not a confirmed person | the envelope `[input via …` / `[application input via …` and its `id` is in the ledger |
| `harness` | the harness speaks: a hook return, a task notification, a reminder, local command output | the harness's record forms |
| `stitchmux-keys` | typed into the pane by the `stitchmux send` command | the text's fingerprint is in the typed journal for this session, no earlier than ten minutes before the message was recorded |
| `unverifiable` | reads as a letter or routed input, but there is no such message in the ledger — or the text was read truncated | — |

The verdict is about who sent, not who wrote the words: pasted text was sent by whoever pasted it.

`stitchmux send` types text by keys, and in the history it is indistinguishable from what a person typed. So
every send leaves a line in the state directory's `sent-keys.jsonl`: the session, the text fingerprint,
the time and who ran the command. The text is not stored — it already lies in the conversation. The boundary is named in the
reason of the `person` verdict itself: keys sent into the pane bypassing stitchmux are recorded nowhere and read the same way.

A truncated text has lost what distinguishes the senders — the letter's id and the typed fingerprint — so
it is never called a person: the verdict is `unverifiable`, and the whole message is read by id.

### One message whole

A message is quoted to other systems by its `id`: the provider record's id and a part of the record,
`<record>:<part>`. The agent sees the record's id in its own history, so `transcript <session>
--message ID` accepts both it and the full id. The answer is `target`, `messageId`, `outcome`, `observedAt`
and `message` (`id`, `seq`, `recordedAt`, `text` whole, `sender`). The outcomes: `resolved`; `not-found`;
`not-user-input` — the id names an agent's reply or a tool call; `ambiguous` — the record has several
user messages, the full id is needed; `too-large` — the text is larger than 256 KiB and is not
returned truncated; `unsupported` — the runtime has no history file; `unavailable`. Only the lines
of the file in which the record's id occurs are read. In the `--grep` table the `ID` column stands next to `SEQ`.

For a thread outside stitchmux the same question is answered by the control service's `external.message` operation.
