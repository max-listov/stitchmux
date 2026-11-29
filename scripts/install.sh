#!/usr/bin/env bash
# stitchmux client bootstrap AND repair — one command, safe on any machine in any state:
#   curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh | bash
#
# Converges this machine onto the requested (or latest) signed release: verifies the Ed25519
# signature of release.json via Bun's node:crypto before downloading the bundle, checks sha256,
# writes the `stitchmux` PATH shim atomically with rollback on signal/error, and registers the
# boot unit. Every step writes only what differs, so on a healthy machine nothing is rewritten
# and nothing is restarted.
#
# Orchestrator flags:
#   --version <X.Y.Z>     Pin exact release version (default: latest)
#   --pubkey <file>       Ed25519 SPKI PEM (or 32-byte base64) public key file for verification
#   --no-install-bun      Refuse (exit 2) if bun is missing instead of auto-installing it
#   --rc-prefix <slug>    Machine identity slug for a new host (refuses conflict with machine.json)
#   --json                Emit one final JSON result line on stdout (logs go to stderr)
#
# Exit codes: 0 ok/noop · 1 error · 2 usage/refusal · 3 network/signature/checksum failure.
set -euo pipefail

REPO="${STITCHMUX_REPO:-max-listov/stitchmux}"
DEFAULT_RELEASE_KEY_ID="stitchmux-2026-11"
DEFAULT_RELEASE_PUBKEY_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA+gAgiNI/IuwkchEFCcyvQQf8RnNUWccBUyIebaJEu9E=
-----END PUBLIC KEY-----'

PIN_VERSION=""
PUBKEY_FILE=""
NO_INSTALL_BUN=0
FLAG_RC_PREFIX=""
JSON_OUT=0

die_code() { # $1=code $2=message
  local code="$1"
  local msg="$2"
  printf '\033[31mstitchmux-install: %s\033[0m\n' "$msg" >&2
  exit "$code"
}
die() { die_code 1 "$1"; }
refuse() { die_code 2 "$1"; }
fail_net() { die_code 3 "$1"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || refuse "--version requires a value (X.Y.Z)"
      PIN_VERSION="$2"
      shift 2
      ;;
    --pubkey)
      [ "$#" -ge 2 ] || refuse "--pubkey requires a file path"
      PUBKEY_FILE="$2"
      shift 2
      ;;
    --no-install-bun)
      NO_INSTALL_BUN=1
      shift
      ;;
    --rc-prefix)
      [ "$#" -ge 2 ] || refuse "--rc-prefix requires a slug"
      FLAG_RC_PREFIX="$2"
      shift 2
      ;;
    --json)
      JSON_OUT=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [--version <X.Y.Z>] [--pubkey <file>] [--no-install-bun] [--rc-prefix <slug>] [--json]
EOF
      exit 0
      ;;
    *)
      refuse "unknown flag: $1"
      ;;
  esac
done

if [ -n "$PIN_VERSION" ] && ! printf '%s' "$PIN_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$'; then
  refuse "invalid --version '${PIN_VERSION}' (expected semver X.Y.Z)"
fi
if [ -n "$PUBKEY_FILE" ] && [ ! -r "$PUBKEY_FILE" ]; then
  refuse "--pubkey file is unreadable: ${PUBKEY_FILE}"
fi

if [ -n "${STITCHMUX_RELEASE_BASE_URL:-}" ]; then
  if [ "${STITCHMUX_ALLOW_LOCAL_URL:-0}" != "1" ] && ! printf '%s' "${STITCHMUX_RELEASE_BASE_URL}" | grep -Eq '^https://'; then
    refuse "STITCHMUX_RELEASE_BASE_URL must use https://"
  fi
  BASE="${STITCHMUX_RELEASE_BASE_URL%/}"
elif [ -n "$PIN_VERSION" ]; then
  BASE="https://github.com/${REPO}/releases/download/v${PIN_VERSION}"
else
  BASE="https://github.com/${REPO}/releases/latest/download"
