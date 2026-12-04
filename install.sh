#!/usr/bin/env bash
# Meet Assistant installer: run it from your clone of the repository.
#
#   ./install.sh [--channel stable|main] [meet-assistant install flags...]
#
# It installs the newest release tag (vX.Y.Z) of this clone, never the checkout you happen to be on:
#   1. checks the machine (macOS or Linux; git; not root; curl and unzip only to download Bun),
#   2. fetches the release tags (with your own git credentials, in this terminal),
#   3. puts Meet Assistant's own Bun in <data>/runtime (checksum-verified; your shell files are not touched; the
#      runtime/bun link the service uses is switched by the installer itself, once it has decided to install),
#   4. extracts the tag's prebuilt dist/ into <data>/versions/<version>,
#   5. runs that version's `meet-assistant install`, which asks a few questions and sets everything up.
# Running it again repairs an installation and keeps your answers. A version this machine blocked (you rolled back from
# it, or it did not start after an update: <data>/state/update.json) is skipped: the newest tag that is not blocked is
# installed, and when the newest tag is blocked the installed version is kept and repaired; `--allow-blocked` takes the
# newest tag anyway. `--channel main` builds the current source instead of a tag (development only). Every other flag
# goes to `meet-assistant install` (see --help).
#
# Bash 3.2 compatible (the macOS system bash).

set -euo pipefail

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'USAGE'
Usage: ./install.sh [--channel stable|main] [flags]

Installs (or repairs) Meet Assistant from this clone's newest release tag.

Common flags (passed to `meet-assistant install`):
  --yes                  do not ask; keep earlier answers and defaults
  --deepinfra-key KEY    speech-to-text key (https://deepinfra.com/dash/api_keys)
  --voyage-key KEY       search-by-meaning key (optional) | --no-voyage
  --ai claude|codex|none which AI CLI writes the call notes
  --language ru|en       the language most of your calls are in
  --no-service           do not install the background service
  --skip-chrome          skip the Chrome extension step
  --no-mcp               do not register the MCP server with Claude Code / Codex
  --allow-blocked        install the newest tag even if you rolled back from it (or it did not start)
  --port N, --extension-dir DIR, --secret-file FILE, --no-extension-key, --update-token TOKEN
Environment:
  MEET_ASSISTANT_HOME    data directory (default ~/.local/share/meet-assistant)
  MEET_ASSISTANT_BUN     use this Bun instead of downloading one (development, nix)
USAGE
}

pkg_hint() {
  if need apt-get; then printf 'sudo apt-get install -y %s' "$1"
  elif need dnf; then printf 'sudo dnf install -y %s' "$1"
  elif need pacman; then printf 'sudo pacman -S --needed %s' "$1"
  elif need zypper; then printf 'sudo zypper install -y %s' "$1"
  elif need apk; then printf 'sudo apk add %s' "$1"
  else printf 'install %s with your package manager' "$1"
  fi
}

[ "$(id -u)" != "0" ] || die "do not run the installer as root or with sudo: it installs into your own home"

REPO="$(cd "$(dirname "$0")" && pwd -P)"
CHANNEL=stable
ALLOW_BLOCKED=0
PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --channel) [ $# -ge 2 ] || die "--channel needs stable or main"; CHANNEL="$2"; shift 2 ;;
    --channel=*) CHANNEL="${1#--channel=}"; shift ;;
    --allow-blocked) ALLOW_BLOCKED=1; PASS+=("$1"); shift ;;
    -h|--help) usage; exit 0 ;;
    *) PASS+=("$1"); shift ;;
  esac
done
case "$CHANNEL" in stable|main) ;; *) die "--channel must be stable or main, not $CHANNEL" ;; esac

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in Darwin|Linux) ;; *) die "Meet Assistant runs on macOS and Linux, not $OS" ;; esac
case "$ARCH" in arm64|aarch64|x86_64|amd64) ;; *) die "unsupported processor: $ARCH" ;; esac

