#!/usr/bin/env bash
# Exercise a mounted-and-copied installer, not electron-builder's unpacked tree.
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo 'Usage: check-macos-dmg.sh <DMG> <x64|arm64> [--require-notarized]' >&2
  exit 2
fi
case "$2" in
  x64) native=x86_64 ;;
  arm64) native=arm64 ;;
  *) echo "Unsupported architecture: $2" >&2; exit 2 ;;
esac
case "${3:-}" in
  ''|--require-notarized) ;;
  *) echo 'Unknown verification option' >&2; exit 2 ;;
esac
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != "$native" ]]; then
  echo "This test requires native macOS $2." >&2
  exit 1
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
dmg=$1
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
node "$script_dir/verify-packaged-parity.mjs" --platform darwin --arch "$2" --resources "$resources"

if [[ "${3:-}" == "--require-notarized" ]]; then
  codesign --verify --deep --strict --verbose=2 "$app"
  spctl --assess --type execute --verbose=4 "$app"
  xcrun stapler validate "$app"
else
  echo 'Diagnostic build only: Developer ID and notarization are not asserted.'
fi
node "$script_dir/smoke-release-preflight.mjs" "$main"