fi
MANIFEST_URL="${BASE}/release.json"
BUNDLE_URL="${BASE}/stitchmux.js"

CONFIG="${STITCHMUX_CONFIG:-${HOME}/.config/stitchmux/machine.json}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/stitchmux"
APP_DIR="${DATA_DIR}/app"
BIN_DIR="${HOME}/.local/bin"
SHIM="${BIN_DIR}/stitchmux"

WARNINGS_FILE=""
say() {
  if [ "$JSON_OUT" = "1" ]; then printf 'stitchmux-install: %s\n' "$1" >&2
  else printf '\033[36mstitchmux-install:\033[0m %s\n' "$1"; fi
}
warn() {
  if [ -n "$WARNINGS_FILE" ]; then printf '%s\n' "$1" >> "$WARNINGS_FILE"; fi
  if [ "$JSON_OUT" = "1" ]; then printf 'stitchmux-install: WARN %s\n' "$1" >&2
  else printf '\033[33mstitchmux-install:\033[0m %s\n' "$1"; fi
}

json_field() { # $1=file $2=key
  [ -f "$1" ] || return 0
  grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$1" | head -1 | sed -E "s/.*\"$2\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\1/"
}

fetch_url() { # $1=url $2=dest
  local url="$1"
  local dest="$2"
  if printf '%s' "$url" | grep -Eq '^https://'; then
    curl --proto '=https' --proto-redir '=https' -fsSL "$url" -o "$dest" || fail_net "cannot fetch ${url}"
  elif [ "${STITCHMUX_ALLOW_LOCAL_URL:-0}" = "1" ]; then
    curl -fsSL "$url" -o "$dest" || fail_net "cannot fetch ${url}"
  else
    fail_net "refusing non-https URL: ${url}"
  fi
}

CHANGED=0
note_change() { CHANGED=1; say "$1"; }

# ── temp workspace & atomic rollback on error/signal ─────────────────────────
TMP="$(mktemp -d)"
WARNINGS_FILE="${TMP}/warnings.txt"
: > "$WARNINGS_FILE"
BACKUP_BUNDLE="${TMP}/backup.stitchmux.js"
BACKUP_SHIM="${TMP}/backup.stitchmux.shim"
HAD_BUNDLE=0
HAD_SHIM=0
APPLIED_BUNDLE=0
APPLIED_SHIM=0
COMMITTED=0

rollback() {
  local rc=$?
  if [ "$COMMITTED" = "0" ]; then
    if [ "$APPLIED_BUNDLE" = "1" ]; then
      if [ "$HAD_BUNDLE" = "1" ] && [ -f "$BACKUP_BUNDLE" ]; then
        mv -f "$BACKUP_BUNDLE" "${APP_DIR}/stitchmux.js" 2>/dev/null || true
      else
        rm -f "${APP_DIR}/stitchmux.js" 2>/dev/null || true
      fi
    fi
    if [ "$APPLIED_SHIM" = "1" ]; then
      if [ "$HAD_SHIM" = "1" ] && [ -f "$BACKUP_SHIM" ]; then
        mv -f "$BACKUP_SHIM" "$SHIM" 2>/dev/null || true
      else
        rm -f "$SHIM" 2>/dev/null || true
      fi
    fi
  fi
  rm -rf "$TMP" 2>/dev/null || true
  exit "$rc"
}
trap 'rollback' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── identity: discovered, not assigned ───────────────────────────────────────
REQUESTED_PREFIX="${FLAG_RC_PREFIX:-${STITCHMUX_RC_PREFIX:-}}"
if [ -n "$FLAG_RC_PREFIX" ] && [ -n "${STITCHMUX_RC_PREFIX:-}" ] && [ "$FLAG_RC_PREFIX" != "${STITCHMUX_RC_PREFIX}" ]; then
  refuse "--rc-prefix '${FLAG_RC_PREFIX}' conflicts with STITCHMUX_RC_PREFIX='${STITCHMUX_RC_PREFIX}'"
