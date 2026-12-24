---
title: TUI and dev/test flow
description: How the terminal UI (Ink) is built and how to run, edit and test it, including headless e2e through tmux
type: architecture
status: active
created: 2026-06-09
updated: 2026-12-22 11:45 +04:00
---

# TUI (Ink) and the dev flow

## What it is
`stitchmux` without arguments on a TTY → an interactive terminal UI on **Ink** (React → Yoga →
ANSI; the same class as Claude Code). There is one screen and it always takes the whole terminal (alt-screen):
two header lines, a table of sessions with groups, an inspector beside it (from 110 columns), an events line and a
keys line. The inspector shows the account, limits, context and the conversation of the selected row.

The structure is `src/tui/`:
- `segments.ts` — a screen line as a list of segments: the shared basis of the table, the inspector and the conversation.
- `dashboard/` — pure functions without React: groups and search (`tree.ts`), columns (`columns.ts`), the list window (`window.ts`), the layout
  (`screen.ts`), the header, details, hints. The view is checked without a terminal.
- `conversation/` — the conversation: reading, lines, scrolling. One module for both screens (the section below).
- `hooks/` — data and state (`useFleet`, `useProjects`, `useSessionList`, `useOpening`…).
- `components/`, `views/DashboardView.tsx` — output of ready-made lines.
- `App.tsx` — keys and actions; `run.tsx` — the loop "screen → open a session → return to the screen".

Grouping: project, profile, harness, state or no groups. The project is the one declared by the
repository of the session's directory; if none is declared — the directory path. The grouping and the inspector are remembered between
launches in `<stateDir>/dashboard.json`; collapsed groups, search and the cursor live while the process is open.

## Dev / Prod / self-update
Bun-stitchmux **replaced** bash-stitchmux locally (the bash daemon is killed, the plist is `.legacy`, the binary → `stitchmux-legacy`
as a fallback). Two modes, **decoupled** — editing the dev source does NOT touch the prod daemon that runs
the live sessions:

| Mode | Command | What it runs |
|---|---|---|
| **DEV** | `stitchmux-dev` | `bun run <repo>/src/cli.ts` (the source, `bun tui:hot` = `--hot` for HMR) — development |
| **PROD** | `stitchmux` | `bun ~/.stitchmux/app/stitchmux.js` (a ~1.7MB bundle) — live; the daemon `com.stitchmux.daemon` runs IT |

Launchers: `~/.local/bin/stitchmux-dev` → the source; `~/.local/bin/stitchmux` → the bundle.

**Invariant: ONE daemon (prod).** The dev one does NOT install a daemon → no collision of two ensure loops (two daemons
cannot share a registry — there was a real bug: bash and ours wrote different formats → junk sessions).
Both modes read one `~/.stitchmux-sessions` (JSONL Session schema) — reading from both is safe.

### Bundle + self-update
- **Build** — dev scripts in `package.json` (NOT tool commands — `stitchmux` does not contain them, they do not get into the client
  bundle): `bun run stage` → `bun build --target=bun --external react-devtools-core` →
  `~/.stitchmux/staged/stitchmux.js` (for a local test of the update). The logic is in `scripts/release.ts`.
  (`react-devtools-core` is external: Ink pulls it only in ITS dev mode, it is not needed in prod.)
- **Update**: `stitchmux update` — **the local staged one FIRST** (we test the build locally without a release and a commit), otherwise the published release, read and installed
  the way `install.sh` does it ([installation.md](installation.md)) → a daemon bounce (`kickstart -k` / `systemctl restart`)
  that ends when the new daemon answers with the new version.
  At startup the daemon rebuilds, by exact SHA-256, the embedded routed programs next to it (`peer-read.js`, `status-line.js`, `control-external.js`) and the native backend, even if the semver in `package.json` did not change; while `VERSION >= latest`, the background `autoUpdate` does not overwrite a locally applied dev build, and `bootGuard` automatically rolls it back to `.bak` on a crash loop. **Sessions survive** (tmux and the direct supervisors are independent of the daemon); each `_run` picks up the new code at the next restart. Rollback to the previous bundle: `stitchmux update --rollback`; returning to a signed release: `stitchmux update --force` with an empty `staged/`.
