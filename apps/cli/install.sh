#!/bin/sh
set -eu

REPOSITORY=${DUYA_GITHUB_REPOSITORY:-lava-chen/duya}
DUYA_HOME=${DUYA_HOME:-${HOME}/.duya}
BIN_DIR=${DUYA_BIN_DIR:-${HOME}/.local/bin}
REQUESTED_VERSION=${DUYA_VERSION:-latest}
preview=no
check_only=no
operation=install
custom_paths=no
command_name=duya
# Written into the generated launcher so a later run can tell an installer-managed
# shim apart from a foreign file that happens to sit at the same path.
SHIM_MARKER=DUYA_INSTALLER_SHIM_V1

usage() {
  cat <<'EOF'
Install Duya CLI/TUI.

Usage: install.sh [--version VERSION] [--install-dir DIR] [--bin-dir DIR]
       install.sh --preview --version VERSION
       install.sh --check [--preview --version VERSION]
       install.sh [--preview] --rollback VERSION | --uninstall

  --preview   Install duya-preview in ~/.local/bin; isolate runtime and data
              under ~/.duya-preview. Never replace the existing duya command.
  --check     Check prerequisites and paths without writing or downloading.
  --rollback  Switch to a retained version without downloading.
  --uninstall Remove the managed command and activation; keep data and cached packages.
       duya upgrade [--version VERSION]

Environment:
  DUYA_VERSION               Version to install (default: latest stable)
  DUYA_HOME                  Install root (default: ~/.duya)
  DUYA_BIN_DIR               Command directory (default: ~/.local/bin)
  DUYA_GITHUB_REPOSITORY     Release repository (default: lava-chen/duya)
EOF
}

fail() {
  printf 'duya installer: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || fail '--version requires a value'
      REQUESTED_VERSION=$2
      shift 2
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || fail '--install-dir requires a value'
      custom_paths=yes
      DUYA_HOME=$2
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || fail '--bin-dir requires a value'
      custom_paths=yes
      BIN_DIR=$2
      shift 2
      ;;
    --rollback)
      [ "$operation" = install ] && [ "$#" -ge 2 ] || fail '--rollback requires one version'
      operation=rollback
      REQUESTED_VERSION=$2
      shift 2
      ;;
    --uninstall)
      [ "$operation" = install ] || fail '--uninstall cannot be combined with rollback'
      operation=uninstall
      shift
      ;;
    --preview) preview=yes; shift ;;
    --check) check_only=yes; shift ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

if [ "$preview" = yes ]; then
  [ "$custom_paths" = no ] || fail '--preview cannot be combined with custom install or bin directories'
  [ "$operation" = uninstall ] || [ "$REQUESTED_VERSION" != latest ] || fail '--preview requires an explicit --version (for example, --version 0.1.0-rc.1)'
  DUYA_HOME=$HOME/.duya-preview/install
  BIN_DIR=$HOME/.local/bin
  preview_data=$HOME/.duya-preview/data
  command_name=duya-preview
  # A symlink in a dedicated preview path could redirect writes to an existing installation.
  for path in "$HOME/.duya-preview" "$DUYA_HOME" "$preview_data"; do
    [ ! -L "$path" ] || fail "preview path must not be a symlink: $path"
    [ ! -e "$path" ] || [ -d "$path" ] || fail "preview path is not a directory: $path"
  done
fi

if [ "$operation" = install ]; then
command -v tar >/dev/null 2>&1 || fail 'tar is required'
if command -v curl >/dev/null 2>&1; then
  fetch() { curl --fail --location --silent --show-error --retry 2 --retry-delay 1 --connect-timeout 10 --max-time 180 "$1" --output "$2"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget --quiet --timeout=20 --tries=3 --output-document="$2" "$1"; }
else
  fail 'curl or wget is required'
fi
fi

case "$(uname -s)" in
  Darwin) platform=darwin ;;
  Linux) platform=linux ;;
  *) fail "unsupported operating system: $(uname -s) (supported: macOS and Linux)" ;;
esac