fi
if [ -n "$REQUESTED_PREFIX" ] && ! printf '%s' "$REQUESTED_PREFIX" | grep -Eq '^[a-z0-9][a-z0-9-]{0,31}$'; then
  refuse "invalid rc-prefix slug '${REQUESTED_PREFIX}' (expected ^[a-z0-9][a-z0-9-]{0,31}$)"
fi

EXISTING_PREFIX="$(json_field "$CONFIG" rcPrefix || true)"
CONFIGURED=0
if [ -n "$EXISTING_PREFIX" ]; then
  CONFIGURED=1
  RC_PREFIX="$EXISTING_PREFIX"
  if [ -n "$REQUESTED_PREFIX" ] && [ "$REQUESTED_PREFIX" != "$EXISTING_PREFIX" ]; then
    refuse "this machine is already '${EXISTING_PREFIX}' (${CONFIG}); refusing to rename it to '${REQUESTED_PREFIX}'. Renaming changes every session's Remote Control name — edit machine.json deliberately if that is what you want."
  fi
  say "identity: ${RC_PREFIX} (from ${CONFIG})"
elif [ -n "$REQUESTED_PREFIX" ]; then
  RC_PREFIX="$REQUESTED_PREFIX"
  say "identity: ${RC_PREFIX} (new machine)"
elif [ "$JSON_OUT" = "1" ] || [ "$NO_INSTALL_BUN" = "1" ] || [ ! -t 0 ]; then
  refuse "new machine requires explicit --rc-prefix <slug> (or STITCHMUX_RC_PREFIX) in non-interactive/orchestrator mode; refusing silent fallback to 'local'"
else
  RC_PREFIX="local"
  say "identity: ${RC_PREFIX} (new machine)"
fi

# ── bun ──────────────────────────────────────────────────────────────────────
BUN="$(command -v bun || true)"
if [ -z "$BUN" ] && [ -x "${HOME}/.bun/bin/bun" ]; then BUN="${HOME}/.bun/bin/bun"; fi
if [ -z "$BUN" ]; then
  if [ "$NO_INSTALL_BUN" = "1" ]; then
    refuse "bun not found and --no-install-bun was specified"
  fi
  say "bun not found — installing…"
  curl --proto '=https' --proto-redir '=https' -fsSL https://bun.sh/install | bash >/dev/null 2>&1 || die "bun install failed"
  BUN="${HOME}/.bun/bin/bun"
  [ -x "$BUN" ] || die "bun installed but not at ${BUN}"
  note_change "bun installed"
fi
say "bun: ${BUN}"

# Record previous installed version (if any) before replacing bundle
PREVIOUS_VERSION=""
if [ -f "${APP_DIR}/stitchmux.js" ]; then
  HAD_BUNDLE=1
  cp -p "${APP_DIR}/stitchmux.js" "$BACKUP_BUNDLE"
  PREVIOUS_VERSION="$("$BUN" --no-install "${APP_DIR}/stitchmux.js" version 2>/dev/null | awk '{print $2}' | head -1 || true)"
fi
if [ -f "$SHIM" ]; then
  HAD_SHIM=1
  cp -p "$SHIM" "$BACKUP_SHIM"
fi

# ── manifest + Ed25519 signature verification (before downloading bundle) ────
say "fetching manifest…"
fetch_url "$MANIFEST_URL" "${TMP}/release.json"

PUBKEY_PATH="${TMP}/release-pubkey.pem"
if [ -n "$PUBKEY_FILE" ]; then
  cp "$PUBKEY_FILE" "$PUBKEY_PATH"
else
  printf '%s\n' "$DEFAULT_RELEASE_PUBKEY_PEM" > "$PUBKEY_PATH"
fi

VERIFY_OUT="$("$BUN" --no-install -e '
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const manifestPath = process.argv[1];
const pubkeyPath = process.argv[2];
const pinVersion = process.argv[3] || "";
const expectedKeyId = process.argv[4] || "";

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function loadPubkey(material) {
  const trimmed = material.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  const raw = Buffer.from(trimmed, "base64");
  if (raw.length !== 32) throw new Error("invalid Ed25519 public key length");
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return createPublicKey({ key: spki, format: "der", type: "spki" });
}