if ! need git; then
  if [ "$OS" = Darwin ]; then die "git is required: run \`xcode-select --install\`, then ./install.sh again"; fi
  die "git is required: $(pkg_hint git)"
fi
need tar || die "tar is required: $(pkg_hint tar)"

# The data root, exactly as the product resolves it (src/paths.ts).
if [ -n "${MEET_ASSISTANT_HOME:-}" ]; then
  DATA="$MEET_ASSISTANT_HOME"
elif [ -n "${XDG_DATA_HOME:-}" ] && [ "${XDG_DATA_HOME#/}" != "$XDG_DATA_HOME" ]; then
  DATA="$XDG_DATA_HOME/meet-assistant"
else
  DATA="$HOME/.local/share/meet-assistant"
fi
case "$DATA" in /*) ;; *) die "MEET_ASSISTANT_HOME must be an absolute path" ;; esac
umask 077
mkdir -p "$DATA/versions" "$DATA/runtime"

# ---- the release to install ------------------------------------------------------------------------------------------

mask() { sed -E 's#(://)[^/@]+@#\1***@#'; }

# The release selection below (version_sort, in_list, blocked_versions, pick_release) is tested function by function
# (test/lifecycle/install-sh.test.ts): each one starts at `name() {` and ends at a line that is `}` alone.
version_sort() {
  sort -t. -k1,1n -k2,2n -k3,3n
}

# Whether the word $1 is a line of the list $2 (no pipe: grep -q under pipefail can fail its writer).
in_list() {
  case "
$2
" in *"
$1
"*) return 0 ;; esac
  return 1
}

# The versions update.json ($1) blocks, one per line: rolled back from, or reverted because they did not start (boot.js
# and the updater write them). Plain text parsing, no jq: the file is the product's own JSON.
blocked_versions() {
  [ -f "$1" ] || return 0
  tr -d '\n\r' < "$1" | sed -n 's/.*"blocked"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | tr -d ' \t"' \
    | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' || true
}

# The release to install, printed as "<version> install" or "<version> repair": the newest of the tags $1 (sorted, one
# per line) that is not blocked ($2), or the newest tag with --allow-blocked ($4 = 1). When the newest tag is blocked
# and the installed version $3 is at least as new as the newest tag that is not, the installed version is kept and only
# repaired. Prints nothing when every tag is blocked and nothing is installed.
pick_release() {
  local tags="$1" blocked="$2" current="$3" allow="$4" latest="" target="" v
  for v in $tags; do
    latest="$v"
    if [ "$allow" = 1 ] || ! in_list "$v" "$blocked"; then target="$v"; fi
  done
  if [ "$target" != "$latest" ] && [ -n "$current" ]; then
    if [ -z "$target" ] || [ "$(printf '%s\n%s\n' "$current" "$target" | version_sort | tail -n 1)" = "$current" ]; then
      printf '%s repair\n' "$current"
      return 0
    fi
  fi
  if [ -n "$target" ]; then printf '%s install\n' "$target"; fi
  return 0
}

# The installed release (what `current` points to), when it is a complete X.Y.Z release; empty otherwise.
installed_release() {
  local v
  [ -L "$DATA/current" ] || return 0
  v="$(basename "$(readlink "$DATA/current")")"
  case "$v" in ""|*[!0-9.]*) return 0 ;; esac
  if [ -f "$DATA/versions/$v/meet-assistant.js" ] && [ -f "$DATA/versions/$v/release.json" ]; then printf '%s\n' "$v"; fi
  return 0
}

if git -C "$REPO" remote get-url origin >/dev/null 2>&1; then
  say "Fetching release tags from $(git -C "$REPO" remote get-url origin | mask) ..."
  git -C "$REPO" fetch --force --tags origin || say "warning: could not fetch the tags (offline?); using the ones this clone has"
fi

if [ "$CHANNEL" = main ]; then
  PKG_VERSION="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO/package.json" | head -n 1)"
  [ -n "$PKG_VERSION" ] || die "$REPO/package.json has no version"
  COMMIT="$(git -C "$REPO" rev-parse HEAD)"
  VERSION="$PKG_VERSION-main.$(git -C "$REPO" rev-parse --short=7 HEAD)"
  REF=master
  BUN_VERSION="$(sed -n 's/.*"bun"[[:space:]]*:[[:space:]]*"[^0-9]*\([0-9][0-9.]*\)".*/\1/p' "$REPO/package.json" | head -n 1)"
