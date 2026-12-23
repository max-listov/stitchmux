---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

# stitchmux — project conventions

## 🔒 This is a PUBLIC repo — never leak the maintainer's private identifiers
Everything committed here (code, docs, backlog, tests, comments) is published. NEVER write into
this repo the maintainer's private fleet/machine names, hostnames, machine `rcPrefix` values,
concrete session names, project names, usernames, email, or absolute home paths. This holds even
in examples, motivation text, and backlog notes.
- Use generic placeholders instead: `agent-A`/`agent-B` for sessions, `host-A`/`host-B` for
  machines, `<target>`/`<name>` for arguments, `/Users/user/...` or `~/...` for paths, `<prefix>` for
  an rcPrefix.
- Before finishing any edit that touches `.md`/comments, sweep the changed lines for private tokens.
- If unsure whether a term is private, treat it as private and use a placeholder.

`bun scripts/check-publication.ts` is the gate's `publication` step and the pre-commit hook. It runs
DevKit's `owner-leaks` over every text file (home paths of any system; `user` in `/Users/user/` is
one of its placeholders), refuses Cyrillic in any of them (the repository is English throughout; a test
that has to recognise it writes `\u` escapes) and adds this project's own rules from `scripts/publication-privacy.ts`:
deployment-machine label shapes, fleet addresses, operational frontmatter, UUID-addressed return
routes and `~/home/<name>/` layouts, over Markdown in the gate and over staged additions of every
file type in the hook. A checkout may set Git's `stitchmux.privateNames` to a dictionary of private
words kept outside this repository; both then refuse those words too. Diagnostics show only file,
line and rule. Without the dictionary this is not an exhaustive private-name detector, and it never
scans history or assets:
review arbitrary prose manually, and never embed private identifiers in the checker itself.

### Commit messages carry the same rule — and one leak the list above missed
Claude Code appends `Co-Authored-By: Claude …` and `Claude-Session: https://claude.ai/code/session_…`
to commit messages **by default**. That default lives in the agent's environment, not in this repo,
so it is not something a session decides to do — it is something a session must be stopped from
doing. `Claude-Session` is a live link to the maintainer's private working session, published in a
public repository: more sensitive than any name in the list above, and absent from it. Two commits
reached `main` carrying both before this was written down.

NEVER let either line into a commit message here. Compose the message yourself rather than accepting
the default footer. `.githooks/commit-msg` refuses them, and `.githooks/pre-commit` refuses staged
content containing the maintainer's paths — a rule alone cannot hold against a default set outside
this repository, so the check is the mechanism and the rule is only its explanation.

## The backlog is not in this repository
This is the deliverable source. The project's task queue — every state, including `done/` — lives
in the project's private working repository, and there is exactly one of it. That repository is
not named here, and nothing in this tree may reference it: `install`, `build`, `test` and runtime
must all succeed on a machine where it does not exist.

**Never create `docs/backlog/`, `backlog/` or any `inbox`-beside-`done` directory here**, however
convenient it is to have the task next to the code. A second queue does not announce itself — it
looks like ordinary tasks — and from the day it exists "where is this task" stops having one
answer. A gate in the companion fails on it.

The publication guard forbids the companion's repository ADDRESS (`<owner>/<name>`), not a bare
name: the name that identifies it also names something public in this project, so a rule against
the bare word would fail on documentation that is correct.

To find the queue, resolve the project's canonical task root from the agent system's project
registry. Standing in this checkout that lookup is mandatory: guessing, or falling back to a
local directory, is how the second queue gets created.

Two consequences for what lives here. This tree cannot answer "why" from a task any more, so
anything whose reasoning deserves to be public must become an ADR in `docs/decisions/` or a
comment at the mechanism — the bar on both goes up. And a `.passport.json` at the root
declares this repository's identity, role and content classification in typed form; the companion
reads it to check that the boundary still holds.

## Release authority and completion
Follow the current maintainer mandate and global Git/index rules. An authorized owned-project
release includes gates, publication, rollout to owned runtimes and post-rollout verification;
do not ask for the same approval again. It does not authorize another project's deployment.
Local implementation, tests and release readiness do not themselves authorize publication or
rollout. Do not carry an earlier release mandate into a new local-only request: stop at the
verified working-tree result when the current instruction excludes release or production updates.
Close task checkboxes only against actual evidence. Implementation documentation travels with its
meaningful code commit, not an unsolicited separate bookkeeping commit. Documentation-only work
does not require a runtime version bump or rollout.