machine=$(uname -m)
case "$machine" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail "unsupported architecture: $machine (supported: x64 and arm64)" ;;
esac

if [ "$platform" = darwin ] && [ "$arch" = x64 ] && command -v sysctl >/dev/null 2>&1; then
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
fi

valid_version() {
  case "$1" in ""|*[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.-]*) return 1 ;; esac
  case "$1" in ""|*[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.-]*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
}
[ "$operation" != rollback ] || [ "$REQUESTED_VERSION" != latest ] || fail "rollback requires a specific version"
if [ "$REQUESTED_VERSION" != latest ]; then
  version=${REQUESTED_VERSION#v}
  valid_version "$version" || fail "invalid version: $REQUESTED_VERSION"
fi

quote_arg() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
owns_launcher() {
  [ -f "$launcher" ] && grep -Fxq "# $SHIM_MARKER" "$launcher" 2>/dev/null || return 1
  root_literal=$(quote_arg "$DUYA_HOME")
  if grep -Fxq "install_root=$root_literal" "$launcher"; then return 0; fi
  legacy_literal='DUYA_HOME=${DUYA_HOME:-'"$root_literal"'}'
  grep -Fxq "$legacy_literal" "$launcher"
}
validate_paths() {
  for dir in "$DUYA_HOME" "$BIN_DIR"; do
    [ ! -e "$dir" ] || [ -d "$dir" ] || fail "not a directory: $dir"
  done
  [ ! -L "$DUYA_HOME/releases" ] || fail "$DUYA_HOME/releases must not be a symlink"
  if [ -L "$DUYA_HOME/current" ]; then
    active=$(readlink "$DUYA_HOME/current")
    case "$active" in
      "$DUYA_HOME"/releases/*)
        active_version=${active##*/}
        valid_version "$active_version" &&
          [ "$active" = "$DUYA_HOME/releases/$active_version" ] &&
          [ ! -L "$active" ] && [ -d "$active" ] ||
          fail "$DUYA_HOME/current is not an installer-managed version"
        ;;
      *) fail "$DUYA_HOME/current points outside the install root" ;;
    esac
  elif [ -e "$DUYA_HOME/current" ]; then
    fail "$DUYA_HOME/current exists and is not an installer-managed symlink"
  fi
  launcher=$BIN_DIR/$command_name
  if [ -L "$launcher" ] || { [ -e "$launcher" ] &&
       ! owns_launcher; }; then
    if [ "$preview" = no ]; then
      printf 'Existing command is unchanged. Re-run this installer with --preview --version %s to install side by side.\n' "${version:-VERSION}" >&2
    fi
    fail "$launcher already exists and was not created by the Duya installer"
  fi
}
# Canonicalize existing roots before validating the legacy absolute current link.
[ ! -d "$DUYA_HOME" ] || DUYA_HOME=$(cd "$DUYA_HOME" && pwd -P)
[ ! -d "$BIN_DIR" ] || BIN_DIR=$(cd "$BIN_DIR" && pwd -P)
validate_paths
if [ "$check_only" = yes ]; then
  printf 'Platform: %s-%s\nVersion: %s\nInstall: %s\nLauncher: %s\n' "$platform" "$arch" "$REQUESTED_VERSION" "$DUYA_HOME" "$launcher"
  [ "$preview" = no ] || printf 'Data: %s\n' "$preview_data"
  for path in "$DUYA_HOME/.install.lock" "$BIN_DIR/.$command_name.install.lock"; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || fail "installation locked: $path"
  done
  exit 0
fi
[ "$operation" != install ] || command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
  fail 'sha256sum or shasum is required to verify the downloaded package'

if [ "$operation" = uninstall ] && [ ! -e "$launcher" ] && [ ! -L "$DUYA_HOME/current" ]; then
  printf 'No managed %s installation is active. Data and cached packages were not changed.\n' "$command_name"
  exit 0
