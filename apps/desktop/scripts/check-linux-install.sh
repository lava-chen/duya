#!/usr/bin/env bash
# Always use trusted artifacts from this job and a disposable native runner.
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 4 ]] || fail 'Usage: check-linux-install.sh <x64|arm64> <Desktop-version> <candidate-commit> <manifest.json>'
qa_arch="$1"
version="$2"
[[ "$(uname -s)" == Linux ]] || fail 'Linux required'
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && -n "${RUNNER_TEMP:-}" ]] ||
  fail 'Linux clean install requires a disposable GitHub-hosted runner'
# All test processes stay in the disposable runner; no default local state.
[[ "$EUID" != 0 ]] || fail 'Run the application as the ordinary runner user'
case "$qa_arch" in
  x64) native=x86_64; deb_arch=amd64; rpm_arch=x86_64 ;;
  arm64) native=aarch64; deb_arch=arm64; rpm_arch=aarch64 ;;
  *) fail "Invalid target architecture: $qa_arch" ;;
esac
[[ "$(uname -m)" == "$native" && "$(dpkg --print-architecture)" == "$deb_arch" ]] ||
  fail "Expected native Linux $qa_arch; emulation is not an acceptance run"

commit="$3"
manifest="$(realpath "$4")"
[[ "$manifest" == "$RUNNER_TEMP"/duya-linux-stage-*/linux-*.json ]] || fail 'Expected this job’s staged manifest'
selected="$(python3 - "$manifest" "$qa_arch" "$version" "$commit" <<'PY_ASSETS'
import hashlib
import json
from pathlib import Path
import re
import sys

manifest = Path(sys.argv[1])
arch, version, commit = sys.argv[2:]
value = json.loads(manifest.read_text())
if (value["platform"], value["architecture"], value["version"], value["commit"]) != ("linux", arch, version, commit):
    raise SystemExit("candidate manifest identity mismatch")
records = {item["format"]: item for item in value["artifacts"]}
kinds = {"deb": ".deb", "rpm": ".rpm", "AppImage": ".AppImage", "cli": ".tar.gz"}
if set(records) != set(kinds) or len(value["artifacts"]) != len(kinds):
    raise SystemExit("candidate manifest must contain exactly four artifacts")
for kind, extension in kinds.items():
    item = records[kind]
    name = item["name"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+\-]+", name) or not name.endswith(extension):
        raise SystemExit(f"unexpected artifact name for {kind}")
    source = manifest.parent / name
    if source.is_symlink() or not source.is_file() or source.stat().st_size != item["size"]:
        raise SystemExit(f"missing or changed staged artifact: {name}")
    digest = hashlib.sha256()
    with source.open("rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != item["sha256"]:
        raise SystemExit(f"staged digest mismatch: {name}")
    print(source)
PY_ASSETS
)"
mapfile -t candidates <<< "$selected"
[[ "${#candidates[@]}" == 4 ]] || fail 'Missing staged artifacts'
deb="${candidates[0]}"
rpm="${candidates[1]}"
image="${candidates[2]}"
cli="${candidates[3]}"
[[ "$(dpkg-deb --field "$deb" Architecture)" == "$deb_arch" ]] || fail 'Wrong .deb architecture'
[[ "$(dpkg-deb --field "$deb" Version)" == "$version" ]] || fail 'Wrong .deb version'
[[ "$(rpm -qp --queryformat '%{ARCH}' "$rpm")" == "$rpm_arch" ]] || fail 'Wrong .rpm architecture'
[[ "$(rpm -qp --queryformat '%{VERSION}' "$rpm")" == "$version" ]] || fail 'Wrong .rpm version'
package="$(dpkg-deb --field "$deb" Package)"
[[ "$package" == duya ]] || fail 'Unexpected .deb package name'
if dpkg-query -W -- "$package" >/dev/null 2>&1 || [[ -e /opt/DUYA || -L /opt/DUYA ]]; then
  fail 'Runner already contains DUYA; cannot prove a clean install'
fi