- The version is in the TUI header (`stitchmux vX.Y.Z · fleet`). Paths: `src/config/paths.ts`. SELF_ARGV (`src/util/env.ts`)
  distinguishes a compiled binary / a dev source / a bundle → the plist bakes in `bun ~/.stitchmux/app/stitchmux.js daemon`.

### Distribution to the fleet (GitHub Releases, no backend of our own)
Monitoring consumers use the resident [status snapshot](monitoring-status.md), not repeated
list aggregation. It is produced by the existing daemon observation loop.

- **Release invariants**: a release is born ONLY from a tag in CI; the tag sits exactly on the commit
  with this code (`git diff vA..vB` = what went in); a red check = the release physically does not exist;
  there is no local publish path.
- **Ceremony** — `bun run release X.Y.Z "notes"` (`scripts/release.ts`; NOT a tool command —
  only from the repo, the client has neither the repo nor a package.json). Locally ONLY the git part:
  a refusal on a dirty tree / non-main / an existing tag → the pregate `bun run check` → a bump of
  `package.json` → moving the CHANGELOG `[Unreleased]` section into a dated `[X.Y.Z]` →
  the commit `X.Y.Z: notes` → the tag `vX.Y.Z` → push. The same ceremony is cut into two halves for
  a conductor that runs the check between them and reports each step: `--commit X.Y.Z "notes"`
  (bump + CHANGELOG → a local commit) and `--tag X.Y.Z` (HEAD declares the version and carries its
  CHANGELOG section → tag → push). The one-shot command is their composition around the check. `--tag` (and therefore the ceremony) refuses without `STITCHMUX_RELEASE_RECORDED=1`: only the conductor that records every release in the publication journal sets this variable; a tag pushed by hand would have shipped a release without a record.
- **Tag checks and the exact-SHA proof.** In `.github/workflows/ci.yml` the job `plan` (`scripts/ci-proof.ts`)
  decides whether the checks `ci`, `smoke`, `darwin-native` and `darwin-oldest` need to run (all four go in parallel, with
  caching of `~/.bun/install/cache` and `.cache/test-timings.json` with promotion into the `main` cache).
  `workflow_dispatch` (a candidate run before the tag) and `pull_request` always run the full set of
  checks. On `push` (`main` and `refs/tags/v*`) a repeat run is skipped only when there is a
  completed `success` run of `ci.yml` for the same 40-character SHA (from `workflow_dispatch` or
  `push`, never `pull_request` and not the run itself), in which all four jobs (`ci` on `ubuntu-*`,
  `darwin-native` on the newest macOS and `darwin-oldest` on `macos-15`, `smoke`) really finished `success` (not `skipped`). The privileged
  jobs (`release`, `publish-sdk`, `activate`) do not restore mutable Actions caches. The tag version
  must match `package.json`; `--ci-assets` builds independent assets in parallel into one clean folder and
  seals it (`scripts/installer/releaseSet.ts`), the job `smoke` proves `install.sh` with `bun run installer:prove`, and `scripts/verify-client.ts` runs the `bun`, `node` and `browser-vm` checks
  concurrently after the package is installed.
- **SDK publication.** The job `release` installs the built archive into a clean project and attaches
  it to the GitHub draft. The job `publish-sdk` receives the same archive by artifact ID and SHA-256.
  In the npm settings the trusted publisher of the `@stitchmux/client` package corresponds to
  the repository `max-listov/stitchmux`, the workflow `ci.yml` and the environment `npm-production`.
  The official npm CLI publishes the archive through OIDC with provenance. A repeat compares the already available
  bytes of this version. An install by version from public npm passes both the typecheck and the runtime check.
- **Publication to the fleet.** The job `activate` checks the draft's commit, the SHA-256 of its SDK against the
  verified archive, the SHA-256 of `stitchmux.js` against the signed `SHA256SUMS`, and that the other files an
  installer reads are attached; only then it opens the GitHub Release (`--draft=false`). On a repeat the draft of
  the same commit can be continued. A published version is immutable.
