#!/usr/bin/env bash
# StitchMux installer. The same command installs and updates:
#   curl -fsSL https://github.com/max-listov/stitchmux/releases/latest/download/install.sh | bash
#
# It finds Bun, or installs it, and starts the program below. The program checks the Ed25519
# signature of the release and the checksum of the bundle, and the bundle installs itself: at once
# or not at all, never over a newer version, one installation at a time. A running daemon is
# restarted; sessions keep running. `install.sh --help` lists the options.
#
# Built from scripts/installer/ by `bun scripts/release.ts --ci-assets`.
set -euo pipefail

stop() { printf '%s\n' "$2" >&2; exit "$1"; }

# One function called on the last line, so a download cut short runs nothing.
main() {
  local bun may_install=1 arg
  for arg in "$@"; do [ "$arg" != "--no-install-bun" ] || may_install=0; done
  bun="$(command -v bun 2>/dev/null || true)"
  if [ -z "$bun" ] && [ -x "${HOME}/.bun/bin/bun" ]; then bun="${HOME}/.bun/bin/bun"; fi
  if [ -z "$bun" ]; then
    [ "$may_install" = 1 ] || stop 2 "Bun is not on this machine, and --no-install-bun was given"
    printf 'stitchmux-install: installing Bun\n' >&2
    curl --proto '=https' --proto-redir '=https' -fsSL https://bun.sh/install | bash >&2 ||
      stop 3 "Bun could not be installed"
    bun="${HOME}/.bun/bin/bun"
    [ -x "$bun" ] || stop 1 "Bun was installed, but not to ${bun}"
  fi
  exec "$bun" --no-install - "$@" <<'__STITCHMUX_INSTALLER__'
@PROGRAM@
__STITCHMUX_INSTALLER__
}

main "$@"
