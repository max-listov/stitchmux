---
title: The macOS app
description: The optional native client — how it is built and installed, its sources, panes, Gecko Voice recordings, quitting, and the rules that keep it quiet
type: architecture
status: active
created: 2026-12-22 15:08 +04:00
updated: 2026-12-23 14:50 +04:00
---

# The macOS app

`StitchMux Desktop.app` is an optional native client: every session, conversation, letter, account and
machine in a window and in the menu bar. Nothing else knows about it. The daemon, the command line and
the terminal screen work the same with and without it, and it needs only the daemon on the same Mac.

```sh
stitchmux app install      # build it on this Mac, put it into ~/Applications and open it
stitchmux app status
stitchmux app uninstall
```

## How it gets onto a Mac

The release bundle carries the app's Swift sources, and `app install` compiles them there
(`src/boot/desktop/`). The app therefore always matches the installed StitchMux, needs no second
download and works offline and without anybody's certificate. It needs the Command Line Tools with
Swift 6.2, which Apple offers from macOS 15.6; without them the command says so and changes nothing. What came with
the SDK of macOS 27 stands behind `#if canImport(AppKit, _version:)`, because `#available` alone asks for
the newer SDK to compile; CI builds and checks the app on macOS 15 with the oldest Xcode 26 too.

The Command Line Tools have to be enough, because most Macs have no Xcode. In the SDK of macOS 27 `@State` is a macro
whose plug-in only Xcode brings, so a view says `@ViewState` instead (`Sources/Window/ViewState.swift`), which is
the same property wrapper in every SDK.

A Developer ID in the keychain signs the app, otherwise the signature is valid on that Mac only. When
StitchMux is newer than the running app, the app offers to rebuild itself. An app that is running is
replaced in the background: its window comes back where it was, and the program in front stays in front.

The name has "Desktop" in it because `StitchMux.app` is taken: the signed launcher of the daemon
([macos-signed-bundle.md](macos-signed-bundle.md)) has that name, and macOS file systems ignore case.

Both show one icon, `docs/assets/stitchmux-app-icon.png`. An installed launcher keeps the icon it was
built with until it is built again: replacing it under a running tmux server costs that server its
access to protected folders. The menu bar has `macos/StitchMuxDesktop/menu-bar.svg`, one colour at
18 points.

## Sources

`macos/StitchMuxDesktop/Sources`, AppKit with SwiftUI inside, compiled by `swiftc` without a project
file or packages:

| Folder | What it holds |
|---|---|
| `Wire` | The generated client under short names; the only place that knows the socket |
| `Fleet` | The state of all sessions, received as a stream |
| `Conversation` | Messages, history to the first one, the composer, questions of an agent |
| `Panes` | Sessions side by side |
| `Voice` | Gecko Voice recordings, when its command is installed |
| `MenuBar`, `Window`, `Pages`, `Session` | The surfaces, and the actions on a session |

The client itself is not checked in: StitchKit generates its files from the control contract while the
app is built (`scripts/desktop/client.ts`). The app names the fields it reads, so a change of the contract
that touches one of them fails the build. What the control API does not offer — renewing a sign-in,
rebuilding, environment files, logs — goes through the `stitchmux` command.

## Panes

A board is columns of stacked panes (`Board`, a value). Each pane is one session with its own header and
composer; the header appears with the second pane. A session opens beside another with ⌥-click or
⌥⌘O, from its context menu, or by dragging it onto an edge of a pane; the middle of a pane replaces its
session. ⌘W closes the pane, then the window. The board is restored at the next start, and a session
that no longer exists leaves it.

On **All Sessions** a click on a row opens the same pane at the right of the list (`Peek`), and a click on
another row replaces the conversation in it. Whose it is, the arrows that show the session whole and ✕ stand
in the title bar over it, so the pane begins where the list begins; ⌘W or an empty selection closes it too,
and a double click shows the session whole. A conversation is followed by one view at a time, so the
pane is emptied before the board shows. While it is open the list drops memory, uptime, letters and the
machine. A sleeping session is only read, never woken.

