#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "$0")" && pwd)"
provider="$(dirname -- "$here")"
repo="$(git -C "$provider" rev-parse --show-toplevel)"

usage() {
  printf '%s\n' 'GNOME Portal manual smoke: --authorized-window-selection' \
    'A human must select only the generated Duya GNOME Test window or cancel.' \
    'No model, microphone, RemoteDesktop permission, keyboard or mouse automation, or saved frames.'
}
if [[ "${1:-}" != --authorized-window-selection || $# != 1 ]]; then usage; exit 2; fi
if [[ -z "${WAYLAND_DISPLAY:-}" || "${XDG_CURRENT_DESKTOP:-}" != *GNOME* ]]; then
  printf '%s\n' 'A GNOME Wayland session is required.' >&2
  exit 2
fi

# Compile before launching a GUI. Merely building or running normal cargo tests
# never invokes a permission dialog.
cargo test --manifest-path "$provider/Cargo.toml" --features native-pipewire --test gnome_portal_capture --no-run -j1
work="$(mktemp -d -- "${TMPDIR:-/tmp}/duya-gnome-portal-test.XXXXXX")"
pid=''
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; fi
  # This directory was created solely for this run and is inaccessible to other users.
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export DUYA_GNOME_FIXTURE_TAG="$(od -An -tx1 -N6 /dev/urandom | tr -d ' \n')"
export DUYA_GNOME_FIXTURE_STATE="$work/profile"
export DUYA_GNOME_WINDOW_CONSENT=synthetic-window-only
"$repo/node_modules/.bin/electron" --ozone-platform=wayland "$here/gnome-portal-fixture.cjs" >"$work/fixture.log" 2>&1 &
pid=$!
for ((i=0; i<100; i++)); do
  if grep -q DUYA_GNOME_FIXTURE_READY "$work/fixture.log"; then break; fi
  kill -0 "$pid" 2>/dev/null || { printf '%s\n' "Synthetic window failed before the Portal opened." >&2; exit 1; }
  sleep 0.1
done
grep -q DUYA_GNOME_FIXTURE_READY "$work/fixture.log"
printf 'Select only: Duya GNOME Test %s\n' "$DUYA_GNOME_FIXTURE_TAG"
cargo test --manifest-path "$provider/Cargo.toml" --features native-pipewire --test gnome_portal_capture -j1 \
  fresh_authorized_window_and_revocation_clear_cached_frames -- --ignored --nocapture