else
  TAGS="$(git -C "$REPO" tag -l 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sed 's/^v//' | version_sort || true)"
  LATEST="$(printf '%s\n' "$TAGS" | tail -n 1)"
  [ -n "$LATEST" ] || die "this clone has no release tag (vX.Y.Z). Fetch them (git fetch --tags) or, for development, use ./install.sh --channel main"
  BLOCKED="$(blocked_versions "$DATA/state/update.json")"
  PICK="$(pick_release "$TAGS" "$BLOCKED" "$(installed_release)" "$ALLOW_BLOCKED")"
  [ -n "$PICK" ] || die "every release tag of this clone is blocked on this machine (you rolled back from it, or it did not start); ./install.sh --allow-blocked installs $LATEST anyway"
  VERSION="${PICK% *}"
  MODE="${PICK#* }"
  if [ "$ALLOW_BLOCKED" != 1 ] && in_list "$LATEST" "$BLOCKED"; then
    say "Meet Assistant $LATEST is blocked on this machine: you rolled back from it, or it did not start after an update."
    say "It is not installed without asking: ./install.sh --allow-blocked installs it anyway."
  fi
  REF="v$VERSION"
  if [ "$MODE" = repair ]; then
    # The installed release, already unpacked: its tag may even be missing from this clone.
    COMMIT=""
    BUN_VERSION="$(sed -n 's/.*"bun"[[:space:]]*:[[:space:]]*"\([0-9][0-9.]*\)".*/\1/p' "$DATA/versions/$VERSION/release.json" | head -n 1)"
  else
    git -C "$REPO" cat-file -e "$REF:dist/meet-assistant.js" 2>/dev/null || die "$REF carries no dist/: it was not made with \`bun run release\`"
    COMMIT="$(git -C "$REPO" rev-parse "$REF^{commit}")"
    BUN_VERSION="$(git -C "$REPO" show "$REF:dist/release.json" | sed -n 's/.*"bun"[[:space:]]*:[[:space:]]*"\([0-9][0-9.]*\)".*/\1/p' | head -n 1)"
  fi
fi
[ -n "$BUN_VERSION" ] || die "cannot tell which Bun version $VERSION needs"
if [ "${MODE:-install}" = repair ]; then say "Keeping the installed Meet Assistant $VERSION in $DATA (repair only)"
else say "Installing Meet Assistant $VERSION into $DATA"
fi

# ---- Bun ---------------------------------------------------------------------------------------------------------------

# musl's ldd exits non-zero for --version: capture its output first (a pipe under pipefail would report ldd's status).
is_musl() {
  [ -f /etc/alpine-release ] && return 0
  case "$(ldd --version 2>&1 || true)" in *[Mm]usl*) return 0 ;; esac
  return 1
}

bun_target() {
  case "$OS $ARCH" in
    "Darwin arm64") echo darwin-aarch64 ;;
    "Darwin x86_64")
      if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then echo darwin-aarch64
      elif sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -q AVX2; then echo darwin-x64
      else echo darwin-x64-baseline
      fi ;;
    "Linux aarch64"|"Linux arm64") if is_musl; then echo linux-aarch64-musl; else echo linux-aarch64; fi ;;
    *)
      t=linux-x64
      if is_musl; then t=linux-x64-musl; fi
      if ! grep -q avx2 /proc/cpuinfo 2>/dev/null; then t="$t-baseline"; fi
      echo "$t" ;;
  esac
}

sha256() {
  if need sha256sum; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'
  fi
}