fi
[ "$operation" != rollback ] || [ -f "$launcher" ] || fail 'rollback requires an installed managed command'
mkdir -p "$DUYA_HOME" "$BIN_DIR" "$DUYA_HOME/releases"
DUYA_HOME=$(cd "$DUYA_HOME" && pwd -P)
BIN_DIR=$(cd "$BIN_DIR" && pwd -P)
lock_dir=$DUYA_HOME/.install.lock
bin_lock=$BIN_DIR/.$command_name.install.lock
temporary=
shim_tmp=
current_tmp=
root_locked=no
bin_locked=no
cleanup() {
  [ -z "$temporary" ] || rm -rf "$temporary"
  [ -z "$shim_tmp" ] || rm -f "$shim_tmp"
  [ -z "$current_tmp" ] || rm -f "$current_tmp"
  if [ "$bin_locked" = yes ]; then rm -f "$bin_lock/pid"; rmdir "$bin_lock" 2>/dev/null || true; fi
  if [ "$root_locked" = yes ]; then rm -f "$lock_dir/pid"; rmdir "$lock_dir" 2>/dev/null || true; fi
}
lock_error() {
  owner=$(cat "$1/pid" 2>/dev/null || true)
  fail "installation locked: $1 (PID ${owner:-unknown}); if a previous installer was interrupted, confirm it is no longer running before removing this lock"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077
mkdir "$lock_dir" 2>/dev/null || lock_error "$lock_dir"
root_locked=yes
printf '%s\n' "$$" >"$lock_dir/pid"
mkdir "$bin_lock" 2>/dev/null || lock_error "$bin_lock"
bin_locked=yes
printf '%s\n' "$$" >"$bin_lock/pid"
validate_paths
temporary=$(mktemp -d "$DUYA_HOME/.install.XXXXXX")

probe_package() {
  candidate=$1
  [ "$(cat "$candidate/VERSION" 2>/dev/null || true)" = "$version" ] &&
    [ -f "$candidate/install.sh" ] &&
    [ "$(DUYA_CLI_VERSION="$version" "$candidate/runtime/node" "$candidate/app/cli.cjs" --version 2>/dev/null)" = "Duya $version" ] &&
    "$candidate/runtime/duya-kerneld" --version >/dev/null 2>&1 ||
    fail "Duya CLI $version failed its startup check; the previous version is unchanged"
}
replace_current() {
  current_tmp=$temporary/current
  ln -s "$1" "$current_tmp" || return 1
  if [ "$platform" = darwin ]; then
    mv -hf "$current_tmp" "$DUYA_HOME/current"
  else
    mv -Tf "$current_tmp" "$DUYA_HOME/current"
  fi
}

if [ "$operation" = uninstall ]; then
  # Retain binaries that an already running daemon may still be using.
  rm -f "$launcher" "$DUYA_HOME/current"
  printf 'Uninstalled %s command. Session data, configuration, and cached packages were kept.\n' "$command_name"
  exit 0
fi
if [ "$operation" = rollback ]; then
  release_dir=$DUYA_HOME/releases/$version
  [ ! -L "$release_dir" ] && [ -d "$release_dir" ] || fail "cached version not found: $version"
  probe_package "$release_dir"
  replace_current "$release_dir" || fail 'could not activate cached version'
  printf 'Activated cached Duya CLI %s. Session data was not changed.\n' "$version"
  exit 0
fi

if [ "$REQUESTED_VERSION" = latest ]; then
  fetch "https://api.github.com/repos/$REPOSITORY/releases?per_page=100" "$temporary/releases.json" \
    || fail 'could not fetch the GitHub Releases list'
  version=$(grep -Eo '"tag_name"[[:space:]]*:[[:space:]]*"cli/v[0-9]+\.[0-9]+\.[0-9]+"' "$temporary/releases.json" \
    | sed -E 's/.*"cli\/v([0-9]+\.[0-9]+\.[0-9]+)"/\1/' | head -n 1 || true)
  [ -n "$version" ] || fail 'no stable CLI release was found'
fi

tag=cli/v$version
asset=duya-cli-$version-$platform-$arch.tar.gz
release_url=https://github.com/$REPOSITORY/releases/download/$tag
fetch "$release_url/$asset" "$temporary/$asset" || fail "could not download $asset"
fetch "$release_url/SHA256SUMS" "$temporary/SHA256SUMS" || fail 'could not download the release checksums'

expected=$(awk -v file="$asset" '$2 == file || $2 == ("*" file) { print $1; exit }' "$temporary/SHA256SUMS")
[ -n "$expected" ] || fail "SHA256SUMS has no entry for $asset"
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$temporary/$asset" | awk '{ print $1 }')
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "$temporary/$asset" | awk '{ print $1 }')
else
  fail 'sha256sum or shasum is required to verify the downloaded package'