const doc = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!doc || typeof doc !== "object") throw new Error("manifest is not an object");
if (doc.name !== "stitchmux") throw new Error(`unexpected manifest name: ${doc.name}`);
if (typeof doc.version !== "string" || !doc.version) throw new Error("manifest missing version");
if (pinVersion && doc.version !== pinVersion) {
  throw new Error(`version mismatch: expected ${pinVersion}, got ${doc.version}`);
}
if (!Array.isArray(doc.assets) || doc.assets.length === 0) throw new Error("manifest missing assets");
const sig = doc.signature;
if (!sig || sig.algorithm !== "ed25519" || typeof sig.keyId !== "string" || typeof sig.signature !== "string") {
  throw new Error("manifest missing Ed25519 signature");
}
if (expectedKeyId && sig.keyId !== expectedKeyId) {
  throw new Error(`untrusted signature keyId: ${sig.keyId} (expected ${expectedKeyId})`);
}

const payload = canonicalJson({
  name: doc.name,
  version: doc.version,
  commit: doc.commit,
  builtAt: doc.builtAt,
  assets: doc.assets.map((a) => ({
    platform: a.platform,
    arch: a.arch,
    compression: a.compression,
    size: a.size,
    sha256: a.sha256,
  })),
});
const pub = loadPubkey(readFileSync(pubkeyPath, "utf8"));
const ok = verify(null, Buffer.from(payload, "utf8"), pub, Buffer.from(sig.signature, "base64"));
if (!ok) throw new Error("Ed25519 signature verification failed");

const bundleAsset = doc.assets.find((a) => a.platform !== "installer");
const wantSha = bundleAsset?.sha256 || doc.sha256;
if (typeof wantSha !== "string" || !/^[0-9a-f]{64}$/.test(wantSha)) {
  throw new Error("manifest missing valid sha256");
}
if (doc.sha256 && doc.sha256 !== wantSha) {
  throw new Error("manifest flat sha256 disagrees with signed asset sha256");
}
console.log(`${doc.version}\t${wantSha}`);
' "${TMP}/release.json" "$PUBKEY_PATH" "$PIN_VERSION" "$([ -n "$PUBKEY_FILE" ] && printf '' || printf '%s' "$DEFAULT_RELEASE_KEY_ID")")" || fail_net "manifest signature verification failed"

VERSION="$(printf '%s' "$VERIFY_OUT" | cut -f1)"
WANT_SHA="$(printf '%s' "$VERIFY_OUT" | cut -f2)"
[ -n "$WANT_SHA" ] || fail_net "manifest has no verified sha256"
say "verified release: ${VERSION} (ed25519 ok)"

sha_of() { # $1=file → sha256 or empty
  [ -f "$1" ] || return 0
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# ── bundle: fetch only when what is on disk is not already the wanted bytes ──
HAVE_SHA="$(sha_of "${APP_DIR}/stitchmux.js" || true)"
if [ "$HAVE_SHA" = "$WANT_SHA" ]; then
  say "bundle: already ${VERSION} (unchanged)"
else
  say "downloading bundle…"
  fetch_url "$BUNDLE_URL" "${TMP}/stitchmux.js"
  GOT="$(sha_of "${TMP}/stitchmux.js")"
  [ "$GOT" = "$WANT_SHA" ] || fail_net "checksum mismatch — expected ${WANT_SHA}, got ${GOT}. ABORTED"
  mkdir -p "$APP_DIR"
  mv "${TMP}/stitchmux.js" "${APP_DIR}/stitchmux.js"
  APPLIED_BUNDLE=1
  note_change "bundle installed: ${APP_DIR}/stitchmux.js (ed25519 + sha256 verified)"
fi

# Required embedded programs must exist before the shim exposes their routes.
ARTIFACT_STATUS="$(STITCHMUX_DATA_DIR="$DATA_DIR" "$BUN" "${APP_DIR}/stitchmux.js" install --artifacts-only)"
case "$ARTIFACT_STATUS" in
  written) note_change "embedded programs installed (routed programs, native backend)" ;;
  current) say "embedded programs: already correct (unchanged)" ;;
  *) die "unexpected artifact installation result: ${ARTIFACT_STATUS}" ;;
