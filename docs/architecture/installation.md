---
title: Installation and releases
description: What a StitchMux release consists of, how install.sh, stitchmux update and the daemon install it, and how a machine is set up afterwards.
type: architecture
status: active
---

# Installation and releases

StitchMux is installed, updated and read by the contract every product of the Stitch family follows, so
one application can bring any of them. The contract is `stitchkit/products`; `stitchdevkit` seals a
release by it and proves an installer against it.

## The release

A GitHub Release, and equally a folder with the same files, is a release set:

| File | What it is |
|---|---|
| `manifest.json` | the product, its version, what it needs (`requires`: Bun and StitchWire) and every asset with its size and SHA-256 |
| `SHA256SUMS` | the checksum of every file, `manifest.json` and `install.sh` included |
| `SHA256SUMS.sig` | the Ed25519 signature over `SHA256SUMS` |
| `install.sh` | the installer |
| `stitchmux.js` | the bundle a machine runs |

The rest are packages for npm, the readers, and the sources of the macOS app.

`src/release/releaseSet.ts` reads a set and proves it: the signature, then the manifest against the
signed list, then the product and the version. Nothing is downloaded or run before that. The public
keys are in `src/product.ts`, compiled into the bundle and the installer.

There are two of them, and a signature by either is accepted. `RELEASE_KEY_ID` in
`src/release/trust.ts` names the one that signs; its private half is the CI secret
`STITCHMUX_RELEASE_SIGNING_KEY`. The private half of the other is kept apart from CI. When the
signing key is lost, put the spare into that secret, name it in `RELEASE_KEY_ID`, and add a new
spare to `src/product.ts` in the same release. A machine follows once it runs a release that already
trusts the spare; an older one is updated by hand with `install.sh`. A key that leaked is also removed
from `src/product.ts`.

## One way in

`install.sh`, `stitchmux update` and the daemon differ in where they are started from. All three read
a release with `readReleaseSet` and install it with `installBundle` (`src/release/installBundle.ts`):

1. One installation runs at a time; a second one is refused.
2. An older version is refused, except by `stitchmux update --force`.
3. The candidate has to load and name the expected version before anything is replaced.
4. The current bundle is kept as `stitchmux.js.bak` with its digest, and the new one takes its place by
   a rename.
5. The new bundle writes the programs it carries and the `stitchmux` command.
6. A step that fails puts the previous bundle and its programs back.

A process killed between two steps leaves a working command, and the next run completes the rest.

`install.sh` is a short shell script that finds Bun, or installs it, and runs the program embedded in
it (`scripts/installer/main.ts`). That program proves the release and starts the new bundle's `_install`,
which does the steps above and restarts a running daemon. Sessions outlive the restart.

| Exit code | Meaning |
|---|---|
| 0 | done; also when there was nothing to do |
| 1 | an error |
| 2 | refused by a rule: an older version, another installation, no Bun with `--no-install-bun` |
| 3 | the release did not arrive or did not verify |

With `--json` the last line of stdout is `{tool, action, fromVersion, toVersion}`, where `action` is
`installed`, `updated` or `noop`. The last line of stderr is the reason of a failure.

## Setting a machine up

Installation asks nothing and needs no name. `stitchmux install [name]` does the rest: it writes
`machine.json` with the name, by default the host's own, follows the published releases, starts the
daemon, and brings StitchWire when the machine has none (`src/release/stitchwire.ts`). An installed
StitchWire is left at its version. When it cannot be brought, the command says why and goes on: a
machine that is alone needs none, and a new StitchWire connects to nothing before `stitchwire enroll`.

The command is `~/.local/bin/stitchmux`. Where that folder is not on `PATH`, `stitchmux install` ends with
the line for the person's own shell that puts it there (`src/boot/shellPath.ts`); StitchMux does not
write into the files of a shell.

| Who installs it | What keeps the daemon | When it starts |
|---|---|---|
| anyone on macOS | launchd, `~/Library/LaunchAgents` | at login |
| root on Linux | the systemd of the machine, `/etc/systemd/system` | with the machine |
| another user on Linux | their own systemd, `~/.config/systemd/user` | with the machine |

A user's own systemd ends at their last logout, and everything it keeps ends with it. So
`stitchmux install` allows it to stay (`loginctl enable-linger`), which a user may do for themselves; on a
machine that refuses, it names the command for an administrator and the daemon runs while the user is
logged in. `stitchmux uninstall` leaves it allowed, because something else may rely on it. Which systemd
is asked is decided in one place, `src/boot/systemd.ts`.

A machine on 0.110 or older reads a file releases no longer carry. Run `install.sh` on it once; its
`machine.json` stays as it is, because a release is read by the files beside the address it names.

## What an application reads

`@stitchmux/client/product` exports `product`: the id, the repository, the command and the public keys.
It loads in a browser. `stitchmux status --brief --json` answers with one line and exit code 0 in every
state: `tool`, `version`, `daemonVersion`, `configured`, `daemonState` (`running`, `stopped`,
`unconfigured`), `update`, and beside them `rcPrefix`, `tmuxFound`, `claudeFound` and `problem`, which
says why a configuration did not load.

## Proof

`bun run installer:prove` builds a release and an older one from this tree and lets DevKit run the
installer in clean home folders: a first installation, an update, a repeat, an older version, damaged
files, a foreign signature, a killed run, two at once. A clean home has no `machine.json`, so no service
is touched. CI runs it for every release.
