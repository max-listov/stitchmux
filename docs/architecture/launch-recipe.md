---
title: What shapes a session, and how stitchmux knows it changed
description: The launch recipe — argv plus the external inputs an agent reads at startup — and why the RESTART column can be trusted
type: architecture
status: active
created: 2026-08-25
updated: 2026-11-29 02:30 +08:00
---

# What shapes a session

A running agent never re-reads what it was configured with. Everything below is read once, at
startup, and lands only on the next restart. So "would relaunching this session give it something
different?" is the question `stitchmux list` answers in its `RESTART` column, and the launch stamp is
what makes it answerable an hour later rather than something the operator has to remember.

## Interactive TUI supervisor wrapper

Interactive `claude` and `codex` tmux panes are supervised by a minimal POSIX `/bin/sh` wrapper
(`<stateDir>/tui-supervisor.sh`, mode `0700`) rather than a resident Bun process. Keeping the pane
root as `/bin/sh` cuts resident supervisor memory from ~38–45 MiB per session to ~0.15–1.5 MiB
while preserving autonomous restarts even when the daemon is stopped, foreground PTY ownership,
sibling tmux windows, and Linux OOM spine lowering (`isRunner` and `oomPlan` recognise both
`tui-supervisor.sh` and legacy `_run`).

Each launch iteration runs short-lived one-shot StitchMux subcommands only around launch and exit:

1. `_tui-prepare` runs every preflight guard (`supervisorIsStale`, `delegationStopped`,
   `sleepBlocksStart`, `workingDirectoryIssue`, `missingConversation`, dead SSH-agent filtering,
   identity grant, `writeLaunchStamp`) and atomically writes a `0600` shell plan under
   `<stateDir>/tui-plans/` (mode `0700`).
2. The wrapper sources the plan and deletes it immediately before starting the provider. Provider
   environment variables flow through a POSIX assignment prefix (`K='V' /usr/bin/env -u ...`) so
   values stay in `envp` rather than `argv`, and no subshell wraps the provider (`ppid(agent) ===
   panePid`).
3. When the provider declares startup menu settlement (`settleMenu`), the wrapper spawns a bounded
   one-shot `_tui-settle` helper (`<= 45 s`) that checks pane generation (`TMUX_PANE` vs
   `agentPaneTarget`) before every key press and exits as soon as the agent or supervisor exits.
4. On provider exit, `_tui-after-exit` checks `sleepBlocksStart`, `delegationStopped`,
   `supervisorIsStale`, exponential fast-fail backoff, Claude `--fork-session` recovery, and Codex
   writer-conflict lifecycle blocks, printing the next `exit` or `retry` action.
5. Fresh interactive Codex launches (`--bootstrap <generation>`) use `_tui-bootstrap-prepare` and a
   one-shot `_tui-bootstrap-correlate` helper that completes CAS promotion to the minted rollout
   UUID (or blocks and rolls back on failure) and exits immediately, leaving only `/bin/sh` and
   `codex` resident in the pane. Native runtime drivers and `DirectSessionHost` continue using `_run`
   and `_bootstrap` directly.

## Four layers, one recipe

| Layer | Where it lives | How the stamp sees it |
|---|---|---|
| stitchmux's own prompt, `--settings` hooks, statusline, mode, flags | argv | hashed argv |
| capabilities handed through the environment (identity pin, chat credential) | process env | variable **names** |
| the agent's global rule set, its MCP configuration | the user's files | digest per input |
| the env files in the session's own directory | the session directory | digest + variable names |

The first two were there from the start. The last two were not, and their absence had a measured
cost: a global rule set changed, every session on the fleet was running yesterday's rules, and the
column was blank for all of them. The only remedy left was bouncing two dozen sessions on three
machines without knowing which had actually fallen behind.

## Server-owned recipes selected through control

The public control API can select a named execution-host recipe for a newly managed Codex App
Server session. The reference contains only id and revision. The host definition resolves to the
same `Session.flags`, `Session.envFile`, environment builder and launch stamp described above; it is
not another launch path. Its canonical digest and safe capability labels are stored with the
session so create retry and restart can prove they are applying the same recipe.

The definition can require environment variable names and configure a native model provider through
the existing allowed `-c key=value` argv. A provider config names an environment key; the secret
value remains in the declared env file or host environment and never becomes argv. Missing inputs,
reserved StitchMux names, refused native flags and revision/digest drift fail before provider spawn.

