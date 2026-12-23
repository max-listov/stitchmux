# Embedded Plugin Mode, `DirectSessionHost`, and Signed Bundle Delivery

StitchMux can run either as a machine-level system supervisor (with `launchd`/`systemd` units and
optional `tmux` panes) or as an **embedded plugin** launched on demand by a host desktop application
with zero pre-installed CLI prerequisites (`tmux`, `claude`, or Xcode Command Line Tools).

## 1. Zero-prerequisite startup and `--plugin-mode`

- `claudeBin` and `tmuxBin` in `machine.json` are optional (`MachineConfigSchema`). A daemon starts
  cleanly with zero configured agent providers and no `tmux`, ready for GUI onboarding via
  `host.doctor` and `profile.*` on `controlHostContract`.
- Interactive terminal modes (`claude` TUI, `codex` TUI) report
  `{ availability: 'unavailable', reason: 'tmux-not-configured' }` when `tmuxBin` is absent or
  `pluginMode: true` is active. Native runtimes (`antigravity`, `claude` native, `codex` native,
  `opencode`, `custom`) remain fully operable.
- Passing `--plugin-mode` to `stitchmux daemon` (or setting `pluginMode: true` in `machine.json` /
  `STITCHMUX_PLUGIN_MODE=1`):
  - Requires an isolated `STITCHMUX_STATE_DIR` distinct from the user's default
    `~/.local/state/stitchmux` (fail-closed refusal otherwise, so a plugin can never hijack an
    existing system daemon's `control/api.sock`).
  - Confines all durable files to caller-supplied `STITCHMUX_STATE_DIR`, `STITCHMUX_DATA_DIR`,
    `STITCHMUX_CACHE_DIR`, and `STITCHMUX_CONFIG`.
  - Sets `ownsInstallation() === false`: never creates or mutates `launchd`/`systemd` units,
    `com.stitchmux.tmux`, `stitchmux.app`, `~/.local/bin/stitchmux`, or legacy command shims.
  - Accepts pre-seeded `0o600` `<stateDir>/control/grants.json` (array or `{ version: 1, grants }`
    envelope) so the host application authenticates immediately over `x-stitchmux-grant` with a
    scoped App Grant.

## 2. Direct supervision (`DirectSessionHost`) and work boundaries

`src/session/hostKind.ts` (`usesDirectSessionHost`) selects `DirectSessionHost` (`src/session/host.ts`)
both for every session when `pluginMode: true` or `tmuxBin` is not configured, and on `tmux`-enabled
hosts for headless native sessions (`claude --runtime native`, `antigravity`, `opencode`, `custom`)
plus delegated `codex --runtime app-server` sessions (`delegation !== undefined`):

- `_run` and `_bootstrap` supervisors are spawned directly with `detached: true` in their own
  process group (`stdio: 'ignore'`) under a per-session start lock, with caller session, tmux, and
  provider-internal environment keys stripped (`buildDirectChildEnv`), so running native agent
  sessions **survive daemon and host plugin restarts** without inheriting caller identity or tmux
  QoS constraints.
- Each supervisor's `(pid, ProcessInstance)` identity (`stitchkit/process`) is persisted atomically
  (`0o600`) in `<stateDir>/direct-supervisors/<name>.json`. On observation, heal, stop, and sleep
  reconciliation, StitchMux verifies the live process against the recorded `ProcessInstance`
  (`pid` + `startTime`), preventing PID-reuse collisions.
- `OwnedCodex` runs headless (omitting the interactive `codex resume --remote` TUI client and
  terminal pane gates) whenever `usesDirectSessionHost(m, session)` is true or stdout is not a TTY.
- `src/session/boundary.ts` delegates session work-boundary placement to
  `stitchkit/service-host/work` (`workCommand`, `probeWorkBoundary`, `WorkScopeLimits`), assigning
  a unique run-scoped unit identifier within StitchKit's ID/label length limits on Linux so fast
  restarts and wakes never collide with draining scopes, and recording process-root boundaries
  otherwise.

## 3. Official signed plugin artifact and macOS Hardened Runtime contract

The single official artifact format for on-demand host-app plugins is the **Ed25519-signed
release set** every machine installs from ([installation.md](installation.md)): `manifest.json`,
`SHA256SUMS`, its signature and `stitchmux.js`. A host application proves it with
`stitchkit/products` and the keys of `@stitchmux/client/product`.

### Running under a host app's Bun runner (`BUN_BE_BUN=1`)

Desktop host applications that embed a `bun build --compile` runtime binary (for example,
`<Host.app>/Contents/MacOS/<runner>`) do not need to ship a separate `bun` binary:

```sh
BUN_BE_BUN=1 \
STITCHMUX_STATE_DIR="<app-support>/stitchmux/state" \
STITCHMUX_DATA_DIR="<app-support>/stitchmux/data" \
STITCHMUX_CACHE_DIR="<app-support>/stitchmux/cache" \
STITCHMUX_CONFIG="<app-support>/stitchmux/machine.json" \
  "<Host.app>/Contents/MacOS/<runner>" "<plugin-dir>/stitchmux.js" daemon --plugin-mode
```

- `resolveSelfArgvFor()` (`src/util/env.ts`) detects single-file compiled executables strictly by
  Bun's virtual `/$bunfs/` module URL rather than `basename(process.execPath) !== 'bun'`, and
  `selfExecEnv()` automatically propagates `BUN_BE_BUN=1` into every internal re-exec (`_run`,
  `_bootstrap`, `_restart-worker`, `bundleVersion`, `preflightBundle`).
- In `--plugin-mode`, `bootGuardStart()` tracks the actual on-disk `runningBundlePath()` instead of
  the system `APP_BUNDLE` path, so a crash-looping plugin update automatically reverts to `.bak`.

### Required macOS Hardened Runtime entitlement

StitchKit's macOS native process addon (`stitchkit/native/darwin-arm64.node`, extracted under
`<STITCHMUX_DATA_DIR>/native/`) is ad-hoc signed without the host application's Team ID. Any
signed, notarized macOS host `.app` with Hardened Runtime enabled that launches `stitchmux.js` via
its embedded Bun runtime **must** include:

```xml
<key>com.apple.security.cs.disable-library-validation</key>
<true/>
```

Without `disable-library-validation`, macOS AMFI rejects `dlopen` of the extracted `.node` addon
under Hardened Runtime. Host applications must also verify the release set (its signature, then the SHA-256 of
the bundle) before activating any downloaded plugin bundle.
