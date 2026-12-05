---
title: Same-user local applications self-scope through grant.issue on the owner socket
description: A trusted local application running as the same OS user may legitimately call grant.issue over local owner IPC to drop privileges into a scoped App Grant without terminal pairing, and revokes superseded grants when reconnecting.
type: decision
status: active
created: 2026-12-05 04:08 +04:00
updated: 2026-12-05 04:08 +04:00
---

# Decision

A local application running as the same OS user as the StitchMux daemon may legitimately issue
itself a scoped App Grant by calling `grant.issue` on `control/api.sock` without authentication
headers (`principal.kind === 'service' && principal.transport === 'local'`, checked by
`assertHostAdminPrincipal` in `src/control/grants/policy.ts`), and then perform all subsequent
runtime, UI and remote-forwarded control traffic with the issued `x-stitchmux-grant` capability
token.

This self-scoping path is a stable part of `controlHostContract`. A trusted same-user desktop
application does not have to use `grant.request`, ask a user to run
`stitchmux control grant approve` in a terminal, or copy grant secrets by hand.

# Why

`control/api.sock` is a `0600` Unix socket inside a `0700` directory owned by the local OS user.
As [control-plane](../architecture/control-plane.md) already states, the socket trusts the local OS
user and is not an isolation boundary against another unsandboxed process running as that same
user. In `src/control/grants/hostService.ts`, `grant.request`, `grant.issue` and
`grant.request.approve` all admit the exact same `service/local` principal.

Requiring a same-user local application to create a pending `grant.request`, ask the user to run a
terminal command and paste the token back adds friction without adding a security boundary: any
process able to call `grant.request` on `control/api.sock` already has the OS authority to call
`grant.issue` or act as the unrestricted local owner.

Self-scoping through `grant.issue` gives that application one-click connection inside its own UI
while preserving every real benefit of App Grants:

- **Blast-radius reduction (voluntary privilege drop):** once the client switches to
  `x-stitchmux-grant`, bugs in the UI, prompt-injected agent/MCP paths, or remote/browser clients
  using `createInjectedControlClient({ grantToken })` cannot call host-admin operations
  (`grant.*`, `session.bind`/`unbind`), fleet-wide operations (`fleet.list`, `letter.*`,
  `directory.list`, `session.keys`, `external.*`), or remote forwarding (`forwardable === false`).
- **Multi-app namespace and resource confinement:** created sessions are pinned to `appNamespace`,
  foreign sessions are invisible without an existence oracle (`IDENTITY_MISMATCH`), and
  `session.create`/`session.fork`/`external.adopt` enforce `realpath`-resolved `allowedWorkspaces`
  and the grant's `profiles` allowlist.
- **Clean operator visibility and revocation:** every issued grant appears in
  `stitchmux control grant list` and can be revoked at any time with
  `stitchmux control grant revoke`, immediately aborting active `watch`/`watchNative`/`watchAccounts`
  streams.

# Lifecycle and rotation

- `grant.issue` always creates a new grant record and does not revoke earlier grants for the same
  `appId`. The durable store (`grants.json`, mode `0600`) caps records at 256 and prunes only
  revoked or expired entries.
- When an application changes its selected workspaces/profiles, reconnects, or disconnects, its
  local runtime should revoke the superseded `grantId` through `grant.revoke` over owner local IPC
  so stale active tokens do not accumulate.
- Unlike `grant.request`, `grant.issue` permits an empty `allowedWorkspaces` list (for example,
  when issuing a read-only or binding-only grant from CLI). Applications requesting workspace-gated
  write operations (`session.create`, `session.fork`, `external.adopt`) should always pass explicit
  non-empty `allowedWorkspaces` (or `scope: 'all'` with `allowedWorkspaces: null`).

# Consequences and trust boundary

- Local same-user self-scoping via `grant.issue` is guaranteed to remain supported and covered by
  automated tests (`test/control-app-grants.test.ts`).
- Documentation states the trust model plainly: `grant.issue` on `control/api.sock` is voluntary
  self-scoping for trusted local applications of the same OS user, **not** protection against
  malicious same-user processes.
- Interactive owner consent for untrusted third-party applications is out of scope for
  `control/api.sock`: if StitchMux ever needs consent as an adversarial boundary, it must arrive
  over a separate non-owner entry point where `grant.issue` is unreachable, paired with one-time
  requester claim delivery.
