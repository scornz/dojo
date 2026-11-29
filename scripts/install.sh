#!/bin/sh
set -eu
version='@VERSION@'
repository="${DOJO_RELEASE_REPOSITORY:-@REPOSITORY@}"
case "$version" in @*) echo 'Download install.sh from a published Dojo GitHub release.' >&2; exit 1 ;; esac
[ "${DOJO_INSTALL_VERSION:-$version}" = "$version" ] || { echo 'Download the installer from the requested version tag.' >&2; exit 1; }
from_dir=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-dir) [ "$#" -ge 2 ] && [ -n "$2" ] || exit 2
      from_dir="$(CDPATH= cd -P -- "$2" && pwd)" || exit 1
      [ -f "$from_dir/manifest.json" ] || { echo 'The selected bundle has no manifest.json.' >&2; exit 1; }
      shift 2 ;;
    --manual-daemon) export DOJO_DAEMON_MODE=manual; shift ;;
    *) echo 'Usage: sh install.sh [--from-dir DIRECTORY] [--manual-daemon]' >&2; exit 2 ;;
  esac
done
if [ -z "$from_dir" ]; then
  printf '%s\n' "$repository" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9._-]*$' || { echo 'DOJO_RELEASE_REPOSITORY must be a GitHub owner/repository.' >&2; exit 1; }
fi
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target='darwin-arm64'; digest='@DARWIN_ARM64_SHA256@'; size='@DARWIN_ARM64_SIZE@' ;;
  Darwin-x86_64) target='darwin-x64'; digest='@DARWIN_X64_SHA256@'; size='@DARWIN_X64_SIZE@' ;;
  Linux-aarch64|Linux-arm64) target='linux-arm64'; digest='@LINUX_ARM64_SHA256@'; size='@LINUX_ARM64_SIZE@' ;;
  Linux-x86_64) target='linux-x64'; digest='@LINUX_X64_SHA256@'; size='@LINUX_X64_SIZE@' ;;
  *) echo 'Dojo supports macOS and Linux on arm64 and x86_64.' >&2; exit 1 ;;
esac
# macOS does not ship GNU timeout. Keep the timer pipes separate from probe output.
bounded() (
  seconds=$1
  shift
  "$@" & child=$!
  (
    trap 'kill "${alarm:-}" 2>/dev/null || :; exit 0' TERM
    sleep "$seconds" & alarm=$!
    wait "$alarm"
    kill -KILL "$child" 2>/dev/null || :
  ) </dev/null >/dev/null 2>&1 & timer=$!
  trap 'kill "$child" "$timer" 2>/dev/null || :; exit 1' HUP INT TERM
  status=0
  wait "$child" || status=$?
  kill "$timer" 2>/dev/null || :
  wait "$timer" 2>/dev/null || :
  exit "$status"
)
: "${HOME:?HOME must identify the installing user}"
bin="$HOME/.local/bin"
mkdir -p "$bin"
downloads="$(mktemp -d "$bin/.dojo-bootstrap.XXXXXX")"
trap 'rm -rf "$downloads"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
if [ -n "$from_dir" ]; then
  cp "$from_dir/dojo-$target" "$downloads/dojo-$target"
elif ! command -v gh >/dev/null 2>&1 || ! GH_HOST=github.com GH_PROMPT_DISABLED=1 bounded 120 gh release download "v$version" --repo "$repository" --pattern "dojo-$target" --dir "$downloads" 2>/dev/null; then
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location --max-redirs 5 --max-time 120 --output "$downloads/dojo-$target" "https://github.com/$repository/releases/download/v$version/dojo-$target"
fi
tmp="$downloads/dojo-$target"
[ "$(wc -c < "$tmp" | tr -d ' ')" = "$size" ] || { echo 'Dojo size verification failed.' >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp" | cut -d ' ' -f 1)"; else actual="$(shasum -a 256 "$tmp" | cut -d ' ' -f 1)"; fi
[ "$actual" = "$digest" ] || { echo 'Dojo SHA-256 verification failed.' >&2; exit 1; }
chmod 755 "$tmp"
reported="$(DOJO_NO_UPDATE=1 bounded 15 "$tmp" version)" && [ "$reported" = "$version" ] || { echo 'Dojo launch verification failed.' >&2; exit 1; }
identity="$(DOJO_NO_UPDATE=1 bounded 15 "$tmp" --json version)" || exit 1
case "$identity" in '{"product":"dojo","version":"'"$version"'"'*) ;; *) echo 'The candidate does not identify this Dojo product.' >&2; exit 1 ;; esac
if [ -n "$from_dir" ]; then
  DOJO_NO_UPDATE=1 bounded 180 "$tmp" bootstrap-install --manifest "$from_dir/manifest.json" --remember-bundle
else
  bounded 180 "$tmp" bootstrap-install
fi
case ":$PATH:" in *":$bin:"*) ;; *) echo "Add $bin to your PATH to run dojo." >&2 ;; esac