### A consumer's request is exercised from the working tree before any release
When the work answers another project's request, its result reaches that consumer as a build of
this working tree on the owned machines (the private working repository's live-apply tooling),
and the consumer exercises it there. Its remarks are further iterations on the same tree, not
new versions. Commit and release follow the maintainer's word, usually once the consumer has
exercised the change: a release spends a version and a release window on a change that may
still move. A session does not offer them or end its turn waiting for them; it ends by naming
what was delivered where, how it was checked, and what the consumer should exercise.

### Required order: finish → document → done/ → commit → release
1. Finish the implementation and its authorized checks.
2. Update the affected architecture documentation and record the task's "what was done" section in the task with
   concrete file paths and evidence. Close acceptance checkboxes individually, only when
   verified; never mark an unperformed check as complete.
3. Once the task's acceptance is satisfied, set `status: done`, add the actual `completed`
   timestamp and move it to the backlog's `done/` before committing the completed work.
4. Only when the current mandate includes publication, commit, release and verify the owned runtimes. A task
   whose work is finished but not yet released is still closed to `done/`: releases accumulate for
   weeks, and a task left open meanwhile claims work that is not being done. Acceptance items that
   need a running release are closed with a note naming them as that release's verification, and
   are checked when the release ships — never ticked as if already observed.

This documentation obligation is independent of the checkout rule below: fixing the release
location must not remove task completion or architecture-documentation requirements. Routine
Git synchronization does not need a new backlog task.

### Rollout is canary first
A release reaches one machine first — the maintainer's own — and stays there for an observation
window of five minutes before any other host gets it. In that window read what the system
says about itself: the daemon's start report, the monitoring snapshot (no running session reported
`unknown`), the daemon's own and child CPU against the previous release, and the journal. 0.75.0
went to every host at once, production included, and two regressions — a global transcript-index
rebuild that doubled daemon CPU, and a lost first command after a missed file event — were found
there and fixed in 0.75.1 and 0.75.2 within eighty minutes. A canary would have shown both.

The window is held by the daemons themselves, not by the release procedure: an unattended update
takes a release only once that machine has known it for `autoUpdateSettleSeconds` (ten minutes by
default), while `stitchmux update` on the first machine takes it at once. 0.91.1 reached production on
the third minute of its window because nothing held it.

### Public changelog brief (Keep a Changelog 2.0.0)
`CHANGELOG.md` is validated fail-closed by `scripts/release.ts` (`--commit`, `--tag`, `--release-notes`)
and CI via `stitchdevkit/release/library`:
- Write in English only. Describe what changed for a user; "X remains intact" and "Y is retained"
  describe what did not, and do not belong there.
- Start each version section (and non-empty `[Unreleased]`) with one plain-text summary paragraph
  of 10–160 characters (no backticks, markdown links, raw URLs, or headings).
- Group entries under canonical `###` sections (`⚠️ Breaking changes` first with a required
  `**Who must act:** <audience>` line, `Security`, `Highlights`, `Added`, `Changed`, `Deprecated`,
  `Removed`, `Fixed`). Never write a flat bullet list before the first `###`, never split sibling
  simple top-level bullets with blank lines, and never put breaking changes or `### Removed` in a
  patch release.
- Keep top-level bullet headlines ≤ 300 characters and move details into indented sub-bullets. Link
  public `docs/...` files with relative markdown links (for example
  `[session-identity.md](docs/architecture/session-identity.md)`) so CI verifies them on disk and
  rewrites them to immutable `blob/<tag>/...` GitHub URLs; never cite unlinked private paths.

## One canonical working checkout
Implementation, commits and the local release ceremony run from the maintainer's normal working
checkout. Never create a temporary release clone, secondary worktree or alternate-index commit
path to bypass the clean-tree guard or leave the visible checkout behind published history.
CI may check out the published tag to build assets; it is not a second development/release source.

