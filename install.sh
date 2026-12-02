#!/bin/sh
set -eu

installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
trap 'exit 1' HUP INT TERM
curl -fsSL https://raw.githubusercontent.com/lava-chen/duya/master/apps/cli/install.sh -o "$installer"
sh "$installer" "$@"
