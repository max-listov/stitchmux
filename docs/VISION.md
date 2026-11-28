---
title: stitchmux — Vision
description: Persistent, self-healing agent session operating plane — from a single machine or embedded app runtime to a multi-machine fleet.
type: vision
status: active
created: 2026-06-11
updated: 2026-11-28 10:59 +08:00
---

# stitchmux

**The persistent, self-healing operating plane for coding agents — from one machine or an embedded application runtime to a multi-machine fleet.**

A single daemon per host keeps long-running sessions alive across Claude Code, Codex, Antigravity and OpenCode: it heals crashed processes, recovers after reboots, sleeps idle sessions to reclaim memory without losing context, and exposes one typed control plane over native runtimes. Stitchmux supervises agent lifetimes and coordination; each provider keeps its own inference, tools, credentials and conversation store.

## The Stitch ecosystem

Stitchmux is one pillar of the Stitch family — focused, independently usable tools built for autonomous software engineering. Every tool works on its own and composes cleanly with the rest:

| Project | Role | How it connects to Stitchmux |
|---|---|---|
| **[Stitchmux](https://github.com/max-listov/stitchmux)** | **Runs the agents.** Persistent, self-healing session supervisor, native runtime drivers and typed control plane. | This repository — runs standalone on one machine, embedded behind a local app, or across a multi-machine fleet. |
| **[Stitchkit](https://github.com/max-listov/stitchkit)** | **Building blocks agents build projects from.** Contract-first TypeScript framework for Bun and Node (`defineContract()` → HTTP API, MCP tools, AI-agent tools, CLI, typed clients and agent runtime primitives). | Stitchmux itself is built on Stitchkit contracts and runtime executors; agents supervised by Stitchmux build applications from the same blocks. |
| **[Stitchwire](https://github.com/max-listov/stitchwire)** | **Links machines into a fleet.** Outbound-only broker-mediated transport for declared services, bounded streams and volatile events across NAT — no open inbound ports, no reverse SSH tunnels. | Optional multi-machine transport (`@stitchwire/client`). Single-machine and embedded Stitchmux setups do not require Stitchwire. |
| **[Stitch DevKit](https://github.com/max-listov/stitch-devkit)** | **Keeps agents accurate and organized.** Typed project gates, task discipline and verified release workflows. | Companion verification and release tooling in the public Stitch family so agents verify and ship work safely (`stitch-devkit` on npm). |
| **Fleet observability & monitoring** *(coming soon)* | **Watches agents work and visualizes the fleet.** Live operational oversight over running sessions, progress and node health. | Consumes Stitchmux's typed monitoring snapshots, session event feeds and control plane — locally or over Stitchwire. |

## Core principles

- **Supervisor, not another agent loop.** Each runtime uses its native CLI, SDK or protocol (Claude Code interactive CLI and opt-in Agent SDK, Codex CLI and owned App Server, OpenCode authenticated server and SSE, Antigravity ACP, plus an optional host-configured Custom harness via Stitchkit). Accounts, inference, tools and prompts stay with the runtime and host; capability discovery states honestly what each driver supports.
- **One provider runtime = one writer.** Every managed session pins its identity to native continuation — `--session-id`/`--resume` and follow-the-fork for Claude, pinned UUID or owned App Server for Codex, separate `ses_…` continuation for OpenCode, and ACP session UUID for Antigravity. Stitchmux never double-writes a conversation store; external threads are observed read-only or adopted atomically. See [owned native Codex runtime](decisions/2026-08-28-owned-native-codex-runtime.md) and [managed runtime drivers](decisions/2026-08-30-managed-runtime-drivers.md).
- **Runtime separate from model provider.** Execution runtime (`claude`, `codex`, `opencode`, `antigravity`, `custom`) is independent of typed `modelSelection` and immutable host-owned launch recipes. Callers select a declared recipe by `{ id, revision }`, never arbitrary paths, shells or secrets. See [server-owned control launch recipes](decisions/2026-08-29-server-owned-control-launch-recipes.md), [managed collaboration policy](decisions/2026-08-29-managed-codex-collaboration-policy.md) and [native catalog and model selection](decisions/2026-08-30-native-catalog-and-model-selection.md).
- **Native history is the source of truth.** Structured native transcripts, APIs and event streams drive previews, search, usage and replay; terminal scraping stays strictly inside legacy interactive pane adapters.
- **One typed control contract across local and remote planes.** Resident consumers (`@stitchmux/client`) talk to the daemon over a private Unix socket locally, or over an injected transport such as Stitchwire across machines — reusing the exact same contract, admission rules, bounded projections and stable-cursor streams without raw socket exposure or compatibility branches.
- **Production-grade durability.** Sessions survive daemon restarts, signed self-updates (guarded by canary settle windows and boot-guard rollback) and machine reboots. Reversible sleep and wake release memory on quiet sessions while keeping their exact identity and conversation ready to resume.

## Architecture today

- **Typed resident control plane:** unified HTTP-over-Unix control server, browser-safe `@stitchmux/client` contract package and optional declared-service ingress for Stitchwire. Contract: [control-plane](architecture/control-plane.md).
- **Multi-runtime drivers:** capability-aware supervision across Claude Code, Codex, OpenCode, Antigravity and optional Stitchkit custom harnesses, with native model catalogs, attachments, plan/content streams and turn controls. Contract: [managed-runtime-drivers](architecture/managed-runtime-drivers.md).
- **Bounded monitoring, events & usage:** cheap prepared status snapshots (`@stitchmux/client/monitoring`), transition event feeds, account quota visibility and per-session/fleet usage accounting without per-poll transcript scans. Contracts: [monitoring-status](architecture/monitoring-status.md), [session-events](architecture/session-events.md), [usage](architecture/usage.md).
- **Delegation & reversible sleep:** create-time authority grants with native policy evidence for delegated child sessions, alongside reversible sleep/wake that frees idle RAM without losing continuation. Contract: [delegation-and-sleep](architecture/delegation-and-sleep.md).
- **Fleet messaging & routing:** explicit `<machine>:<session>` addressing, role namespaces, durable outbox retries and audited peer routing over SSH or optional Stitchwire. Contract: [peer-routing](architecture/peer-routing.md).

## Direction

1. **Embeddable local runtime (zero-friction plugin mode).** Make Stitchmux trivial for desktop and local applications to bundle or attach to on a single machine: scoped local application grants on the daemon socket, direct (`tmux`-less) process supervision alongside `tmux`, and zero manual fleet setup.
2. **Stronger runtime boundaries & per-session isolation.** Pair provider sandboxes with composable OS-level workspace boundaries, per-session MCP configuration and least-privilege delegation across every native runtime.
3. **Full native parity for live clients.** Surface structured tool calls, execution plans, subagent trees and real-time event streaming uniformly across all native drivers — including Antigravity — so web, desktop and mobile interfaces drive a whole department of agents over one typed contract without polling.
4. **Hands-off multi-machine fleets.** Keep single-machine setups self-contained while letting operators scale cleanly to multi-node fleets over optional [Stitchwire](https://github.com/max-listov/stitchwire) transport, signed auto-updates and upcoming fleet observability companions.

## What stitchmux is NOT

- Not an IDE, a `tmux` replacement or a model API proxy.
- Not a competing agent loop: inference, tool execution, prompts and billing remain owned by each installed provider runtime.
- Not a shadow hijacker of official Desktop apps: external threads are observed read-only unless explicitly adopted or forked.
- Not coupled to a hosted cloud or mandatory mesh: Stitchmux runs standalone on a single machine and treats Stitchwire as an opt-in multi-machine transport.
