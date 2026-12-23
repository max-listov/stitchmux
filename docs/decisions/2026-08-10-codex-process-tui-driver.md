---
title: Codex remains a per-session process TUI provider
description: stitchmux keeps the ordinary Codex TUI as the production driver; the external App Server remains a versioned research boundary until it is production-supported
type: decision
status: active
created: 2026-08-10
updated: 2026-08-10
tags: [codex, app-server, tui, ownership, persistence]
---

# Codex remains a per-session process TUI provider

## Context

Codex CLI `0.147.0` contains a public App Server protocol, a remote TUI and a persistent thread store.
At the same time the ordinary Codex TUI already uses the App Server **in-process**: the question is not whether to use
these internal primitives, but whether stitchmux should replace one interactive CLI process with an
external App Server with a separate remote TUI and control client.

The official documentation describes the App Server as a JSON-RPC integration surface. The CLI marks the
`app-server` command, `--remote` and `remote-control` as experimental; the documentation separately calls the
WebSocket transport experimental and production-unsupported. Stdio/unix and the stable methods are
documented, but the end-to-end remote TUI runtime has no proven production maturity.
The generated stable schema is a surface with the experimental methods/fields filtered out; experimental
runtime calls additionally require `initialize.capabilities.experimentalApi`. None of these
notions is a production guarantee by itself.

## Facts of version 0.147.0

- The ordinary TUI starts an `InProcessAppServerClient`; the remote TUI connects a
  `RemoteAppServerClient`. This is one protocol with a different process boundary.
- `thread/list` without `sourceKinds` returns only interactive origins (`cli`, `vscode`). The source
  describes the origin of a thread, but not the stitchmux provider, not the writer's owner and not the recipient's address.
- `thread.status` and `thread/loaded/list` reflect the memory of a specific App Server. `notLoaded` does not
  mean that an external writer is absent.
- The writer is protected by a cross-process file lock. An isolated probe confirmed: a second App Server sees a
  persisted thread as `notLoaded`, but `thread/resume` gets `already has an active writer`;
  after the owner exits, the same UUID resumes successfully.
- Before the first turn, `thread/start` already creates a live runtime identity, but the rollout does not exist yet:
  another process gets `no rollout found`. So registry reconciliation cannot be built only
  on an immediate JSONL lookup.
- A version-matched schema is mandatory. For example, the web example uses a camel-case sandbox value,
  whereas the `0.147.0` binary accepts the CLI-style `read-only | workspace-write |
  danger-full-access`.
- Desktop task tools are not a property of the standalone App Server. Built-in methods,
  config-backed MCP/plugins, experimental client dynamic tools and Desktop-host injected tools are
  different capability sources.

A reproducible probe: `bun scripts/codex-app-server-probe.ts`. It uses a temporary
`CODEX_HOME`/workspace, copies only auth into a temporary directory, makes one synthetic turn
without tools and fully deletes the temporary state.

## Decision

The production driver remains **one ordinary Codex TUI process per managed stitchmux session** under
tmux. stitchmux does not start a shared/per-session external App Server, does not attach a second mutating
protocol client and does not use the internal Desktop control socket.

The sources of truth are divided as follows:

| Entity | Source of truth |
|---|---|
| stitchmux identity | the registry record: `agent + machine + session name` |
| Codex thread identity | the unambiguously reconciled Codex UUID in the registry; a placeholder before reconciliation is not an identity |
| Conversation, model, tokens, activity | the persisted Codex rollout JSONL via the provider adapter |
| Live TUI state | the pane scanner of the specific managed process |
| Writer ownership | atomic admission at the actual `thread/resume`; discovery is advisory only |
| Runtime source (`cli`, `vscode`, `appServer`) | origin metadata, not a routing key and not ownership proof |

The process TUI keeps the per-session environment (`STITCHMUX_SESSION`), flags, cwd, root guard,
management prompt, subscription auth, slash commands and the existing daemon→tmux self-heal without a
new failure domain.

A successful `thread/resume` by the future managed Codex process itself is the only authoritative
ownership transition: the cross-process lock makes it atomic. Any separate read-only precheck
has a TOCTOU and does not permit takeover. A conflict means rolling back the pending pane/registry change without
a retry and without a half-registered session; after the owner stops, takeover still
completes with the same atomic resume.

The current first-launch reconciler picks the newest rollout by cwd/mtime and therefore does not distinguish two
simultaneous starts in one cwd. This is an open lifecycle boundary: cwd/mtime are forbidden as an identity,
and a placeholder UUID does not become authoritative until provider-correlated reconciliation.

## Rejected options

### One external App Server per machine

Rejected: a shared failure domain and Code Mode host, and process-level env does not prove a separate
`STITCHMUX_SESSION` identity for each thread. One restart affects the machine's entire Codex fleet.

### One external App Server per session + remote TUI

Rejected for now: it keeps isolation, but adds sidecar/process supervision and a reconnect protocol
on a production-unsupported boundary without a needed stitchmux function that the ordinary TUI lacks.

### Hybrid: an ordinary TUI writer + an external mutating client

Rejected: two mutation-capable owners violate the single-writer invariant. A stitchmux read-only observer
must not call `thread/resume`, `turn/start`, `turn/steer` or `thread/inject_items`.

## Consequences

- Codex chat still requires a proven TUI detector; the App Server is not used as a shortcut
  around partial input, approval/menu and the human composer.
- External discovery may read persisted metadata, but `notLoaded`, mtime and source never
  permit takeover. It is advisory; ownership is proven only by the atomic resume of the future managed
  process, and until it succeeds the registry does not change.
- The App Server remains a future boundary. The decision is revisited when OpenAI declares the external
  runtime production-supported and versioned probes prove remote TUI parity, per-thread identity,
  reconnect semantics and a single writer.
- The official contract: [Codex App Server](https://learn.chatgpt.com/docs/app-server). Sources for
  version cross-checking: `openai/codex`, `codex-rs/app-server*`, `thread-store` and `tui`.