This rule governs this repository's release checkout, not product-to-repository cardinality.
A product may include several repositories, and a repository may participate in several products.
Membership must be explicit; a dependency, directory or harness workspace name does not establish it.

Before releasing, reconcile the authorized changes in this checkout while preserving unrelated
reviewed changes. A clean-tree requirement is not permission to discard or reorganize the review
buffer. After publication, verify local HEAD, the published commit/tag and package version agree;
identify any deliberately retained local-only changes explicitly. A release is not complete while
the working checkout still presents already-published implementation as uncommitted work.

## One current control contract; no compatibility branches
Control APIs may make breaking changes: there is no required installed-client compatibility
population. Keep one current contract, descriptor, client path and native-content stream. Replace
superseded interfaces in the same change; do not retain legacy endpoints, aliases, version-parallel
clients, compatibility wrappers or fallback dispatch "for existing clients". While pre-release,
public route, client and profile names are unversioned: do not introduce V1/V2/V3 name families.
Required envelope/format validation and upstream protocol versions are not compatibility branches.
Update owned callers, examples, tests and release artifacts together. Provider-specific adapters and
local/remote transports share the same domain operations; they are not compatibility alternatives.

This does not authorize losing session identities, native history, credentials or accepted work.
Preserve durable state and one-writer/idempotency guarantees through an explicit bounded migration
when necessary, not through a second permanent runtime path. The prohibited branch arose from
assuming an installed-client requirement that the project does not have.

One current contract is orthogonal to additive response tolerance: wire-output, stream-item, and
standalone client-frame schemas strip unrecognized additive fields so an auto-updated daemon does
not break `N-1` `@stitchmux/client` consumers, while request input schemas (enforced by the daemon
on ingress with `400 VALIDATION_ERROR`, exported by `@stitchmux/client` for typing and optional
local validation) and security/trust disk stores remain `.strict()`
([docs/decisions/2026-12-08-control-response-additive-tolerance.md](docs/decisions/2026-12-08-control-response-additive-tolerance.md)).

## ⚠️ TUI: hot loop and orphans (if "the computer is hot")
The interactive TUI (Ink) can burn a core and become an orphan — this is a **real incident**
(`stitchmux-dev -f` held ~84% of a core for 14h). Full analysis + invariants + step-by-step debugging —
**`docs/architecture/tui-and-dev-flow.md` → "Render performance and lifetime (hot loop / orphans)"**.
In short:
- First step when "the computer is hot": `ps aux | grep -E "src/cli.ts|stitchmux.js" | grep -v grep` →
  `bun run src/cli.ts` on ~a whole core for hours = a hot render; `PPID=1` = an orphaned TUI (the
  terminal is closed, but it is alive). Kill it with `kill -9` (a plain `kill` does not stop an orphan).
  Do NOT touch the daemon — it is separate.
- Invariants you MUST NOT break: the spinner (`useSpinner`) ticks only while `status.active`;
  `ChatMessage`/`Markdown` are memoized; `useTranscript` gates on mtime; `installExitOnTerminalDeath`
  in `run.tsx` forces exit on SIGHUP/SIGTERM/EIO-stdout. If you change the render path, check that idle
  CPU stays ~0% and that the TUI dies when the pty closes (measurement recipes are in the architecture doc).

---

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Source layout
A folder is a domain; a module lives with the domain that owns its meaning, and its schema lives beside
it — `config/` holds configuration only, not every schema. `src/` root holds entry points and nothing
else: `cli.ts`, one file per published package export named exactly as the export
(`session-reader.ts`, `monitoring-reader.ts`, `codex-runtime-reader.ts`,
`client.ts` — the root of the npm package `@stitchmux/client`, which loads in a browser, and
`client-socket.ts` — its `./socket` entry, built by `scripts/package-client.ts` via StitchKit's
`buildClientPackage`), the shared `types.ts`, and `env.ts` — the one module that reads the process
environment, where a variable StitchMux answers to is declared.

- `agent/` — providers (`claude/`, `codex/` with the App Server owner in `codex/owned/`, `opencode/`,
  `custom/`), transcript reading (`transcript/`), launch inputs and environment (`launch/`), the
  managed prompt (`prompt/`).