esac

# ── shim ─────────────────────────────────────────────────────────────────────
# Kept byte-identical to `shimContents()` in the source; `test/shim-writers-agree.test.ts` compares them.
WANT_SHIM="$(printf '#!/bin/sh\nif [ "$1" = "status-line" ]; then\n  exec "%s" "%s/status-line.js" "$@"\nfi\nif [ "$1" = "_peer-read" ]; then\n  exec "%s" "%s/peer-read.js" "$@"\nfi\nif [ "$1" = "control" ] && [ "$#" = "3" ] && [ "$2" = "external" ] && [ "$3" = "--json" ]; then\n  exec "%s" "%s/control-external.js" "$@"\nfi\nexec "%s" "%s/stitchmux.js" "$@"\n' "$BUN" "$APP_DIR" "$BUN" "$APP_DIR" "$BUN" "$APP_DIR" "$BUN" "$APP_DIR")"
if [ -f "$SHIM" ] && [ "$(cat "$SHIM")" = "$WANT_SHIM" ]; then
  say "shim: already correct (unchanged)"
else
  mkdir -p "$BIN_DIR"
  NEXT_SHIM="${TMP}/stitchmux"
  printf '%s\n' "$WANT_SHIM" > "$NEXT_SHIM"
  chmod +x "$NEXT_SHIM"
  mv "$NEXT_SHIM" "$SHIM"
  APPLIED_SHIM=1
  note_change "shim written: ${SHIM}"
fi
case ":${PATH}:" in *":${BIN_DIR}:"*) ;; *) warn "add ${BIN_DIR} to PATH (not currently on it)";; esac

# ── boot unit: register when absent, or when it launches the wrong path ──────
if [ "${STITCHMUX_SKIP_BOOT_UNIT:-0}" = "1" ]; then
  say "boot unit: skipped by environment"
else
  BOOT_LABEL="$(json_field "$CONFIG" bootLabel || true)"
  UNIT_OK=0
  if [ -n "$BOOT_LABEL" ]; then
    if [ "$(uname -s)" = "Darwin" ]; then UNIT="${HOME}/Library/LaunchAgents/${BOOT_LABEL}.plist"
    else UNIT="/etc/systemd/system/${BOOT_LABEL}"; fi
    if [ -f "$UNIT" ] && grep -q "${APP_DIR}/stitchmux.js" "$UNIT" 2>/dev/null; then UNIT_OK=1; fi
  fi
  if [ "$UNIT_OK" = "1" ]; then
    say "boot unit: already launches ${APP_DIR}/stitchmux.js (unchanged)"
  else
    say "registering boot unit (rc-prefix=${RC_PREFIX})…"
    "$SHIM" install --rc-prefix "$RC_PREFIX" --release-url "$MANIFEST_URL"
    CONFIGURED=1
    note_change "boot unit registered"
  fi
fi

COMMITTED=1
if [ "$JSON_OUT" = "1" ]; then
  "$BUN" --no-install -e '
import { readFileSync } from "node:fs";
const [prev, installed, changed, path, configured, warnFile] = process.argv.slice(1);
const warnings = readFileSync(warnFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
console.log(JSON.stringify({
  tool: "stitchmux",
  previousVersion: prev || null,
  installedVersion: installed,
  changed: changed === "1",
  path,
  configured: configured === "1",
  warnings,
}));
' "$PREVIOUS_VERSION" "$VERSION" "$CHANGED" "$SHIM" "$CONFIGURED" "$WARNINGS_FILE"
elif [ "$CHANGED" = "0" ]; then
  say "nothing to do — this machine was already correct. Nothing was written, nothing restarted."
else
  say "done. 'stitchmux list' to see the fleet; the daemon self-updates from latest."
fi
