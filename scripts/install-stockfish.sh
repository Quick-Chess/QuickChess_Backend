#!/usr/bin/env bash
# Installs the pinned Stockfish release for this server's CPU (GitHub issue #63).
#
#   sudo bash scripts/install-stockfish.sh            # installs into /opt/stockfish/<version>
#   bash scripts/install-stockfish.sh --prefix DIR    # anywhere you can write (CI, a laptop)
#
# Prints the engine's full path on its last line: put it in .env as STOCKFISH_PATH.
#
# What it does:
#   1. picks the official Linux build for this CPU (x86_64 or aarch64);
#   2. downloads it from the Stockfish project's GitHub release, and refuses it unless its
#      SHA-256 equals the value pinned below (nothing is installed then);
#   3. unpacks it, checks the engine answers the UCI handshake, and installs the whole folder
#      read-only into <prefix>/<version>/ (the previous version stays until you remove it);
#   4. run again with the same version: checks the installed engine and prints its path.
#
# Upgrading = a pull request that changes VERSION and both checksums (from the release page's
# asset list, "sha256:..."), then running this again on the server and pointing STOCKFISH_PATH
# at the new folder (docs/production-checklist.md#games-against-the-computer).
#
# Stockfish is free software under the GNU GPL v3 (THIRD_PARTY_NOTICES.md). It is installed
# unmodified and run as a separate program; we don't distribute it.
#
# Tests only (tests/scripts/install-stockfish.test.ts): --archive FILE uses a local file instead
# of downloading, and --sha256 HASH replaces the pinned checksum. Never use them on a server.
set -euo pipefail

VERSION=19
TAG="sf_${VERSION}"
# Official release assets and their SHA-256 (GitHub release ${TAG}).
X86_64_ASSET=stockfish-linux-x86-64-universal.tar.gz
X86_64_SHA256=9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f
ARM64_ASSET=stockfish-linux-arm64-universal.tar.gz
ARM64_SHA256=fe26cfd1d9db4c8af3d21e24d9ff34cacb31c1f940085a7583da11796f2bac01

PREFIX=/opt/stockfish
ARCHIVE=''
EXPECTED=''

fail() { echo "install-stockfish: $*" >&2; exit 1; }
log() { echo "install-stockfish: $*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="${2:?--prefix needs a folder}"; shift 2 ;;
    --archive) ARCHIVE="${2:?--archive needs a file}"; shift 2 ;;
    --sha256) EXPECTED="${2:?--sha256 needs a hash}"; shift 2 ;;
    -h | --help) sed -n '2,26p' "$0"; exit 0 ;;
    *) fail "unknown option: $1 (see --help)" ;;
  esac
done

for tool in curl tar sha256sum find mktemp timeout; do
  command -v "$tool" >/dev/null 2>&1 || fail "needs '$tool' (install it with dnf or apt)"
done

[ "$(uname -s)" = Linux ] || fail "Linux only (this is $(uname -s))"
case "$(uname -m)" in
  x86_64 | amd64) ASSET=$X86_64_ASSET; PINNED=$X86_64_SHA256 ;;
  aarch64 | arm64) ASSET=$ARM64_ASSET; PINNED=$ARM64_SHA256 ;;
  *) fail "no official Stockfish build for this CPU ($(uname -m))" ;;
esac
EXPECTED=${EXPECTED:-$PINNED}
TARGET="$PREFIX/$VERSION"

# The engine answers "uciok" to "uci" within a few seconds, or it isn't usable here.
answers_uci() {
  printf 'uci\nquit\n' | timeout 20 "$1" 2>/dev/null | grep -q '^uciok'
}

# The engine inside an unpacked release: a file named stockfish (any depth), else the one
# executable called stockfish-*. The universal build may carry several CPU-specific binaries
# next to its launcher; the launcher is the one named exactly "stockfish".
find_engine() {
  local found
  found=$(find "$1" -type f -name stockfish -perm -u+x | head -n 1)
  if [ -z "$found" ]; then
    found=$(find "$1" -type f -name 'stockfish*' -perm -u+x ! -name '*.nnue' | sort | head -n 1)
  fi
  [ -n "$found" ] || return 1
  echo "$found"
}

# Already installed: check it and print the path.
if [ -d "$TARGET" ]; then
  if ENGINE=$(find_engine "$TARGET") && answers_uci "$ENGINE"; then
    log "Stockfish $VERSION is already installed"
    echo "$ENGINE"
    exit 0
  fi
  fail "$TARGET exists but holds no working engine; remove it (sudo rm -rf '$TARGET') and run again"
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

if [ -n "$ARCHIVE" ]; then
  [ -f "$ARCHIVE" ] || fail "no file $ARCHIVE"
  cp "$ARCHIVE" "$WORK/$ASSET"
else
  URL="https://github.com/official-stockfish/Stockfish/releases/download/${TAG}/${ASSET}"
  log "downloading $URL"
  curl -fsSL --retry 3 -o "$WORK/$ASSET" "$URL" || fail "download failed: $URL"
fi

ACTUAL=$(sha256sum "$WORK/$ASSET" | cut -d' ' -f1)
if [ "$ACTUAL" != "$EXPECTED" ]; then
  fail "checksum mismatch for $ASSET: expected $EXPECTED, got $ACTUAL. Nothing was installed."
fi
log "checksum OK ($ACTUAL)"

mkdir -p "$WORK/unpacked"
tar -xzf "$WORK/$ASSET" -C "$WORK/unpacked" || fail "could not unpack $ASSET"
UNPACKED_ENGINE=$(find_engine "$WORK/unpacked") || fail "no stockfish program inside $ASSET"
answers_uci "$UNPACKED_ENGINE" || fail "the unpacked engine doesn't answer the UCI handshake on this machine"

# Install the whole release folder (the launcher may need what's next to it), read-only.
RELATIVE=${UNPACKED_ENGINE#"$WORK/unpacked/"}
mkdir -p "$PREFIX"
rm -rf "$TARGET.partial" # left by an interrupted run
cp -R "$WORK/unpacked" "$TARGET.partial"
chmod -R a+rX,go-w "$TARGET.partial"
mv "$TARGET.partial" "$TARGET"
chmod -R a-w "$TARGET"
ENGINE="$TARGET/$RELATIVE"
answers_uci "$ENGINE" || fail "the installed engine doesn't start: $ENGINE"

log "installed Stockfish $VERSION ($(uname -m)); set STOCKFISH_PATH to the line below"
echo "$ENGINE"