- `session/` — the session registry and its lock, create/start/heal/adopt, lifecycle blocks, status files.
- `chat/` — ledger, cursors, delivery, settlement; `runtime/` — what every native runtime shares
  (mailboxes, status, admission); `control/` — `schema/` (the wire), `operations/` (domain factories),
  `transport/` (the socket server, its authentication and clients), `wire/` (the declared
  `stitchmux.control` service: descriptor and ingress), with the handlers beside them.
- `commands/` reads command lines and prints; nothing but `cli.ts` imports it (`test/layering.test.ts`).
- `util/` — domain-free helpers (JSONL, locks, spawn, ANSI, tables, the platform and home directory in
  `home.ts`, the command line's self re-exec in `env.ts` — which the client package never imports).

File names are camelCase; only the published entry points use the kebab-case of their export.

## Command lines
A command's flags are declared once, as `flags` on its `COMMANDS` entry in `src/commands/help.ts`, and
read with `parseFlags` (`src/commands/flags.ts`) — never by hand. The reader is strict: an unknown flag,
a missing value, a repeated single-value flag and a number that is not a whole number in range are each
an error naming the flag, with the usage line. `test/help-flag-parity.test.ts` fails when the help text
and the spec disagree in either direction. Output a machine reads (`--json`, anything that can exceed
a pipe buffer) goes through `printLine`/`writeOut` (`src/util/stdout.ts`), and aligned columns through
`tableLines`/`alignedLines` (`src/util/table.ts`).

## Testing

Use `bun run check` for the complete local gate: the publication guard, DevKit's quality check, TypeScript,
tests, packed clients and, on a Mac with Swift 6.2, the macOS app's own checks (elsewhere that step says why
it was skipped). Its
steps run at once and the tests run in several processes (`scripts/gate.ts`,
`scripts/test-shards.ts`): about a minute and a half instead of five and a half. The number of
test processes follows the cores other work leaves free (`scripts/testShares.ts`, three to eight):
eight on a machine busy with other work fail timing-bound tests that three pass. `bun run test` is
the same sharded suite, `bun run test:serial` the one-process run, and `bun test <file>` one file. A
green gate on a clean checkout leaves a receipt for that TREE under the git directory, and the
pre-push hook passes at once for a tree that has one — a release pushes its commit and its tag, the
same tree, gated once. A test file that fails only beside the other shares — it measures what
processes do to each other — is listed in `ALONE` in `test-shards.ts`, with the reason, and runs
after them.
`bunfig.toml` preloads `test/preload.ts`, which points every stitchmux root (state, cache, data, config)
at a private temporary home before any test module loads; `test/test-isolation.test.ts` fails if
that ever stops. A test never writes into the operator's real directories, and one that needs its
own root still sets it itself.
Tests run with `--timeout 20000`, not Bun's 5-second default: this suite waits on real processes,
sockets and tmux, and on a loaded machine those legitimately take seconds — five of them failed
that way in one afternoon, none of them alone. The bound still fails a hang; it just stops being a
statement about how busy the machine is. A test that needs the wall clock to prove something waits
for the observable state instead, with its own bound.
A control is not "did it go red". Falsify the thing under test, then check that the RED IS THE ONE
YOU ARE RELYING ON — the same test, and failing for the reason you meant. Both halves have cost real
time here. A control has passed because the budget it set was refused by a config schema, so both
runs failed on the same unrelated thing; another reddened a neighbouring test, because the mutation
landed on the first of several identical lines. And a green control is the quieter failure: a test
that cannot fail on the behaviour it guards reads exactly like one that guards it, so run the
mutation before writing the acceptance, not after.

**A quantity named wrongly is indistinguishable from a right answer by looking at the answer.** Three
defects here were one shape: a budget checked on a payload and enforced on the serialized line; that
same budget taken from this project's own constant while the wire under it allowed eight times less;
a helper whose two probes ran in the order that made the common case expensive. None was found by
re-reading. Each was found by someone measuring the same thing with a different instrument — which
is the argument for asking, not for being careful.