- **Fleet subscription**: `stitchmux install` sets `releaseUrl = .../releases/latest/download/manifest.json` +
  `autoUpdate:true`. Every `updateCheckInterval` (default 300s; we set 60s on servers) the daemon compares
  semver and installs the newer release. Anonymous HTTPS + GitHub's CDN, no tokens needed.
  The daemon itself takes a release only when this machine has known it for
  `autoUpdateSettleSeconds` (default 600s) — this is the time a release lives alone on the first machine.
  It counts from the first look (`seenAt` in `release-check.json`), so the time a release spent as a draft is no part of it.
  `stitchmux update` by hand takes it at once; a bundle that disappeared from disk is restored without the wait.
- **Protection from a bad release, 2 layers** (`update.ts` + `util/bootGuard.ts`): (1) **preflight** —
  `bun <candidate> version` must return the right version BEFORE the swap (catches a bundle that does not load,
  live is not touched); (2) **boot-guard** — the daemon start counter (`~/.stitchmux/boot-attempts`):
  3 starts without a successful ensure tick → a return to `.bak` + exit≠0 → the boot unit brings up the old bundle.
  The first good tick clears the counter and records the bundle's sha256 as proven
  (`boot-attempts.proven`). A crash loop on a proven bundle has a cause outside the bundle (a lock after
  a crash, the disk, a dependency): `.bak` is not copied, the supervisor's restarts continue. A manual
  rollback: `stitchmux update --rollback`.
- **The supervisor does not give up**: the systemd unit has `StartLimitIntervalSec=0`, `Restart=always`,
  `RestartSec=15`. The systemd start limit is terminal, and its budget is spent by the starts of units with
  `Requires=stitchmux.service`: a looping neighbouring adapter ate half the budget while the daemon was failing on
  a lock. launchd (`KeepAlive`) does not give up either.
- **The unit converges only the installed app**: at startup the daemon rewrites an already
  installed boot unit to the definition of its own version (`convergeBootUnit`), but only when it
  itself is the default installation: the bundle, data in the default directory (`ownsInstallation`, the same
  condition guards the PATH shim). A daemon from a temporary directory (a test) or from the sources (`stitchmux-dev`)
  does not touch the unit: otherwise it would point `ExecStart` at its own bundle. That is how a full test run as
  root on Linux once rewrote the live `stitchmux.service`, and the next restart did not find the bundle.
  Test machines carry the label `stitchmux-test.service`, not the live one.
- **A new machine** — `install.sh`, then `stitchmux install`: [installation.md](installation.md).

