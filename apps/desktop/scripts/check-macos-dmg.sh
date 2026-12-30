#!/usr/bin/env bash
# Exercise a mounted-and-copied installer, not electron-builder's unpacked tree.
set -euo pipefail
if [[ $# -lt 2 || $# -gt 4 ]]; then
  echo 'Usage: check-macos-dmg.sh <DMG> <x64|arm64> [--require-notarized] [--coding-recovery]' >&2
  exit 2
fi
case "$2" in
  x64) native=x86_64 ;;
  arm64) native=arm64 ;;
  *) echo "Unsupported architecture: $2" >&2; exit 2 ;;
esac
dmg=$1
arch=$2
shift 2
notarized=false
coding_recovery=false
for option in "$@"; do
  case "$option" in
    --require-notarized) notarized=true ;;
    --coding-recovery) coding_recovery=true ;;
    *) echo "Unknown verification option: $option" >&2; exit 2 ;;
  esac
done
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != "$native" ]]; then
  echo "This test requires native macOS $arch." >&2
  exit 1
fi

# Rosetta can report x86_64 on ARM hardware; don't count emulated execution.
if [[ "$(sysctl -in sysctl.proc_translated)" == 1 ]]; then
  echo 'This test cannot run through Rosetta.' >&2
  exit 1
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
[[ -f "$dmg" ]] || { echo "Missing DMG artifact: $dmg" >&2; exit 1; }
# Use an isolated location, including a space, and leave /Applications untouched.
sandbox=$(mktemp -d "${TMPDIR:-/tmp}/duya-dmg-preflight.XXXXXX")
mount="$sandbox/mounted"
destination="$sandbox/Test Applications"
attached=false
cleanup() {
  if $attached && ! hdiutil detach "$mount" >/dev/null; then
    echo "Failed to detach test DMG; preserving its mount directory." >&2
    return 1
  fi
  rm -rf -- "$sandbox"
}
trap cleanup EXIT
mkdir "$mount" "$destination"

hdiutil verify "$dmg"
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$dmg"
attached=true
[[ -d "$mount/DUYA.app" && ! -L "$mount/DUYA.app" ]]
app="$destination/DUYA.app"
ditto "$mount/DUYA.app" "$app"
hdiutil detach "$mount"
attached=false

resources="$app/Contents/Resources"
main="$app/Contents/MacOS/DUYA"
kernel="$resources/bin/duya-kerneld"
for binary in "$main" "$kernel"; do
  [[ -x "$binary" ]]
  [[ "$(lipo -archs "$binary")" == "$native" ]] || {
    echo "Unexpected architecture: $binary" >&2
    exit 1
  }
done
node "$script_dir/verify-packaged-parity.mjs" --platform darwin --arch "$arch" --resources "$resources"
if [[ -n "${DUYA_CANDIDATE_SHA:-}" ]]; then
  cmp "$resources/bin/kernel-candidate.json" "$script_dir/../dist-electron/bin/kernel-candidate.json"
  built="$script_dir/../release/mac/DUYA.app"
  if [[ "$arch" == arm64 ]]; then built="$script_dir/../release/mac-arm64/DUYA.app"; fi
  diff -qr "$built" "$app"
fi
version=$(node -p 'require(process.argv[1]).version' "$script_dir/../package.json")
node "$script_dir/../../../scripts/check-release-version.mjs" --phase artifact --component desktop   --platform darwin --arch "$arch" --version "$version" --artifact "$dmg" --resources "$resources"

if $notarized; then
  codesign --verify --deep --strict --verbose=2 "$app"
  spctl --assess --type execute --verbose=4 "$app"
  xcrun stapler validate "$app"
else
  echo 'Diagnostic build only: Developer ID and notarization are not asserted.'
fi
DUYA_SMOKE_SCRIPT="$script_dir/smoke-release-preflight.mjs" DUYA_SMOKE_BINARY="$main" node --input-type=module -e 'import { pathToFileURL } from "node:url"; process.argv[2] = process.env.DUYA_SMOKE_BINARY; await import(pathToFileURL(process.env.DUYA_SMOKE_SCRIPT).href); process.exit(0)'
if $coding_recovery; then
  node "$script_dir/smoke-macos-coding.mjs" "$main" "$arch"
fi