What can be done to the chosen sessions stands in the title bar over the list (`ListToolbar`): only the actions
that apply to at least one of them, and for a single session the menu of all the others. A tracking separator divides
them from the name of the conversation open beside the list.

**Letters** is a list of correspondences and, at its right, the letters of the chosen one. `LetterLog` holds the
letters of the fleet from the newest down to the oldest one read: the list asks for the page before when its end is
seen. This machine's letters arrive by `watchChatLog`; the ones between two other machines are asked for every 15 seconds.
`Correspondence` starts from what the log holds and reads further back with `between`, so a history opens at once and
goes up to its first letter. It is drawn by the table of a conversation: `ConversationTable` shows any `Feed`, and
in this one the two sessions write from two sides.

A hold on delivery is shown only while letters wait for it (`WaitingMessages`): their number, senders and what they
wait for, and their words at a click.

From macOS 27 a menu hides the icons of its items unless told otherwise: `SessionMenu` and `OpenItems` set
`labelStyle`, the AppKit menus `showSymbol`. Everything one types in has the surface `field(radius:)`.

## The conversation

`Conversation` holds what was read, one `Entry` for each message, tool call or thought. The recent end and
every later change come from `watchTranscript`, on this Mac and from other machines; earlier pages are
read with `transcript.read`. Who wrote a message, what of it a harness wrote, what a step does, which
files it changed and which letters it sent come with it from the daemon: the app has no list of tags or
tool names ([transcript-adapters.md](transcript-adapters.md)).

`Arrangement` (`StepGroup.swift`) turns those entries into the rows of the table, in one of three details
the View menu and the toolbar offer:

- **Steps in Groups**, the default. Consecutive steps are one line that says what they did ("Created
  2 files, ran 3 commands"), with the lines added and removed and the pictures they looked at. A click opens
  the steps under it. While the turn runs, the last line says what runs now and for how long.
- **Every Step**: each step in a line of its own.
- **Only Messages**: no steps.

A message to the agent is a card at the right, seven lines tall until it is opened. A turn that changed
two files or more ends with their list. The files and counts are `changes` of a tool call in
`transcript.read`, which the runtime recorded itself, so a shell command that edited files counts too
([transcript-adapters.md](transcript-adapters.md)). A runtime without such records is counted by the
file its edit tool names.

A letter is headed by who wrote it as sessions look everywhere: the face of the project, the mark of the
agent and the name, with the machine when it is another one. The words "Letter from" with the address are
in the tooltip.

The messages go on to the lower edge of the pane, under the composer and all that stands over it. Those
are glass (`floating`, the system's from macOS 26, a material before), and the words dissolve under them
(`ConversationTable.covered`). The last message rests above them.

Over the composer stands what runs outside the turn (`OngoingStrip`): named runs with a bar, the step, the
percent and the time left, then what the agent left in the background and for how long. A run and the
command it runs in are one line. A press on a line opens it: the whole title, every step of the plan with
how long it took, and the command. In a narrow pane the name stays whole, and the bar and then the
estimate give way. A run in the machine's line says its place there, and one that failed
stays in red for a while. In every list such a session says what it waits for in place of its state:
`Release 1.2.0 · 3/10`, `gate · 78%`, `gate · waits, no. 2` or the name of the command, and `+2` for
what else goes on (`OngoingBrief`). It has the moving mark of one that works and is among the working ones in the panel:
`ongoing` of its row ([session-events.md](session-events.md)).

`/` lists the commands of the session. A native runtime publishes its own. A terminal session of Claude
Code is answered by another process of the same program, started in the same folder and on the same
profile without its hooks and servers; it names its commands before any model is called
(`src/agent/claude/terminalCommands.ts`), and the chosen one is typed.

The model under the composer opens the list of models and efforts. A native session is set with
`selection.update`, a terminal session of Claude with `terminal.model`, for itself alone
([control-plane.md](control-plane.md)); while its turn runs the list says so and takes no choice.

The stop button ends a turn with `turn.interrupt`, in a terminal session of Claude with
`terminal.interrupt`. A picture goes to a native runtime as an attachment. A terminal takes keys alone, so
there the app writes the picture to its folder in `~/Library/Caches` and the message names the file, which
an agent on the same Mac can read; for a terminal on another machine pictures are not offered.

`@stitchmux/client` arranges a conversation by the same rules (`src/conversation/steps.ts`).
`test/fixtures/conversation/steps.json` holds conversations with the rows they are shown as, and both the
client's test and the app's checks read it.

A group keeps its name while it grows at either end, so what the reader opened stays open. Search looks
through hidden steps as well and opens the group or the message its words are in.

After rows are inserted and scrolled to in one step AppKit may leave a row view where the insertion
began. `ConversationTable.settle()` puts it where the table says it belongs.

Every day of a conversation begins with its date in a pill. While a person scrolls, the day of the topmost
message floats under the header on glass, the next one pushes it out, and it leaves 0.8 seconds after the
last movement (`Days.swift`). Only `didLiveScroll` shows it: the conversation also moves by itself as it is
written. The pill it stands for is not drawn meanwhile, so a date is never there twice.

Code inside a sentence is drawn by `CodeLayout`, which puts a surface under its letters line by line. The
`backgroundColor` of the text system fills a broken line to the edge of the text and the indent of the next
one, and looks like a selection.

What is still being read holds its place with a field a light passes over (`Shimmer`): the conversation, a
picture, a tile of a recording. The dots of a working agent fade into each other. Both are drawn by the window
server, in step with every other one so that a row drawn again does not jump, and stand still when macOS is
asked to reduce motion (`Motion.swift`).

## The menu bar panel

Who waits for a person comes first, then who works and who is idle, each session on one line under the
name of its project. Everyone who waits or works is listed; of the idle, the four that spoke last. Each line
has the tokens in the context out of how many fit, and how long the turn runs or how long ago something
was said. The clocks tick only while the panel is open. The menu over the lists groups them by profile,
agent or machine instead, or not at all, and is remembered.

A context without a number is said in a word: `Empty` before the first answer of a conversation, `Compacted`
until the first one after a compaction. What nobody knows is left out.

The plan limits are at the top, a ring for each account in use (`PanelLimits`): the window that ends
first, or when an account that has run out comes back. A dashed ring was not read, which is not the same
as free. Accounts stand by provider, the busiest of each first. A click shows all windows of one.

## A new session

`Launcher` starts sessions for the panel, the menus and the sheet; the sheet is the only place that asks
for everything.

- **New Session Like This** (the menu of a session, ⌥⌘N) asks nothing: the same folder, agent and
  account. `+` on the name of a project, in the panel and in the sidebar, does it after the session that
  works there, or the one that spoke last.
- **New Session** in the panel has the profiles with the share of their plan that is used, and the folders
  sessions already work in, the busy ones first. A click on a folder, or Return, starts the session.
- The sheet (`NewSessionSheet`) shows every agent with its icon, those that cannot run here with the
  reason, and each profile with its account and the fullest three windows of its plan. The panel and the
  sheet remember one choice. The account of a profile is named by this Mac, and on another machine by the
  accounts of the fleet; without one the limits are said to be unknown.
- A profile is shown by its label, which is its account unless a person gave it another; the name stands
  beside it where profiles are managed. **Rename…** in Accounts changes both, and no session moves.
  Accounts also says since when a subscription runs and, while the date is ahead, until when it is paid.
  Both are read from the vendors' own files, and neither is worked out when a file does not say it.
- `SessionName` continues the names that are there: after `api-3-p2` comes `api-4-p2`. The mark of a
  profile at the end is repeated only when most sessions of that profile carry one.

The session opens when it is ready, if the panel is still open. A refusal stays in the panel until it is
dismissed.

## Usage

The page adds up what the daemons answer (`Sources/Usage/UsageLedger.swift`) and prices nothing itself.
Every machine of the fleet is asked on its own, so this Mac shows at once and the others join as they
answer; one that does not is named under the page, never counted as zero.

A period is read whole every ten minutes. In between only its last day or hour is, every five seconds here
and every thirty from another machine, and takes the place of what it was (`UsageAnswer.recent`), so the
sum moves while somebody looks. The digits stand on drums (`Odometer`): they are turned up to the
new sum until the next answer is due, by the window server, and rest when nothing is spent. Nothing is asked
while the page is left or its window is covered.

A page stays as it was left while the window is open (`MainWindow.page`), and `UsageStore` outlives the
window: going back shows what was known and reads on from there.

- The large number is the cost at API prices. Beside it each agent has its line and its colour, which
  belong to the agent whatever its place in the list. The pointer on an agent dims the others, a click
  keeps only that one in every sum below.
- A subscription is compared with the work done under its logins since it began: API prices of that
  work against its monthly price, a month as thirty days. Work paid by the token is left out. The
  price stands with the account, on Accounts and on the card, and a pencil changes it in both; an
  account whose price nobody knows says so on Accounts.
- The last hour is a dial and a list (`usage.pace`). The needle shows what an hour like the last five
  minutes would cost, the dial ends at a round number above the fastest five minutes of the hour. The
  list names who spent it; a press opens the session.
- A model is one row however agents write it, and one without a known price says so.

## Gecko Voice

A dictated message ends with a line `gv <id>` and has marks such as `⟦1⟧` where a picture was taken.
With the `gv` command on the Mac, the app shows the recording under the icon of Gecko Voice, its pictures, and
the marks as numbered badges. Without it, or with "Show Gecko Voice recordings" off, the message stays
the text it is. One recording is read at a time and only when its message is on screen.

## Opening at login

An installed app turns "Open at login" on once, at its first launch; turned off on the Machines page, it
stays off. The app then stands in the menu bar, without a window and without a Dock icon. It also asks
macOS not to open it again by itself after a restart (`disableRelaunchOnLogin`): an app that had a window
at the restart is opened as if a person did it, window and Dock icon included.

## Quitting

Quit (Dock, app menu, ⌘Q) closes the window and leaves the menu bar item. Quit Completely (⌥⌘Q, in
the app menu, the Dock menu and the right-click menu of the menu bar item) ends the process. Quit in
the panel is the plain one, and is off while there is no window to close. A
logout, an update and a script always end it: `Quitting.Request` tells who asks by the sender of the
Apple event.

## Rules that keep it quiet

- State arrives as a stream. A closed conversation has no subscription.
- `layout()` never measures or resizes a label. AppKit marks the parent for one more layout, and
  after a few of those it ends the app with an exception. Widths are measured when the text is set.
- A SwiftUI value that depends on the size of its AppKit parent changes on the next turn of the run loop.

## Checking it

`bun run app:check` compiles the app with `Checks/` and runs it beside an invented daemon that answers the
real contract (`scripts/desktop/fixture.ts`). `bun run app:snapshot <folder>` photographs every screen in
both appearances; with `--story` only the pictures of the README, `docs/assets/app-*.webp`.
`bun run app:dev` opens a separate copy with invented sessions. All three compile with the Command Line
Tools where they are installed, whatever `xcode-select` names; `DEVELOPER_DIR` chooses other tools. The gate runs the check on a Mac with
Swift 6.2 and an awake screen, and says why it is skipped elsewhere. The checks run in parts; one that has not
ended in three minutes names itself and what the main thread stands at.

Both open real windows, on [a screen that nobody sees](hidden-screen.md).

`bun run app:snapshot <folder> --live` photographs the sessions this Mac really has: the panel, every page
and every conversation, at its end and further up. Invented data has only what somebody thought of, and
these pictures find the rest. The app gets a socket of `scripts/desktop/reading.ts` in place of the
daemon's. It passes the calls that their own contract calls readings, answers 403 to every other one before
the daemon hears of it, and fails the run when there was any. The pictures carry the names, letters and accounts
of a person, so the folder must be outside the repository.