root="$(mktemp -d "$RUNNER_TEMP/dni.XXXXXX")"
remove_deb=false
cleanup() {
  local code=$?
  trap - EXIT
  if "$remove_deb" && dpkg-query -W -- "$package" >/dev/null 2>&1 &&
    ! sudo -n timeout --kill-after=10s 45s dpkg --remove -- "$package"; then
    echo 'Failed to clean up installed .deb' >&2
    if [[ $code == 0 ]]; then code=1; fi
  fi
  rm -rf -- "$root"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
desktop="$repo/apps/desktop/scripts"
verify_and_launch() {
  local format="$1" executable="$2" resources="$3" artifact="$4"
  [[ -x "$executable" ]] || fail "Missing $format executable: $executable"
  node "$desktop/verify-packaged-parity.mjs" --platform linux --arch "$qa_arch" --resources "$resources"
  node "$repo/scripts/check-release-version.mjs" --phase artifact --component desktop     --platform linux --arch "$qa_arch" --version "$version" --artifact "$artifact" --resources "$resources"
  xvfb-run -a node "$desktop/smoke-release-preflight.mjs" "$executable"
  printf 'PASS: %s Desktop package launched with authenticated embedded Kernel and Coding page\n' "$format"
}

# The exact installed .deb, not the builder's unpacked output, must own the executable.
install_deb() {
  sudo -n timeout --kill-after=15s 180s apt-get -y --no-install-recommends install -- "$deb"
  [[ "$(dpkg-query -W -f='${Status}' -- "$package")" == 'install ok installed' ]] ||
    fail 'Installer did not register the package'
  [[ "$(dpkg-query -W -f='${Architecture}/${Version}' -- "$package")" == "$deb_arch/$version" ]] ||
    fail 'Installed package metadata differs from the candidate'
  dpkg-query -L -- "$package" | grep -Fx /opt/DUYA/duya >/dev/null
  verify_and_launch '.deb clean apt install' /opt/DUYA/duya /opt/DUYA/resources "$deb"
}

# Extracted-payload startup on Ubuntu, not RPM package-manager dependency
# resolution or lifecycle on Fedora or RHEL.
launch_rpm() {
  mkdir "$root/rpm"
  (
    cd -- "$root/rpm"
    rpm2cpio "$rpm" | cpio --extract --make-directories --no-absolute-filenames --quiet
  )
  verify_and_launch '.rpm extracted payload' "$root/rpm/opt/DUYA/duya" "$root/rpm/opt/DUYA/resources" "$rpm"
}

# Exercise the actual AppImage runtime without assuming FUSE on the runner.
launch_image() {
  mkdir "$root/appimage"
  local image_copy="$root/appimage/DUYA.AppImage"
  cp -- "$image" "$image_copy"
  chmod u+x "$image_copy"
  (cd -- "$root/appimage" && "$image_copy" --appimage-extract >extract.log)
  APPIMAGE_EXTRACT_AND_RUN=1 verify_and_launch '.AppImage runtime extract-and-run' \
    "$image_copy" "$root/appimage/squashfs-root/resources" "$image"
}

export -f fail verify_and_launch install_deb launch_rpm launch_image
export repo desktop root qa_arch version deb rpm image deb_arch package
declare -a results=()
failed=false
stage() {
  local key="$1" deadline="$2" label="$3" status stage_temp
  shift 3
  stage_temp="$root/s-$key"
  mkdir "$stage_temp"
  # Separate scratch per stage. Capture status here, not inside a shell
  # function in an if-condition (which disables its bash errexit).
  if RUNNER_TEMP="$stage_temp" TMPDIR="$stage_temp" \
    python3 "$desktop/run-linux-smoke-stage.py" "$deadline" "$label" -- "$@"; then
    results+=("PASS | $label")
    echo "${results[-1]}"
    return 0
  else
    status=$?
  fi
  failed=true
  case "$status" in
    124) results+=("TIMEOUT | $label") ;;
    125) fail "Fixture supervisor could not clean up: $label" ;;
    130|143) exit "$status" ;;
    *) results+=("FAIL ($status) | $label") ;;
  esac
  echo "${results[-1]}" >&2
  return 1
}

# Cheap independent probes first, so fitting a first-turn/recovery test into
# the remaining runner time is not a precondition for all evidence.
stage cli 180 'CLI fresh install, first turn and recovery' \
  python3 "$repo/apps/cli/scripts/check-release.py" "$cli" "$(basename "$cli")" || :
stage rpm 100 'RPM extracted-payload startup and health' \
  bash --noprofile --norc -euo pipefail -c 'launch_rpm' || :
stage appimage 120 'AppImage extract-and-run startup and health' \
  bash --noprofile --norc -euo pipefail -c 'launch_image' || :
remove_deb=true
if stage deb-install 270 '.deb clean install, startup and health' \
  bash --noprofile --norc -euo pipefail -c 'install_deb'; then
  stage deb-coding 180 '.deb Coding first turn and durable-history recovery' \
    xvfb-run -a node "$desktop/smoke-linux-coding.mjs" || :
else
  results+=('NOT RUN | .deb Coding (requires installed .deb startup and health)')
fi

echo "Linux $qa_arch native stage results:"
printf '  %s\n' "${results[@]}"
[[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || {
  printf '\n### Linux %s native stage results\n\n' "$qa_arch"
  printf -- '- %s\n' "${results[@]}"
} >> "$GITHUB_STEP_SUMMARY"
if "$failed"; then exit 1; fi