install_bun() {
  local v="$1" dir="$DATA/runtime/bun-$1" target base tmp expected actual
  if [ -x "$dir/bin/bun" ] && [ "$("$dir/bin/bun" --version 2>/dev/null || true)" = "$v" ]; then return 0; fi
  need curl || die "curl is required to download Bun: $(pkg_hint curl)"
  need unzip || die "unzip is required to unpack Bun: $(pkg_hint unzip)"
  target="$(bun_target)"
  base="${MEET_ASSISTANT_BUN_MIRROR:-https://github.com/oven-sh/bun/releases/download}"
  tmp="$DATA/runtime/.download-$$"
  rm -rf "$tmp"
  mkdir -p "$tmp/unpacked" "$tmp/final/bin"
  say "Downloading Bun $v ($target) ..."
  curl -fsSL --retry 3 -o "$tmp/bun.zip" "$base/bun-v$v/bun-$target.zip" || die "could not download Bun $v"
  curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$base/bun-v$v/SHASUMS256.txt" || die "could not download Bun's checksums"
  expected="$(awk -v f="bun-$target.zip" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHASUMS256.txt" | head -n 1)"
  actual="$(sha256 "$tmp/bun.zip")"
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || die "Bun $v download does not match its checksum"
  unzip -q -o "$tmp/bun.zip" -d "$tmp/unpacked"
  mv "$tmp/unpacked/bun-$target/bun" "$tmp/final/bin/bun"
  chmod 755 "$tmp/final/bin/bun"
  [ "$("$tmp/final/bin/bun" --version 2>/dev/null || true)" = "$v" ] || die "the downloaded Bun does not run on this machine ($target)"
  rm -rf "$dir"
  mv "$tmp/final" "$dir"
  rm -rf "$tmp"
}

# The concrete Bun this run uses. runtime/bun (what the service and the shim run) is not touched here: the installer
# repoints it only after it has decided to install this version (not for a refused downgrade or a declined restart).
if [ -n "${MEET_ASSISTANT_BUN:-}" ]; then
  case "$MEET_ASSISTANT_BUN" in /*) ;; *) die "MEET_ASSISTANT_BUN must be an absolute path" ;; esac
  [ -x "$MEET_ASSISTANT_BUN" ] || die "MEET_ASSISTANT_BUN=$MEET_ASSISTANT_BUN is not an executable"
  BUN_EXEC="$MEET_ASSISTANT_BUN"
else
  install_bun "$BUN_VERSION"
  BUN_EXEC="$DATA/runtime/bun-$BUN_VERSION/bin/bun"
fi

# ---- the release files -------------------------------------------------------------------------------------------------

VDIR="$DATA/versions/$VERSION"
if [ -f "$VDIR/meet-assistant.js" ] && [ -f "$VDIR/release.json" ] && [ "$CHANNEL" = stable ]; then
  say "$VERSION is already unpacked."
else
  rm -rf "$VDIR.partial"
  if [ "$CHANNEL" = main ]; then
    say "Building $VERSION from $REPO (development channel) ..."
    (cd "$REPO" && "$BUN_EXEC" install --frozen-lockfile && "$BUN_EXEC" scripts/release.ts --no-commit "$VERSION" --out "$VDIR.partial")
  else
    mkdir -p "$VDIR.partial"
    # BSD tar can finish before git writes the final padding and make pipefail reject a complete release.
    archive="$VDIR.partial/.install-dist.tar"
    git -C "$REPO" archive --format=tar --output="$archive" "$REF" dist
    tar -x -f "$archive" -C "$VDIR.partial" --strip-components 1
    rm "$archive"
  fi
  [ -f "$VDIR.partial/meet-assistant.js" ] || die "$REF did not yield a release (no meet-assistant.js)"
  printf '{"channel":"%s","ref":"%s","commit":"%s"}\n' "$CHANNEL" "$REF" "$COMMIT" > "$VDIR.partial/source.json"
  rm -rf "$VDIR"
  mv "$VDIR.partial" "$VDIR"
fi

exec "$BUN_EXEC" "$VDIR/meet-assistant.js" install --source "$REPO" --channel "$CHANNEL" ${PASS[@]+"${PASS[@]}"}
