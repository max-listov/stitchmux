---
title: Session identity (`whois`)
description: How a program outside stitchmux learns which session this is, from a window title, an address or a provider identifier — with one typed answer, a fleet list and a change stream
type: architecture
status: active
created: 2026-11-10 21:47 +07:00
updated: 2026-12-05 23:45 +04:00
---

# Session identity

A program outside stitchmux meets a session by one of its names: by a window or pane title, by the
identifier the provider gave the conversation, or by an address. `stitchmux whois` answers any of
these with one form — `SessionIdentity`: what session this is, where its folder is, which repository the folder
belongs to, which project that repository calls its own and under which provider identifiers the session has lived.

Implementation: `src/session/identitySchema.ts` (the answer's form), `src/session/identity.ts` (assembly),
`src/session/whois.ts` (parsing the question and matching), `src/session/repository.ts` (the folder's repository
and project), `src/commands/whois.ts` (CLI, fleet, stream).

## What an identity contains

| field | source |
|---|---|
| `address`, `machine`, `name`, `provider`, `archived` | the session registry |
| `title` | the name the session is launched under (`<rcPrefix>-<name without cc->`); the provider shows it in the window title |
| `dir` | the registered working folder, on the session's own machine |
| `repository` | `owner/name`: how the checkout of this folder named itself (`identity.repositoryId`), and without a declaration — from the `origin` address; `null` if the folder does not exist, is not a checkout or nobody named it |
| `project` | the project to which repositories assign this folder by their declarations in `.passport.json` — the rules are below; the field is absent when nobody declared it or the declarations diverge |
| `productName` | the name people write that project with (`identity.productName`), of the session's checkout or else of the project's others; the field is absent when none declares it. `project` stays the key to compare by |
| `checkouts` | the project's checkouts on the session's machine: folder, repository, role and a "the session is here" flag; present together with `project` |
| `presentation` | the project's face: an icon, a short name and a description of the picture (`sha256`, size, type); the field is absent when no checkout of the project declared a face |
| `running` | the daemon's last observation; `null` when the daemon is not running |
| `model` | the active model that this machine's daemon last observed in its `inventory` (a raw model id or a provider label, up to 512 characters); `null` if the session is not running, the daemon is unavailable or the model has not been observed yet; absent only on older fleet peers |
| `conversation` | the provider identifier the session reads now |
| `conversations` | all identifiers over the session's life, from oldest to newest, with the time of the first and last record |
| `createdAt`, `lastActivityAt` | the session's registration time (`registeredAt`: `new`, `adopt`, a session fork), and for rows without it — the first record of the oldest conversation; the last record of any conversation |

**The repository answers "where", the project answers "whose".** A product's public source, its private working
half and companions are different repositories of one project, and only the repositories themselves can say so,
in `.passport.json` at the checkout root. The declaration format and the reading rules belong to
DevKit: `src/session/project.ts` calls `describeProject` from `stitchdevkit/project`, and one function
answers every program that shows a project. Its code is bundled into stitchmux, it is not needed separately on the
machine. Under these rules:

- a checkout belongs to its own `identity.project`, and if it has none — to the project of a neighbour in the parent
  directory whose declaration names this repository as its source (`source.repositoryId`);
- a folder outside a checkout that itself contains checkouts belongs to the project to which each of
  them reduces, and to none if any of them reduces to another or to no project;
- two neighbours with different projects give none, and the name of the folder or repository does not
  become a project. The `project` field is then absent, and `repository` remains the key.

The project is determined by the machine where the folder lies: a question to the fleet brings it along with the rest of the
answer. What has been read is remembered per file and reset when the file changes. The stream therefore reports
the session anew when `origin` was added to a checkout, a declaration was rewritten or a half appeared nearby,
and a repeat pass costs only a `stat`.

**The project's face is the `presentation` of the same declaration.** The session's checkout is asked first, then
the project's source, then the others. A picture outside the checkout, a substituted type and an SVG with a script do not
become a face. No declaration — no face: it is not guessed from the folder name or from a favicon.

The identity carries only the digest. The bytes themselves are served by `project.picture` by the address of any session of the project
and the digest: they are read by the machine where the folder lies. The same picture has one digest on all
machines, so a consumer asks for it once and stores it by that digest. If the file has been rewritten since,
the old digest answers nothing.

Codex App threads carry the same `project`, `productName` and `presentation` in `external.list` and its stream, by the thread's folder.
The picture is read by the address `<machine>:app/<thread id>` while the thread is in this list.

The reader may be older than the daemon. A picture of a type unknown to it arrives as `null`, while the session and
the rest of the stream remain. The list of providers is closed: a new provider is a breaking change of the
contract and is announced by a release
([decision](../decisions/2026-12-08-control-response-additive-tolerance.md)).

Nothing new is recorded for the sake of this answer. The registry keeps one identifier — the current one, and
there is no journal of previous ones: it would be correct only from the day it appeared. The session's previous lives are read
from the provider's storage.

## Session lives

Claude Code does not keep one identifier for the whole life of a session: `/clear`, a fork on context overflow
and compaction start a new file under a new identifier. Each such file is opened by
a `custom-title` record with the name the session is launched under — the same mark by which the daemon
[follows a fork](follow-the-fork.md). A session life is a `<uuid>.jsonl` file in its project folder
that is opened by its title.

Three fences, each in favour of "do not attribute":

- an identifier that another session is reading now belongs to that session, whatever title the file
  was opened with;
- a title shared by two sessions of one folder (`cc-x` and `x` are launched under the same one) gives
  neither of them any previous files — only the current identifier remains;
- a file without a title (a conversation started by hand) and a file with the title of a deleted session belong to nobody;
- a file whose last record is earlier than the session's registration is not its own, even with its title: it is
  the conversation of a deleted session of the same name in the same folder. One rule for the `whois` lives,
  the `ofSession` of search and [following the fork](follow-the-fork.md) (`predatesRegistration`).

For Codex and OpenCode the identifier is one for the whole life of the session, and the list consists of it.

## Question and matching

The question is one string, and every kind of it is matched exactly:

- **a provider identifier** (a UUID or `ses_…`) — against any identifier in `conversations`,
  current or previous;
- **an address** `<machine>:<name>` — only the named machine is asked;
- **words** — a window title or a bare name. The title is split on spaces, and the session is found when
  one of the words is wholly equal to its `title`. A prefix, a longer name and a similar name are not a
  match: the session nearest by name is a different session, and work attributed to it is attributed
  wrongly without a single sign of the error.

The `found` field names the outcome: `session` — exactly one session; `ambiguous` — the question fits
several, all of them are in `candidates`, none is chosen (a bare name that exists on two machines);
`conversation` — an identifier that no session reads or has read: the answer says on
which machine the conversation lies, by which address `stitchmux transcript` opens it, in which folder it went
and by which title it is opened; `none` — nothing.

## Fleet

Each machine answers for its own sessions: only it reads its registry and the provider files next to
it. The command asks each (`whois --local --json`) and merges the answers; `machines` names
the ones asked and those that did not answer, with the reason. An answer that names a machine other than
the one asked does not count as that machine's answer. Exit 0 — a session or a conversation is found, 1 — not a session
or ambiguous, 2 — not found, and some machine was not asked.

`whois --all` returns all the fleet's sessions in the same form.

## Change stream

`whois --follow` — the identities of this machine's sessions as they change, NDJSON:

- `{"event":"session","session":{…}}` — the session as it is now. Each arrives once when
  the stream opens, so no separate first read is needed and nothing can fall
  between it and the stream; then — again when anything changes other than the activity times: the folder, repository, project,
  active model, provider identifier, whether it is running, the archive;
- `{"event":"gone","address":…}` — the session left the registry.

The activity times are not part of the comparison: they move with every message, and the stream would become
a "who is busy" feed, which the [event feed](session-events.md) already serves. They
get a new value in the next `session` line.

Changes are noticed by the two files that record them — the registry and the daemon's inventory; the state
directory is watched as a whole, because both files are replaced by rename. Under the watch
there is a rare re-read (30 s): a lost file event would otherwise leave the consumer with
an old folder or identifier without a single correction. What was read from the conversation files
is kept until the file changes, and a repeat pass over unchanged storage does not read the files.

### Fleet stream

The stream covers all the fleet's machines; `--local` leaves one. It observes its own machine by files, as
described above. Every other one it asks again 15 seconds after its previous answer — of its
daemon, by change (`_peer-read identities`): the rows the reader already holds are returned
as a fingerprint, and the daemon answers from a warmed read of the conversation files. The next question to a machine
goes out only after the answer to the previous one, so a slow machine is asked less often and never
twice at once.

The third kind of stream line is `{"event":"machine","machine":…,"status":"asked"}` or
`{"status":"unavailable","error":…}`. It arrives after the first `session` lines of this machine and
means "the machine has been read"; then — only when the machine's state or the reason changes. The sessions of a machine that
stopped answering are not announced as gone: they were not looked at. What went away during its silence
is reported when it answers again. A session is distinguished by its address: identical names on two machines are
two sessions.

A machine whose stitchmux or daemon is older than this question is called `unavailable` with a reason, and is not
asked by a workaround. A machine without a running daemon answers with the same answer, assembled by
the command itself. A question still in flight when the stream is stopped is aborted with it. The fleet's composition is read when the stream opens.

## Where the rest of the project is

A session sits in one checkout — usually in the product's source — while the task queue and the product's working rules
lie in the private half alongside. Which folder that is, the session has no other way to learn: the same
declarations that name the project name its checkouts too. `checkouts` are the checkouts in one
directory (next to the session's checkout, or inside the folder it is opened on) that reduce to
the same project. The role is the declaration's `identity.role`; without it, `private-workspace` for a checkout that
names its source, and `source` for the others. The field is absent from search answers: a row names its own
folder, not the neighbouring ones.

From inside a session, `stitchmux whois` without an argument answers about the session itself — by `STITCHMUX_SESSION`, only on
its own machine. For an address query (`<machine>:<name>`, including a self call) and a query by words/title,
`whoisHere` narrows the list of target sessions by the registry before assembling the identity, so a self query does not
call `git` and does not read the transcripts of the machine's other sessions (while keeping the full registry for the
`claudeLineage` rules and the identifiers in use). This is how an agent and tools like `StitchDevKit` find their
own address, model and working half without walking the whole machine and without a project registry.

## Own address in the environment

A process inside a managed session learns who it is from the environment: `STITCHMUX_SESSION` — the session's name on its
machine, `STITCHMUX_ADDRESS` — `<machine>:<name>`, the same key as in `address` above and in `stitchmux fleet`.
A program that signs its work with the session takes the address from here and does not assemble it from the host
name: the host name is not the machine's name in the fleet. The window title is the third name of the same session
(`title`), and `whois` finds it by that.

All three identity variables (name, address and chat capability) are set by one function,
`src/agent/launch/identityEnv.ts`, for every provider, after first removing the inherited ones:
a supervisor started from a managed session carries its identity, and it does not
pass to the next session. A session started before `STITCHMUX_ADDRESS` existed shows an `env` mark in
`list`/`fleet` until its restart; stitchmux does not perform the restart itself.

## Schema

`whois --schema` prints the JSON Schema of the three answers (`answer`, `list`, `event`), built from the same
Zod schemas that the answers are validated with between machines. A consumer reads by the schema and does not parse
the human-readable output.

## A person's lines across sessions

Exporting what was said is a mode of [search across all conversations](transcript-adapters.md), not a second
storage reader: `search --role user --since 1d --json --full --limit 100000` returns every
line of the person over a day across the fleet, with its time and full text. Each row and conversation carries
`machine`, `address`, `dir`, `repository`, `project` (the same field and the same rule as for a session) and
`ofSession`: the session the conversation belongs or belonged to, by the same rules as the session lives
above. `session` remains the answer to another question — who reads this conversation now.

## Where a labelled message landed

A program that inserts into a session, for a person, a message with its own mark — a record identifier,
a ticket number — learns which session received it not from the window title but from the message itself:
`search PATTERN --receipts --json` returns `receipts.marks` — one entry per each distinct
value the pattern found (the first capture group, and with no groups the whole match), and in it
`deliveries`: the conversations where it is present, with the same ownership fields, the `seq` line, the role,
`messageId` and `receivedAt` — the time of the first message with the mark in that conversation. `--limit`
does not apply to the receipt; there are at most 10,000 distinct marks per machine, and `truncated` says there were
more. A Claude session continued in a new file carries copies of the previous messages under their own ids — such a
copy counts as the same delivery and stays with the conversation the session reads now. Nothing
else counts as a copy: for Codex the message id is the line number of the file. The recipient session's address is
the delivery's `machine` and `ofSession`; `ofSession: null` means the conversation belongs to no
managed session. A mark
that occurred in two sessions is two deliveries: the choice between them is left to the consumer.
