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

root="$(mktemp -d "$RUNNER_TEMP/duya-native-install.XXXXXX")"
remove_deb=false
cleanup() {
  local code=$?
  trap - EXIT
  if "$remove_deb" && ! sudo -n dpkg --remove -- "$package"; then
    echo 'Failed to clean up installed .deb' >&2
    if [[ $code == 0 ]]; then code=1; fi
  fi
  rm -rf -- "$root"
  exit "$code"
}
trap cleanup EXIT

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
remove_deb=true
sudo -n apt-get -y --no-install-recommends install -- "$deb"
[[ "$(dpkg-query -W -f='${Status}' -- "$package")" == 'install ok installed' ]] ||
  fail 'Installer did not register the package'
[[ "$(dpkg-query -W -f='${Architecture}/${Version}' -- "$package")" == "$deb_arch/$version" ]] ||
  fail 'Installed package metadata differs from the candidate'
dpkg-query -L -- "$package" | grep -Fx /opt/DUYA/duya >/dev/null
verify_and_launch '.deb clean apt install' /opt/DUYA/duya /opt/DUYA/resources "$deb"
xvfb-run -a node "$desktop/smoke-linux-coding.mjs"

# This is an extracted-payload startup on Ubuntu, not RPM package-manager
# dependency resolution or lifecycle on a Fedora or RHEL installation.
mkdir "$root/rpm"
(
  cd -- "$root/rpm"
  rpm2cpio "$rpm" | cpio --extract --make-directories --no-absolute-filenames --quiet
)
verify_and_launch '.rpm extracted payload' "$root/rpm/opt/DUYA/duya" "$root/rpm/opt/DUYA/resources" "$rpm"

# Check actual AppImage resources, then exercise the application through
# the AppImage runtime without requiring the hosted runner to mount FUSE.
mkdir "$root/appimage"
cp -- "$image" "$root/appimage/DUYA.AppImage"
image_copy="$root/appimage/DUYA.AppImage"
chmod u+x "$image_copy"
(cd -- "$root/appimage" && "$image_copy" --appimage-extract >extract.log)
APPIMAGE_EXTRACT_AND_RUN=1 verify_and_launch '.AppImage runtime extract-and-run' \
  "$image_copy" "$root/appimage/squashfs-root/resources" "$image"

python3 "$repo/apps/cli/scripts/check-release.py" "$cli" "$(basename "$cli")"