A Custom recipe additionally names which adapter answers for its model registry. `openrouter`
requires a credential environment name; `local` carries an OpenAI-compatible endpoint and an
optional one, because the common local model servers accept requests without authentication. The
endpoint is a recipe value and never a caller input, and it is accepted only as an http or https URL
whose host is `localhost` or a loopback, private or link-local address literal, with no embedded
credential, query or fragment. A public address cannot be configured as `local`, so the provenance
the catalog publishes for an answer is a property of the configuration rather than a label attached
to it. Every model in the registry declares the kind that serves it; a mismatch is refused when the
recipe is defined, not when a turn reaches the provider.

The local kind may also name its server with an optional `label`, reported beside the locality fact
and never used to select anything.

A recipe may additionally pin `collaborationMode: "plan"` (or the explicit provider default). This
is turn policy, not caller-authored prompt text: before every managed turn it starts, StitchMux asks the installed
App Server for its collaboration-mode catalog, selects the named preset and uses the provider's
effort and built-in instructions while preserving the loaded thread's model, even if the preset
names another model. The check happens before a delivery pickup is persisted.
An absent method/preset or missing loaded-thread model fails closed; recipe-less sessions send no
mode override and retain the provider default. A human turn submitted directly by an attached TUI
uses that TUI's explicit interactive selector; it does not pass through the control turn boundary.

The control projections show only `{ id, revision, digest, capabilities, collaborationMode? }`. They do not show recipe
flags, paths, required environment names, file contents or values. See the
[control launch recipe decision](../decisions/2026-08-29-server-owned-control-launch-recipes.md).

## Process sandbox and resource limits

A server-owned launch recipe or an App Grant can bind an OS process sandbox policy
(`sandbox: 'workspace-strict' | 'workspace-readonly'`), an optional list of allowlisted host Unix
sockets (`sandboxUnixSockets`) and optional outer cgroup resource limits
(`resourceLimits: { memoryMaxMb?, memorySwapMaxMb?, cpuQuotaPercent?, cpuWeight?, runtimeMaxSeconds? }`).
Callers cannot specify or widen these fields on `session.create`. When multiple host policies apply
(launch recipe, App Grant, or a sandboxed managed parent delegating a child), StitchMux intersects
them toward the stricter boundary (`workspace-readonly` > `workspace-strict`; smallest numeric
resource cap wins) and persists the effective policy in the session registration and create receipt.
Forks inherit the source session's sandbox, Unix socket allowlist and resource limits without
widening them. OS process sandboxing requires a supported native runtime (`antigravity`, `codex`,
`opencode`, or `claude`); `custom` and interactive terminal modes fail closed if a sandbox policy
applies.

Enforcement splits across two boundaries so every native provider child is confined without
trapping the StitchMux supervisor itself:

1. **Outer cgroup scope (outside `_run`).** On Linux hosts with systemd user scopes,
   `prepareSessionWorkCommand` and `TmuxSessionHost` attach `WorkScopeLimits` (`MemoryMax`,
   `MemorySwapMax`, `CPUQuota`, `CPUWeight`, `RuntimeMaxSec`) to the session's
   `systemd-run --user --scope` unit.
2. **Inner OS process sandbox (inside `_run`).** Each supported native runtime owner (`antigravity`,
   `codex`, `opencode`, `claude`) wraps its spawned provider child through
   `stitchkit/agent-runtime/sandbox` (`bwrap` on Linux, `sandbox-exec` Seatbelt on macOS).
   `workspace-strict` mounts only the session's canonical workspace writable (plus provider home
   directories, system toolchains and a private per-session `/tmp`); `workspace-readonly` mounts
   the workspace read-only so workspace writes are blocked at the kernel boundary. Both profiles
   keep outbound network access enabled for provider APIs while denying sibling workspaces and
   StitchMux's entire `stateDir` (including outbound Unix-socket connects to StitchMux control
   sockets). Only explicitly declared session env keys and allowlisted runtime env keys pass
   through; explicit `sandboxUnixSockets` entries outside `stateDir` are bound individually.
   Codex keeps its listener lock and socket in `/tmp/codex-daemon-<uid>` whatever `TMPDIR` says:
   under Bubblewrap that is the sandbox's own `/tmp`, while on macOS the directory is made writable
   for it, or `codex app-server` exits with `Operation not permitted` before it listens
   (`ownedCodexSandboxOptions` in `src/agent/codex/owned/process.ts`).

Admission probes host sandbox availability before reserving a registration. If an effective policy
requires `workspace-strict` or `workspace-readonly` and the host cannot create an OS sandbox,
`session.create` fails closed with HTTP 409 `SANDBOX_UNAVAILABLE` rather than falling back to an
unsandboxed process.