fi
[ "$expected" = "$actual" ] || fail "SHA-256 mismatch for $asset"

mkdir "$temporary/extracted"
tar -xzf "$temporary/$asset" -C "$temporary/extracted"
package=$temporary/extracted/duya-cli
[ -f "$package/VERSION" ] || fail 'release package is missing VERSION'
[ "$(cat "$package/VERSION")" = "$version" ] || fail 'release package version does not match its tag'
[ -x "$package/runtime/node" ] && [ -x "$package/runtime/duya-kerneld" ] && \
  [ -f "$package/app/cli.cjs" ] && [ -f "$package/install.sh" ] \
  || fail 'release package is missing the Node runtime, Kernel, or CLI entry point'

probe_package "$package"
release_dir=$DUYA_HOME/releases/$version
[ ! -L "$release_dir" ] || fail "release directory is a symlink: $release_dir"
if [ -e "$release_dir" ]; then
  probe_package "$release_dir"
else
  mv "$package" "$release_dir"
fi

shim_tmp=$(mktemp "$BIN_DIR/.$command_name.XXXXXX")
{
  printf '%s\n' '#!/bin/sh' 'set -eu'
  printf '# %s\n' "$SHIM_MARKER"
  printf 'install_root=%s\n' "$(quote_arg "$DUYA_HOME")"
  printf 'command_dir=%s\n' "$(quote_arg "$BIN_DIR")"
  if [ "$preview" = yes ]; then
    printf 'export DUYA_DATA_DIR=%s\n' "$(quote_arg "$preview_data")"
  fi
  if [ "$preview" = yes ]; then
    printf '%s\n' 'dispatch_installer() { exec sh "$install_root/current/install.sh" --preview "$@"; }'
  else
    printf '%s\n' 'dispatch_installer() { exec sh "$install_root/current/install.sh" --install-dir "$install_root" --bin-dir "$command_dir" "$@"; }'
  fi
  cat <<'EOF'
case "${1-}" in
  upgrade) shift; dispatch_installer "$@" ;;
  rollback) shift; dispatch_installer --rollback "$@" ;;
  uninstall) shift; dispatch_installer --uninstall "$@" ;;
esac
# Resolve current once so that a concurrent upgrade cannot mix package versions.
release=$(readlink "$install_root/current")
DUYA_CLI_VERSION=$(cat "$release/VERSION")
export DUYA_CLI_VERSION
exec "$release/runtime/node" "$release/app/cli.cjs" "$@"
EOF
} >"$shim_tmp"
chmod 755 "$shim_tmp"

previous=$(readlink "$DUYA_HOME/current" 2>/dev/null || true)
validate_paths
replace_current "$release_dir" || fail 'could not activate the validated package'
if ! mv -f "$shim_tmp" "$launcher"; then
  if [ -n "$previous" ]; then
    replace_current "$previous" || fail "could not update the command or restore $previous"
  else
    rm -f "$DUYA_HOME/current"
  fi
  fail "could not update $launcher; the previous installation is unchanged"
fi

printf 'Installed Duya CLI %s for %s-%s.\n' "$version" "$platform" "$arch"
printf 'Start with: %s tui\n' "$(quote_arg "$launcher")"
if [ "$preview" = yes ]; then
  printf 'Preview data: %s\n' "$preview_data"
  printf 'Upgrade with: %s upgrade --version VERSION\n' "$(quote_arg "$launcher")"
else
  printf 'Run `duya upgrade` to install the latest stable CLI release when available.\n'
fi