### System log (`~/.stitchmux/stitchmux.log`)
JSON lines, levels `debug<info<warn<error`, the `logLevel` threshold in machine.json (default `info`, the daemon
re-reads it live — flip it to `debug` without a restart). Rotation by size (5MB × 3 ≈ a 15MB cap,
fixed — not config, so the log does not eat a server's disk). Events: daemon up/stop, heal (a session fell→a restart),
session new/start/stop/rm, update seen/applied/failed/rolled-back, boot-guard revert. `src/util/log.ts`.

### A command's exit code — the answer to the question about the address

Any command addressed to a session first checks whether such a name is in the registry, and only then
looks at the state. A miss on the name — a non-zero code and the line `unknown session: <name>`; the state
("not running", "no live pane", "already taken down") is a separate answer, and it may be zero.
The separation matters because a typo in the address is the most frequent error, and phrases like "not running" and
"nothing to capture" are true for a stopped session and false for a non-existent one: a consumer
judging by the code got "done" on a miss. The verdict check for each such verb is
`test/unknown-session-verdict.test.ts`; a new verb is added there as a line.

A command that was thrown prints ONE sentence, and the stack goes to the log: otherwise the runtime prints a cut-out of the
assembled bundle — line numbers over forty thousand and a piece of a foreign helper — where a person
expects the reason (`src/cli.ts`).

## Real data
`stitchmux` (the bundle) and `stitchmux-dev` (the source) read the live `~/.stitchmux-sessions` — this is not a mock.
`rcPrefix` defaults to `local` (a fresh machine without `machine.json` simply works; `install`
writes the real local|dev|prod). Isolating the dev registry when needed — `STITCHMUX_SESSIONS=…`.

## Edits → check
Hot reload:
- **TUI** — `bun tui:hot` = `bun --hot src/cli.ts` — Bun reloads modules on change (for the TUI it is
  experimental: raw mode may flicker; if it misbehaves — an ordinary restart).
- **The dev daemon** (an isolated dev instance, see DevPattern) — `bun daemon:watch` =
  `bun --watch src/cli.ts daemon`. **`--watch`, NOT `--hot`:** `--hot` re-executes the entry WITHOUT
  tearing down the old `Bun.sleep` loops (`ensure` + `chatDelivery`) → they multiply on every reload (the same
  class of leak as the `bun --hot` pitfall in `engineering-conventions`). `--watch` breaks the old event loop
  and starts the entry again with a fresh state (verified with a `Bun.sleep` probe: after an edit the old
  generation of the loop is silent, only the new one ticks) — the process lives under the same pid (an internal re-exec),
  but the timers are clean. The daemon is idempotent (all state from disk on every tick, ensure/mirror by cursor),
  so a restart on save is safe: sessions in tmux survive, the mirror/delivery continue from the cursor.
- **Boot-guard is skipped from the source** (`!IS_DEV` in `cmdDaemon`): it protects the PROD BUNDLE (a rollback to
  `.bak` on a crash loop), there is nothing to roll back from dev, and a series of `--watch` restarts would otherwise swell into false
  `boot-loop` errors in the log.
- A practical TUI cycle: edit → `q` → restart (instant). The alt-screen
  restores the terminal on exit.

## Headless e2e — testing interactivity through tmux
An interactive TUI cannot be tested without a terminal — but a tmux pane IS a real pty.
`scripts/tui-smoke.sh` (`bun smoke`) starts the real TUI in a throwaway tmux session,
sends keys (`send-keys`) and captures frames (`capture-pane`) after each press:

```
tmux new-session -d -s X -x 150 -y 34 'bun run src/cli.ts'
tmux send-keys -t X Down      # navigation
tmux send-keys -t X 2         # groups by profile
tmux capture-pane -t X -p     # read what was drawn
```
Only safe keys (movement, groups, search, `i`, `?`, `x`, `q`) — we do not send `s`/`r`/`R`/`z`/`D`, so as not to touch live sessions. This flow catches visual bugs (column widths, line wrapping, context mangling)
without a live terminal — what the user would otherwise catch.

### What the smoke does NOT catch — the user's eye is needed
`capture-pane -p` returns a **text grid of characters**, not a picture. The agent (Claude) sees
the STRUCTURE (what is in which cell, the wrapping, the alignment in an assumed monospace), but does **NOT**
judge the following — only the user judges these in their terminal:
- **Colour** — `-p` strips ANSI colours. cyan/grey, contrast, whether it blends in — not visible.
- **Font and glyph width** — box-drawing (`╭ │ ┃`), the braille spinner, the weight of `┃` vs `│`, emoji,
  wide characters line up by the USER's FONT; in the capture it may be even, on the user's side it may
  drift apart. *(It really bit: the `▐` scrollbar thumb looked "bitten" — only the user caught it.)*
- **Terminal size** — the agent takes its own (e.g. 150×30); the user has another → a different wrapping/columns.
- **Animation / flicker / smoothness** — the capture is static; jerking and blinking are not visible.
- **Mouse** — the feel of a drag and a hover. The events themselves are sent in the smoke: an SGR report is bytes in the
  pane's input, `tmux send-keys -t <pane> -l $'\e[<65;10;10M'` — wheel down over the list,
  `$'\e[<0;20;12M\e[<0;20;12m'` — a click on a row. There is one report parser (`src/tui/mouse.ts`),
  the gestures are in `useMouse` (`src/tui/hooks/useMouse.ts`).

Conclusion: the smoke is for structural bugs. The aesthetics (colour, font-dependent rendering, the feel of animation,
drag) the agent narrows BLIND by the grid + the code — the final "looks good/even" is confirmed by the user.
Do not claim "looks good" as a fact — write "structurally ok, the visual is up to you".

## Render performance and lifetime (hot loop / orphans)
> A real incident, 2026-06-11: `stitchmux-dev -f`, left open, burned **~84% of a core for 14 hours**.
> Two roots, both now closed — but it is easy to bring back with a regression, so we hold the invariants.

**Invariant 1 — the Ink tree is redrawn only when needed.** In Ink ANY `setState`
redraws the whole tree (Yoga layout + ANSI diff), and the conversation in the inspector is expensive (a markdown parse
for every visible line, a height calculation). Therefore:
- **The spinner ticks ONLY during active work.** `useSpinner(active)` starts an interval (200 ms)
  only when there is a working session, a load in progress, a scan of external sessions or an action of its own. Sessions
  that are idle or asleep are a static frame, **zero rerenders**. *(There was an unconditional
  `setInterval(…,120)` → 8.3 rerenders/sec forever, and that is what burned the core.)*
- **A table and details row is data, not markup.** `LineView` is memoized and compares
  segments by content: a poll that changed nothing redraws not a single row.
  A table row (`Row` in `SessionTable.tsx`) lays out its cells only if it itself changed;
  the spinner frame is received only by the rows where it spins. The time reaches the rows in minutes.
- **The released program renders with the production build of React** (`scripts/bundle.ts`). `NODE_ENV` is not
  substituted for it: stitchmux uses it to choose the session's env files.
- **Conversation rows are laid out once.** `entryRows` stores rows by the entry object; an entry does not
  change, a new one replaces it. A reply delta lays out only that reply anew, and a re-read
  message in which nothing changed remains the same object (`history.ts`, `keeping`).
- **History is re-read only by the file's fingerprint** (`useStoredConversation`): an idle
  session is one `stat` every 4 s and not a single parse.

**Opening a session.** A sleeping session is woken and opened by Enter without leaving the list (`useOpening`):
the wake goes in a separate process, and what is happening is written at the bottom. The terminal is handed to the session only if the reader
is still on that row; if they left or pressed Esc — they stay in the list with a message that the session
came up. The alt-screen is not closed between the screen and the session (`holdScreen` in `src/tui/run.tsx`),
so an empty console does not flash. `stitchmux attach <name>` wakes by itself, through `wakeBeforeAttach`
(`src/tmux/attach.ts`). On return the first frame is the list as it was left (`dashboard/memory.ts`).

**Invariant 2 — the TUI dies together with the terminal, it does not orphan.** Closing a VS Code/iTerm tab
re-adopts the process to PID 1; without an explicit exit the render loop (kept alive by intervals) renders into a
dead pty forever. The default signal handling CANNOT be relied on — Ink/Bun mute them (an orphan ignored even
`kill`/SIGTERM). `installExitOnTerminalDeath()` (`src/tui/lifecycle.ts`) forces `process.exit(0)` on
`SIGHUP`/`SIGTERM`, on the very first write error to stdout (EIO on a dead pty) and on stdin EOF.

**The exit cannot be stopped.** A tab being closed may return the foreground to the shell before
`SIGHUP` reaches the TUI. From a background group, any switch of the terminal mode (`tcsetattr`; it is
done both by our `setRawMode(false)` and by Ink's exit hook via `signal-exit` → unmount) is stopped by the kernel
with the signal `SIGTTOU`. The `dying` latch swallows the following signals, and the process stands forever in the state
`T` with no owner: it eats no CPU, so it is visible only by checking the owner. Therefore `die()` first
of all sets `SIGTTOU`/`SIGTTIN` to ignore through `signal(2)` from libc (`src/tui/terminalStops.ts`):
when ignored the call simply goes through. A JS handler will not do: Bun installs it with `SA_RESTART`, and
an interrupted `tcsetattr` is restarted in a loop. When the terminal dies (`SIGHUP`, errors and EOF of
stdin/stdout) we do not restore the terminal ourselves, we restore it only on `SIGTERM`. The load-bearing test is
`test/tui-terminal-death.test.ts`: a real pty, the TUI sent to the background, a signal, an exit within a second; the control
— a program without the protection must stop on `SIGTTOU`.

### How to debug "the computer is hot" / a suspected hot TUI
1. **Find the hog:** `ps aux | grep -E "src/cli.ts|stitchmux.js" | grep -v grep` — look at `%CPU` and the time
   column. `bun run src/cli.ts` on ~a whole core for hours = a hot render loop.
2. **An orphan?** `ps -o pid,ppid,tty,stat -p <PID>` — `PPID=1` + `STAT` with `+` on a dead tty = the process
   is orphaned (the terminal is closed, but it is alive). `STAT` `T` = stopped by a job-control signal on exit
   (on Linux `cat /proc/<PID>/syscall`: the first number `16` is `ioctl`, the third `0x5403` is `TCSETSW`).
   This is always a bug — the terminal should have killed it.
3. **Kill it:** an orphan may swallow a plain `kill` (the signals are intercepted) → `kill -9 <PID>`. This is
   safe: the sessions are run by the DAEMON (a separate process, not Ink) — the TUI is only an interactive menu.
4. **Measure the invariant:** start the TUI in a throwaway tmux pane (`tmux new-session -d -s t 'bun run
   src/cli.ts'`), sample `ps -o %cpu= -p <PID>` — on an idle fleet it should be ~0%. Not zero
   → check whether the spinner ticks without active sessions (Invariant 1).
5. **The exit-on-death check:** bring the TUI up in a tmux pane, `tmux kill-session -t t`, after a second
   `ps -p <PID>` — the process MUST disappear; `~/.stitchmux/stitchmux.log` will have `terminal died — exiting`.

**The daemon is NOT affected** by any of this — it does not run Ink. Only the interactive menu burns/orphans.

## List order and the cursor
**The order does not depend on time.** Within a group, sessions go by state (awake, asleep,
stopped) and then by name; groups — by name, harnesses and states — in a fixed order. An order by last
activity moved rows under the hand on every poll; when a session was active is told by the
LAST column.

**The cursor stands on a session or a heading, not on a row number** (`useSessionList`). Rows above may
appear, leave or collapse — the cursor stays on its own; if its row disappeared — at the same place
in the list. On the first frame it stands on the session of the current directory, in a search — on the first found one,
so that Enter opens it. Keys are handled one at a time, each — on the screen
the previous one left (`useKeys`): fast typing arrives before the redraw, and `↓ Enter`
would open a session the cursor has already left.

## No frame is larger than the terminal
**A frame taller than the terminal is SCROLLED by the terminal itself**, and every redraw slides to the end of the buffer.
So only a window is drawn: `dashboard/window.ts` computes it, `dashboard/screen.ts` divides the width.

- A table row is exactly one terminal line; the window height = the body height minus the frame and the table header.
- Columns are chosen by content and drop out whole by priority (`keep`) when narrow; a column
  that the group heading already names is not drawn. Width is measured in cells, not in characters.
- **The conversation scrolls by lines, not by messages.** A reply is often longer than the panel: when counting
  by messages its beginning is unreachable.

Sizes come from Ink 8's `useWindowSize()`. Regressions are caught by `test/dashboard-layout.test.ts`
(widths and heights at various sizes), `test/dashboard-tree.test.ts` (groups, search, order),
`test/dashboard-app.test.tsx` (keys on a live component) and `test/conversation.test.tsx`.

## The conversation: a shared module (`src/conversation/`) and its look in the terminal (`src/tui/conversation/`)
What a conversation is, is decided by `src/conversation/`: pure code without Node, which also ships in `@stitchmux/client`.
The inspector and the native-session client give it only a source: the history file on this machine
(`src/context/conversationSource.ts`) or the control API.

- **Entries** (`src/conversation/entries.ts`, `liveContent.ts`): a history message and a live reply
  are brought to one type. The harness's service entries take one quiet line. A new day is added by the
  terminal (`marks.ts`).
- **The look** (`rows.ts`) is decided in one place. `terminalClient.detail` and `showReasoning` act on
  both screens.
- **Reading** (`src/conversation/reader.ts`, `history.ts`): first the end, then pages upward until the beginning
  is visible. The recent part is always re-read from the same line, so nothing between it and the old pages is
  lost or doubled. Requests go one at a time. A tool result that landed on the next
  page returns to its call.
- **Scrolling** (`viewport.ts`): the place is held by the entry on the panel's bottom line, not by the distance from
  the end. Old messages arrive at the top, new ones at the bottom — the line being read stays put. At the end the view follows
  the new. At the top the next page is read by itself; `Home` goes all the way to the beginning.
- **"Beginning of the conversation"** is written only when the first line has been read. Before that there
  is the percentage read, and on an error — its reason; only the reader itself repeats the read.

## Harness and model vendor marks
The harness mark (`src/inventory/harness.ts`) stands before each session's name and in the group headings by profile
and harness. A vendor's program carries its mark (Claude Code, Codex), the others have their own: Antigravity
`Λ`, OpenCode `▣`, a custom recipe `▢`. For sleeping sessions the mark is dimmer.

The runtime column says which harness holds the session (`claude` / `codex` / `opencode`), and does NOT
say whose model answers: for OpenCode and Custom recipes these are different things. The vendor mark
(`src/inventory/vendor.ts`) is one cell in the brand colour before the model: Anthropic `✳` `#D97757`,
OpenAI `✻` white, DeepSeek `≋` `#4D6BFE`, Google `✦` `#4285F4`. It is visible everywhere a model
is shown: the table and inspector of the TUI, `stitchmux list`, `stitchmux fleet`, the minimal status line.

- **The determination is a transformation, not a catalogue**: an id of the form `vendor/model` is answered by its prefix,
  the rest — by family (`claude-*`, `opus`, `gpt-*`, `o3`, `deepseek*`, `gemini*`). A new
  vendor family resolves without a code change.
- **The row carries `modelId` next to `model`**: the display label has already lost the vendor prefix
  (`claude-mythos-6` → `Mythos 6`), and from it you cannot tell who the author is — from the raw id you can.
  A peer that does not send the field yet simply stays without a mark.
- **What we do not know we do not mark**, but the cell is still reserved: otherwise the model column
  drifts apart between rows with a mark and without. Emoji are no good: two cells.

## IO/polling model (mtime cache + visible capture)
If the render loop is cold (the section above), the second source of load is the **polling IO layer**: every
1.5s (`useFleet`) and 4s (external sessions) the transcripts were re-read and re-parsed, even if the
files did not change, plus a `tmux capture-pane` fork for EVERY running session. The invariants, so that an
idle fleet does almost nothing:

- **One cache source — `src/util/mtimeCache.ts` (`MtimeCache`).** It caches by `(path, mtime)` and
  returns **the same reference** while the file has not changed. This gives TWO effects at once: (1) no repeated
  read/parse; (2) the row is cheaply compared with the previous one, and an unchanged
  poll is not drawn. Consumers: `lastTranscriptMessage`,
  `sessionUsedTokens` (`agent/index.ts`), `discoverActive` (`tui/discover.ts`).
- **No full reads of a transcript.** Large jsonl files are read by the tail (`readTailLines`, chunks from
  the end) + when needed by the head (`readHead`, 64KB — only for cwd). `discover` NO longer does a
  whole `readFileSync` (it was the dominant IO cost on megabyte files).
- **Pane capture — only for the visible rows.** `collectRows(m, { liveNames })`: the TUI passes the names
  of the visible ones (the scroll window) + the selected session; their panes are forked (`capture-pane`), the other running ones
  reuse the last scan from `scanCache` (`inventory/rows.ts`). The off-screen state is invisible and
  is refreshed when the row scrolls into the window. **The CLI `list` calls `collectRows` WITHOUT `liveNames` → capture
  of all** (the table's correctness). The forks scale with the screen, not with the fleet size (important for 20+).
- **A poll after which the screen would read the same is not drawn** (`looksSame` in `useFleet.ts`): the rows
  on screen are compared in full, the rest — by what changes the counters and the order. Once every 10 s a
  frame is drawn anyway: the age of messages is computed at render time.
- **Codex rollout file names are remembered per directory** (`codexRolloutFiles`). The directory is asked
  only for a fingerprint; a new, split or compressed file moves its directory's fingerprint and is seen on the
  next poll.
- **An unchanged status is one frozen object** (`sharedPrivateJson`), the letter counter
  is recomputed when the journal grew (`recordedLetters`), and the answer "what a restart will pick up" lags on screen
  by no more than 15 s (`restartMaxAgeMs`; `list` measures it every time).
- **The scan of external sessions runs as a separate process** (`useDiscover` → `scanExternal` →
  `stitchmux external --json`), the next one 15 s after the end of the previous. It is synchronous and on a large
  machine takes seconds; in the screen's thread it stopped keys and frames for that time.

### Debugging IO load
- An idle fleet should give **zero** disk reads of transcripts between writes — if `discover`/`list`
  read megabytes, check that the path goes through `MtimeCache` (do not call `readFileSync` on a jsonl directly).
- Rows must not be redrawn on a poll if the content is the same: check `looksSame`.
- Extra `tmux` forks — check that `liveNames` reaches `collectRows` (through `liveNamesRef` in
  `App.tsx` → `useFleet`); empty/missing → capture of all.

## An interactive terminal client for headless native sessions (`src/tui/native/`)

Headless native sessions (`antigravity`, `claude --runtime native`, `opencode`, `custom`) have no
tmux pane with a composer (`hasNoComposer`), but work behind a single typed control plane. The command
`stitchmux attach <name|machine:name> [--no-wake] [--verbose|--compact]` and pressing `Enter` on such a
session in `stitchmux tui` open an interactive Ink 8 client (`src/tui/native/run.tsx`) that
connects as an ordinary control API client with no second writer:

- **One writer, many clients**: a local client goes over the Unix socket (`createControlClient` +
  `watchNative` + `watchChatLog`), a remote `<machine>:<name>` — over StitchWire
  (`createServiceFetch` + `wire.stream` of the `stitchmux-native` profile with an explicit `timeoutMs: 900_000` and
  a bounded 64 KiB UTF-8 NDJSON splitter). Any input from the terminal, from the web client or from
  `stitchmux msg` is visible to all connected clients at once; closing the terminal disconnects only the
  client and leaves the background session alive.
- **The same lifecycle and render invariants**: the shared `installCrashTrail`,
  `installExitOnTerminalDeath` and `restoreTerminalModes` are extracted to `src/tui/lifecycle.ts` (resetting
  bracketed paste `\x1b[?2004l`, SGR mouse `\x1b[?1003l\x1b[?1006l` and Kitty CSI-u `\x1b[<u`;
  `\x1b[?1049l` only with `clearAltScreen: true`). `NativeClientApp` is mounted with
  `exitOnCtrlC: false`, `kittyKeyboard: { mode: 'auto' }` and `alternateScreen: true`, batches incoming
  frames with a 60 ms window, and ticks `useSpinner` only during an active turn/wake/send/compaction
  (~0% CPU at idle). The conversation is drawn by the shared module: `PageUp`/`PageDown` page, and `Home`/`End` with empty
  input lead to the beginning and the end.
- **Sleep without a reconnect storm**: on `SESSION_SLEEPING` with auto-wake disabled (`--no-wake`
  or `terminalClient.autoWake: false`), or when the session goes to sleep in the middle of work, the client stops
  reconnecting and shows a `SleepBanner`; `/wake` or sending a message wakes the session and opens the
  stream again.
- **Composer, prompts and slash commands**: one top-level `usePaste` normalizes `\r\n` and
  a lone `\r` to `\n`, a line break works through `Shift+Enter`, `Alt+Enter` and both kinds of `Ctrl+J`.
  `PendingPrompt` supports `approval` (including `scope` and the allowed `decisions`) and `input`
  (`options: null`, `isOther`, `multiple`, masking `isSecret: true`). The built-in slash commands
  (`/model`, `/effort`, `/mode`, `/compact`, `/sleep`, `/wake`, `/chat on|off|default`,
  `/subagents [id]`, `/detail`, `/verbose`, `/reasoning`, `/plan`, `/help`, `/detach`, `/cmd <name>`)
  work on top of the control plane's CAS operations; the defaults are configured in `machine.json` in the
  `terminalClient` section (`autoWake`, `detail`, `showReasoning`, `remoteOrigin`).
