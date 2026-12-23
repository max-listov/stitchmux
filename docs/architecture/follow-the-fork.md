---
title: Follow the fork — the current conversation uuid
description: How stitchmux detects a Claude Code conversation forking to a new session id and re-pins the registry
type: architecture
status: active
created: 2026-07-14
updated: 2026-12-22 11:50 +04:00
---

# Follow the fork

## The problem (a real incident, 2026-07-14)

The invariant "one fixed uuid per session" is **wrong for Claude Code**: when the context overflows
(and possibly in other undocumented cases), sending the next message
**forks the conversation** — a new session id, a new jsonl with a copied tail of the old one
(including the `custom-title` event), running under the Claude daemon (`bg-pty-host`,
v2.1.200+). Meanwhile the process argv in the pane still says `--resume <old-uuid>`.

Observed live on a managed session: the conversation moved `e8f056d3 → 711f8574`. All
jsonl-derived stitchmux data (preview, activity, transcript, CTX fallback) froze
on the old file, the live conversation surfaced as a duplicate in external, and a restart would have brought up a
conversation three days old. The official docs do not document the fork (and in places claim
the opposite) — so detection is built **with no assumptions about the fork's trigger**.

## Model

The single source of truth about "the session's current conversation" is **the transcript directory itself**:

- The identity is the **RC name**: on every launch stitchmux passes `-n <rcName>`
  (`<rcPrefix>-<name>`), Claude writes it to the jsonl as a `custom-title` event, and **a fork
  inherits it in the first lines** of the materialized file.
- "The current conversation of session X" = the jsonl in X's project folder whose head carries X's title and whose
  **last message** is the newest (the record's timestamp, not the mtime — the mtime lies: opening the file in the
  desktop app bumps it).

## Implementation

| Layer | What it does |
|---|---|
| `src/agent/claude/fork.ts` | `detectFork(s, m, rcTitle, takenUuids)` — scans the project folder, applies the guards, picks the newest titled candidate |
| `src/agent/index.ts` | the optional contract hook `AgentProvider.detectFork` + the wrapper `forkedUuid(s, m, all)` (it excludes the uuids of other managed sessions itself) |
| `src/session/registry.ts` | `updateSessionUuid` — atomic re-pinning of a single registry row |
| `src/session/heal.ts` | every heal pass (daemon, 30s): follow-fork first, then the start decision — a restart always resumes the live conversation |
| `src/agent/claude/writers.ts` + `tui/discover.ts` | `externalResumingUuids` — external discovery ignores processes INSIDE managed panes (the ancestor is `stitchmux _run`): after a fork the pane's argv still carries the old uuid, and without the filter the dead conversation would surface as a "live" external duplicate; a fork in transit (bg-pty-host is also a descendant of the pane) is follow-the-fork's concern, not external's |
| `src/util/readLines.ts` | shared byte-level head/tail readers (extracted from agent/index + tui/discover — fork detection needs them too, without import cycles) |

The daemon is the **only writer** of the registry on a fork (TUI/list only read and
pick it up on the next poll, ≤30s). Log: `follow fork: conversation moved`.

## Guards (a candidate must pass ALL of them; in doubt → leave it alone)

1. `<uuid>.jsonl` in the session's project folder; not the pinned uuid and not the uuid of another managed session.
2. **stat prefilter**: the candidate's mtime > the time of the pinned file's last message
   (mtime ≥ the last record, so a file that is old by mtime holds no new messages) —
   the daemon's 30-second tick goes around with stats instead of reading every transcript.
3. The head (16KB) carries the session's `custom-title == rcName`. Two sessions living in one
   folder have different RC titles — someone else's fork will not be claimed. A manual
   resume of an ancient conversation with the same `-n` appends the title to the TAIL of its file — the head scan
   does not see it, so there is no false positive.
4. The candidate's last message is **strictly newer** than the pinned one's (equality = no move;
   after re-pinning nothing is newer → stability, no flapping).
5. The candidate's last message is newer than the session's **registration** (`registeredAt`,
   `predatesRegistration` in `src/agent/claude/fork.ts`). The title is a name: `rm` leaves the
   files of a deleted session, and a new session of the same name in the same folder starts under the same
   title. It has no file of its own until its first message, the pinned time is minus
   infinity, and without this guard the newest old file read as "the conversation moved":
   `new` handed out a fresh uuid, and a tick later the registry was already looking at the conversation of the deleted session. Rows
   registered before `registeredAt` existed have no boundary.
6. Of several that pass (a fork of a fork), the newest wins.
7. A conversation without a single message (right after `/clear`) stands at the time of its first record
   (`conversationStandsAt`): it is newer than the abandoned one and does not yield back to it.
8. While the session's sleep or wake is unfinished (`sleepUnsettled`), there is no re-pinning. If the conversation
   moved right after the wake, the client waiting for it counts the wake as successful.

## What is fixed automatically

Re-pinning the registry heals everything at once: the row's preview/activity/order,
the conversation in the inspector, the CTX fallback, the resume on restart/reboot; the external duplicate of the
fork disappears (the uuid became managed), and the OLD uuid does not surface as an external duplicate
thanks to the pane filter `externalResumingUuids`. The old jsonl files stay on disk
untouched.

## Tests

`test/fork.test.ts` — detection and re-pinning; `test/new-after-rm.test.ts` — `new` → `rm` →
`new` with the same name and folder, the heal pass keeps the new uuid; `test/ensure.test.ts` — follow on every
pass; `test/writers.test.ts` — the pane filter of external discovery (mirrors the real
process tree of the incident).