**An optimisation is accepted only after its optimised branch has been made to fail.** A cache, a
skipped read or a batched call is a new way to be wrong; before its acceptance box is ticked, revert
the optimised branch alone and watch the test that guards it turn red. 0.75.0 ticked "a lost file
event is recovered" with a directory-stamp shortcut that did exactly the opposite. In the same way,
a green full gate proves nothing about code it does not execute: name the test that runs the new
path, or the gate is evidence about something else (0.77.0 cited "1633 pass" for a feature with no
test at all). Platform-only tests count only where they run: Linux-only tests run in the Ubuntu CI
job, the Darwin-only native test in the `darwin-native` job, and a local macOS gate that skipped them
is not evidence for them.

For a checkout with local run monitoring, set Git's `stitchmux.checkRunner` to the absolute path of
its runner executable. The full gate passes `--project stitchmux --label stitchmux-gate --kind gate -- <command>`.
The standalone test suite uses `--label stitchmux-tests --kind test` for sharded runs and
`--label stitchmux-tests-serial --kind test` for serial runs. The outer command owns its nested
checks and their exit status. With the setting absent, Bun runs the same stages directly.

`bun run lint` is `devkit quality check` — the `quality` step of the gate, in CI too: Biome with
DevKit's strict profile, then DevKit's scans. It edits nothing; `bun run format` formats and
`bun run lint:fix` applies safe Biome fixes (on a file with a syntax error it damages `${…}`: fix the
syntax first). The format (two spaces, 90 columns, single quotes, semicolons) and the rules come from
the profile named in `.passport.json`; `biome.json` only names them, and its first step, `policy`,
fails when a rule is left out. After an update of DevKit run `bunx devkit quality connect`, which adds
its new rules. A passing local gate does not override the release-authority boundary above.

What the rules ask of the code here:
- **No `as`, only `as const`.** A value from outside — JSON, a file, a wire, `globalThis` — is `unknown`
  until a schema or a guard (`src/util/record.ts`, `oneOf.ts`, `errno.ts`) has read it.
- **`import()` stands in `loadOnDemand` with its reason**, `// load-on-demand: <what it costs and who
  does not need it>`: tens of milliseconds, measured, or a path known only at run time. Anything
  cheaper is an ordinary import.
- **A test gives a collaborator with `standIn<T>({…})`** (`test/helpers/present.ts`): what is given is
  checked against the type, and a read of a field the test did not give fails by its name. Say
  `field: undefined` for one that is really absent. `present`, `instance` and `record` narrow an
  answer, `offTheWire` is one whose type nobody vouches for, and a machine or a session comes from
  `makeMachine` and `makeSession`, which parse the real schema.
- **A rule is excepted in one place with its reason**: a `biome-ignore` line, `rules.boundaries` of the
  passport, or `rules.deferred` by the name of its file. `biome.json` excepts two folders: the published
  entry points re-export (that is what they are), and a test owns its environment and may replace a
  module by its namespace. A rule that asks for a workaround is a task for DevKit.

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Frontend

Use HTML imports with `Bun.serve()`. Don't use `vite`. HTML imports fully support React, CSS, Tailwind.

Server:

```ts#index.ts
import index from "./index.html"

Bun.serve({
  routes: {
    "/": index,
    "/api/users/:id": {
      GET: (req) => {
        return new Response(JSON.stringify({ id: req.params.id }));
      },
    },
  },
  // optional websocket support
  websocket: {
    open: (ws) => {
      ws.send("Hello, world!");
    },
    message: (ws, message) => {
      ws.send(message);
    },
    close: (ws) => {
      // handle close
    }
  },
  development: {
    hmr: true,
    console: true,
  }
})
```

HTML files can import .tsx, .jsx or .js files directly and Bun's bundler will transpile & bundle automatically. `<link>` tags can point to stylesheets and Bun's CSS bundler will bundle.

```html#index.html
<html>
  <body>
    <h1>Hello, world!</h1>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
```

With the following `frontend.tsx`:

```tsx#frontend.tsx
import React from "react";
import { createRoot } from "react-dom/client";

// import .css files directly and it works
import './index.css';

const root = createRoot(document.body);

export default function Frontend() {
  return <h1>Hello, world!</h1>;
}

root.render(<Frontend />);
```

Then, run index.ts

```sh
bun --hot ./index.ts
```

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.