An optional typed `modelSelection: { provider, model }` is independently fingerprinted and persisted
with the session. It composes with the resolved flags using the existing native configuration path,
is included in the launch stamp, and is checked against native start/resume responses. One profile
therefore serves multiple native catalog models. Safe selection metadata accompanies the recipe in
control receipts and projections; authentication, endpoints and permissions remain host-owned.

## Why the digests are narrow

An input is hashed **narrowly and by name**, never by the file it happens to sit in:

- The MCP table, not the configuration file around it. Agents rewrite those files constantly — start
  counters, per-project state, cached flags — and hashing the file would light the column for the
  whole fleet several times an hour. A column that cries wolf is worse than no column: it is the same
  failure that got `version` removed from the comparison, and it drowns the real `chat`/`mode`.
- Global rules, not project rules. A person edits project rules several times an hour while working
  in them; including those would flag whichever session is being worked in, permanently.
- A rule set is the entry file **plus what it imports**, resolved for this machine. Hashing only the
  entry would call two machines identical while they ran different rules — the same false "nothing
  changed", one level down.
- Not the agent's settings file. Its permissions block is written from inside a running session, so
  a session would mark *itself* stale mid-turn for a change already in effect.

Digests are fingerprints: a rule set is somebody's private text and an MCP table holds credentials,
so nothing is stored that could be read back out. Reads are cached by mtime, because stamps are
recomputed on every `list` and `fleet` — measured at ~1 ms cold and ~0.07 ms warm per session.

## Who owns what

The **provider** owns which external files its agent reads, because the locations are agent-specific
and the core must not learn them (`launchInputs` in the provider contract). The **core** owns the env
layer, because that one comes from the supervisor's own runtime rather than from any agent.

Unknown is never stale. A stamp written before an input existed carries `null` for it and is never
reported — the same doctrine as a missing stamp, and the reason the first upgrade to a build that
knows about a new input does not paint the whole fleet red. A recipe the reader cannot build at all —
its runtime's executable does not resolve for this reader — is a third answer, unmeasured: the
column shows `?`, `fleet` shows `⟳ ?`, and `list --json` carries the cause in `staleUnknown`. It
stays on its own row: `list` and `fleet` still answer for every other session.

## The env layer: from an accident to a declaration

`_run` is a Bun process started with the session's directory as its cwd. Bun loads that directory's
`.env` into its own environment, and the launcher copied its environment into the agent. So a
project's `.env` reached the agent **and every process the agent spawns** — MCP servers, shell tools,
subagents — with nobody having declared it.

Nobody designed this; it followed from the supervisor being written in Bun, which is the sharpest
form of the problem: an implementation detail had become product behaviour, and changing runtime
would have silently changed the product. Measured on a live fleet: 5 of 14 sessions were carrying
project variables this way, API keys among them.

The environment is now a **recipe**: inherited environment, minus whatever the working directory's
env files declare, plus the file the session declares (`envFile`), which wins. Two mechanisms hold
it, and they fail in different places — which is why there are two:

1. **The pane command carries `--no-env-file`**, so the runtime never loads those files into the
   supervisor at all. Verified against Bun 1.3.14.
