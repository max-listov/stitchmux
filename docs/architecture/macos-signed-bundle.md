---
title: macOS Signed Bundle & Managed tmux LaunchAgent
description: How StitchMux attributes macOS TCC and Login Items permissions to a single Developer ID signed stitchmux.app bundle and keeps tmux sessions alive across daemon restarts.
type: architecture
status: active
created: 2026-11-23 12:48 +08:00
updated: 2026-12-03 13:17 +08:00
---

# macOS Signed Bundle & Managed `tmux` LaunchAgent

On macOS, TCC Privacy & Security permissions (Screen Recording, Automation, Local Network) are attributed to the responsible ancestor process rather than the leaf binary, and Login Items & Extensions groups legacy LaunchAgents by `AssociatedBundleIdentifiers`. Running the supervisor directly as bare `bun` and letting it spawn `tmux` causes anonymous `bun`, `tmux`, and child CLI entries in Privacy & Security, while LaunchAgents without `AssociatedBundleIdentifiers` collapse under the generic developer name bucket instead of a named **StitchMux** app card with its icon.

## Architecture

1. **Signed background bundle (`~/Applications/stitchmux.app`):**
   - `CFBundleIdentifier`: `com.stitchmux.app` by default (overridable via `macosBundleId` in `machine.json` or `STITCHMUX_MACOS_BUNDLE_ID`).
   - `CFBundleDisplayName` / `CFBundleName`: `StitchMux` (the on-disk path remains `~/Applications/stitchmux.app` and the launcher binary remains `Contents/MacOS/stitchmux-launcher`).
   - `LSBackgroundOnly: true`, `AppIcon.icns`, `NSLocalNetworkUsageDescription`, `NSAppleEventsUsageDescription`.
   - Thin C launcher (`Contents/MacOS/stitchmux-launcher`): enforces `getppid() == 1` in production builds (exits `125` on direct shell invocation so shell callers cannot borrow the bundle's TCC permissions), checks every `sigprocmask`/`sigaction`/`posix_spawnattr_*` return code (exits `126` on syscall failure), spawns `argv[1..]` via `posix_spawnp` **without** `POSIX_SPAWN_SETEXEC` and **without** `responsibility_spawnattrs_setdisclaim`, forwards `SIGTERM`/`SIGINT`/`SIGHUP`/`SIGQUIT`, waits with `waitpid`, and exits with the child status (`128 + sig` on signal death).
   - Signed strictly with a `Developer ID Application` certificate (fail-closed; ad-hoc signing is refused). Installed atomically from a `*.install.noindex` staging directory using Darwin `renameatx_np(RENAME_SWAP)` with `codesign --verify --strict` before and after the swap and rollback on failure.
   - `ensureMacosAppBundle` keeps a valid installed bundle untouched unless missing, invalid, mismatched in bundle ID or display name (when a Developer ID certificate is available), or `--force` is passed. Ordinary JS auto-updates (`src/release/update.ts`) replace only `stitchmux.js` and never rebuild or re-sign `stitchmux.app`.

2. **Two separate LaunchAgents (`com.stitchmux.daemon` and `com.stitchmux.tmux`):**
   - `com.stitchmux.daemon.plist` runs `stitchmux-launcher <bun> <bundle> daemon` with `ProcessType: Interactive` and sets `AssociatedBundleIdentifiers` to `[<bundleId>]` (`com.stitchmux.app` by default) whenever `macosLauncher` is active. The launcher wrapper is added only inside `renderLaunchdPlist`, never in `bootArgv()`, keeping the CLI PATH shim (`~/.local/bin/stitchmux`) unchanged.
   - `com.stitchmux.tmux.plist` runs `stitchmux-launcher <tmuxBin> -u [-L <socket>] -D` with `AssociatedBundleIdentifiers: [<bundleId>]`, `KeepAlive: true` (survives `~/.tmux.conf` with `exit-empty on`), `ThrottleInterval: 10` (prevents busy-loop when a socket is already occupied), `ProcessType: Interactive`, and full `EnvironmentVariables` (`HOME`, `STITCHMUX_CONFIG`, `PATH`).
   - Both LaunchAgents use `ProcessType: Interactive` rather than `Background` or omitted `Standard`: per `launchd.plist(5)`, `Background` (`PRI=4T`) and even unspecified `Standard` (`PRI=20`) throttle CPU and I/O bandwidth under load, which starves the daemon event loop, admission locks, shutdown drain, and supervised agent sessions inside `tmux`. `Interactive` (`PRI=31`) runs unthrottled like foreground apps.
   - Pairing the signed `.app` launcher with `AssociatedBundleIdentifiers` binds both LaunchAgents in Background Task Management (`sfltool dumpbtm`) to `Parent Identifier: 2.<bundleId>` so System Settings → Login Items displays the **StitchMux** app card with `AppIcon.icns`.
   - Separating `com.stitchmux.tmux` from `com.stitchmux.daemon` preserves the guarantee that live tmux sessions survive daemon restarts and updates while keeping their responsible ancestor alive under `stitchmux.app`.
   - **Headless native runtimes under `DirectSessionHost`:** headless native sessions without an interactive terminal composer (`claude --runtime native`, `antigravity`, `opencode`, `custom`, and delegated `codex --runtime app-server`) launch directly via `DirectSessionHost` (`src/session/hostKind.ts` `usesDirectSessionHost`, `src/session/host.ts` `startDirectSupervisor`) instead of inside `com.stitchmux.tmux`. When started by `com.stitchmux.daemon`, each detached (`setsid()`) supervisor inherits `ProcessType: Interactive` (`PRI = 31`) and `stitchmux.app` as its responsible PID, survives `launchctl kickstart -k` and `bootout` of `com.stitchmux.daemon` without being throttled by a drifted background `com.stitchmux.tmux` agent, and is tracked via `(pid, ProcessInstance)`. Two operational boundaries apply:
     1. Once a daemon restart terminates the old `stitchmux-launcher` parent, macOS resets a surviving detached child's `responsiblePid` to itself until that session is next restarted or healed under the new daemon.
     2. CLI/TUI commands (`stitchmux new|start|restart|wake`) spawn direct supervisors in the calling process's tree, so they inherit the caller's QoS and TCC attribution (for example, the caller's terminal or a background tmux pane) rather than `com.stitchmux.daemon`'s. Interactive TUI sessions (`claude`/`codex` TUI) and non-delegated `codex app-server` (which keeps an interactive terminal client pane) use `com.stitchmux.tmux`.

3. **Login startup race elimination:**
   - Because `launchd` starts `com.stitchmux.daemon` and `com.stitchmux.tmux` in parallel at login, `cmdDaemon` and `newSession` call `waitForManagedTmuxReady` on macOS whenever the managed tmux LaunchAgent plist is present.
   - Readiness probes `tmux display-message -p '#{pid}'` (which never auto-starts a server) and fails closed on timeout instead of spawning an unmanaged rogue tmux server.
   - Dev/isolated instances using a dedicated `tmuxSocket` (`ownsInstallation() === false`) do not touch or wait on the production `com.stitchmux.tmux` LaunchAgent.

4. **Migration, convergence & cutover:**
   - Migrating an existing launchd plist on macOS requires `launchctl bootout` + wait-for-unload + `launchctl bootstrap` (`kickstart -k` alone reuses launchd's cached job definition, including its old `spawn type`). `installBoot` reloads `com.stitchmux.daemon` via `bootout + bootstrap`, and `restartBoot` converges owned plists first and switches to `bootout + bootstrap` whenever convergence rewrites the plist (such as adding `AssociatedBundleIdentifiers` or changing `ProcessType`) or the loaded `ProgramArguments` / `spawn type` differ from disk.
   - If `com.stitchmux.tmux` or an unmanaged `tmux` server already holds the default socket during `stitchmux install`, `installBoot` updates `com.stitchmux.tmux.plist` atomically on disk without killing active sessions. The updated plist takes effect on the next planned `tmux kill-server` + `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.stitchmux.tmux.plist` or reboot.
   - `stitchmux install --restart-tmux` is that planned restart (`convergeManagedTmuxAgent` in `src/boot/install.ts`): it restarts every session's tmux pane, and the daemon heals them back. A loaded job that matches the rendered plist on disk is restarted with `launchctl kickstart -k`; a changed or drifted definition is replaced with `bootout + bootstrap`. A refused kickstart fails the command, because waiting for "a" tmux server would find the old one and report a restart that did not happen. Without the flag, a reinstalled bundle under a running tmux agent prints that the agent still runs the previous launcher and names this command.
   - Note on macOS Background Task Management cache: for pre-existing LaunchAgent entries whose `Executable Path` did not change, `backgroundtaskmanagementd` may retain the previously cached `Parent Identifier` across `bootout + bootstrap` until an operator resets the BTM database (`sudo sfltool resetbtm`) or registers a fresh agent label.
   - `stitchmux doctor` inspects `stitchmux.app` signature validity and `CFBundleDisplayName`, verifies `AssociatedBundleIdentifiers`, `ProcessType`, and loaded-vs-disk parity (`ProgramArguments` and `spawn type`) on both `com.stitchmux.daemon.plist` and `com.stitchmux.tmux.plist`, and checks that the running tmux server's responsible PID resolves to `stitchmux.app`.
   - Linux (`systemd`) is completely unaffected.