2. **The recipe subtracts those names anyway** when building the agent's environment. Verified
   necessary: a `bun build --compile` binary never sees the flag (it lands in the app's argv, not the
   runtime's), and neither an environment variable nor `bunfig.toml` substitutes for it there — all
   four candidates probed. Without this, a compiled build would go back to leaking while every test
   still passed.

The subtraction is by name and therefore approximate in one case: a variable that is both in the
directory's env file and genuinely in the supervisor's environment is dropped too. That is the safe
direction — a missing variable is visible and fixable by declaring it, a leaked secret is neither —
and mechanism 1 makes the case unreachable in production.

### Why stitchmux parses the declared file itself

Handing the path to the runtime's own `--env-file` would put the file's variables into the
**supervisor**, where a project file could then set `STITCHMUX_STATE_DIR` and repoint the whole instance.
Parsing here keeps the file's reach where it was declared to reach — the agent — and keeps the recipe
a property of stitchmux rather than of its host runtime. `STITCHMUX_*` names are refused outright and
reported: a session grants a project variables, it does not let a project reconfigure its supervisor.

A declared file that is missing costs a variable, never the session. A supervisor whose sessions
refuse to boot is worse than one variable short — self-heal would beat itself against a vanished file
forever — so `list` prints the missing path and `doctor` repeats it.

### Migration is a state you can read

Sessions started before the recipe keep the environment they were launched with until they restart.
`doctor` lists exactly those, `stitchmux env-file --adopt` turns what they are inheriting into
declarations, and when the list is empty the migration is provably over. The distinction is drawn
from the stamp: a stamp with no `inputs` map was written by a build that inherited, so its session is
still carrying those variables; a stamp whose `inputs.env` is null was written under the recipe, so a
file beside it is inert and reporting it would be crying wolf.

## The profile layer: where a Claude session keeps its state

A Claude **profile** is a `CLAUDE_CONFIG_DIR`. The agent writes a session's conversation to
`<profile>/projects/…` and its sign-in and per-folder trust flags to `<profile>/.claude.json`; with
no profile the same files are `~/.claude/projects` and `~/.claude.json` — which is a different file
from `~/.claude/.claude.json`, so "not set" and "set to the default directory" are different
answers. `claudeProfile(session, machine)` (`src/agent/claude/profileRoot.ts`) is the one place that
answers, and everything that looks for a session's conversation, its sign-in or its user settings
asks it: the history file and resume branch, follow-the-fork, the native transcript, the `rules` and
`mcp` digests of the RESTART column, the `ANTHROPIC_API_KEY` decision at launch, the account shown
in `list`. (The status-line process runs inside the agent and reads the profile from its own
`CLAUDE_CONFIG_DIR`, which the launch sets from this same answer.)

A machine has one list of Claude profiles, `claudeProfiles` in `machine.json`
(`src/config/claudeProfileSchema.ts`): a name, a directory and an optional label. `directory: null` is
the login Claude uses by itself; it is always there, under the name `default` until it is given another,
and `default` in a request always means it. A profile is chosen by `stitchmux new --profile NAME` or the
`profile` field of `session.create`.

The registration stores the physical directory and, when the provider publishes its account UUID, a
digest of that identity. The directory is what a session belongs to: what the profile is called is asked
by the directory each time (`profileNames`, `src/session/profileName.ts`), so a rename is a change of the
list alone. An App Grant is compared by the kept name, so a permission for `default` holds after that
login was given a name. A restart or wake checks that the directory is still on the list and the account
is the same; otherwise the launch is blocked with the reason. Host catalog reads accept the same profile
name and reuse observations for its context.

A machine from before the list is brought to it as its daemon starts
(`src/control/host/profileMigration.ts`): profiles of the `claude-multiprofile` registry and directories
that sessions named in their env files are listed, and those sessions are registered with them. No
directory changes, so no conversation moves. An env file that said nothing else is no longer declared.

At the stock root the SDK receives `claudeConfigDir: 'default'` and the transcript home
`~/.claude`. An explicitly selected directory is passed as `CLAUDE_CONFIG_DIR`, including when
it points to that same location. Native forks set the profile on the bootstrap process because the
vendor's standalone transcript-copy operation reads its own environment before a query exists.

The profile is never read from the environment of the process that asks. The daemon, a
`stitchmux list` typed inside another profile's session and the supervisor loop have different
environments; a session whose profile depended on who looked would be a different session to each.
A `CLAUDE_CONFIG_DIR` the launching environment carries is removed. One that a declared env file sets
must agree with the profile of the session, and without a profile the launch is refused.

A session may still bring credentials of its own in its env file, such as the token of a gateway. It is
then registered with the directory and without the account, which is not who it signs in as. A new
session can do so only in a profile nobody is signed in to: beside a login the credentials are refused.

The declared file is read through a cache keyed by its modification time and size, because history
lookups run in the daemon's hot loops. Its other values are reduced to one yes/no — whether the
session brings its own credentials (an API key, an auth or OAuth token, a cloud provider or a
gateway) — and are never kept.

### A conversation that was seen

The supervisor refuses to start a NEW conversation over one whose file has gone missing. Evidence
that a conversation existed is `seen/<name>` in the state root, holding the uuid whose file was
observed: `_run` writes it when it finds the history file at a launch, and `hook-status` writes it
when a turn ends (`Stop` names the conversation). It is keyed by uuid, so a renewed session inherits
nothing, and it is not part of `clearStatus`, so a restart does not erase it. A conversation found
under another known root (the machine's, or any registered session's profile) is evidence by itself.
Having launched is not evidence: the launch stamp is written before the agent starts and the agent
creates the file with the first message, so a session closed on its folder-trust question never had
a conversation and starts fresh. Claude removes old transcripts on its own schedule; a long-quiet
session whose file was removed that way is blocked at restart and says where it looked.

The search returns the located history alongside every project root that was inspected and any
unavailability reasons. The session's current profile is included in the search scope even before a
registry write. A supervisor refusal lists those roots and the located path; a read failure is
reported as `Search incomplete` rather than as missing history. Under an incomplete search no new
conversation is created even without a `seen` marker. A missing root (`ENOENT`) allows a first
launch; an unreadable or invalid root requires restoring access before running `stitchmux start`.

