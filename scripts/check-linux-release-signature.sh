#!/usr/bin/env bash
# Read-only gate for a detached, existing release checksum signature.
set -euo pipefail
if [[ $# != 4 || "$(uname -s)" != Linux ]]; then
  echo 'Usage (native Linux): check-linux-release-signature.sh <SHA256SUMS> <signature> <trusted-keyring> <signing-fingerprint>' >&2
  exit 2
fi
sums=$(realpath -e -- "$1")
signature=$(realpath -e -- "$2")
keyring=$(realpath -e -- "$3")
for f in "$1" "$2" "$3"; do
  [[ -f "$f" && ! -L "$f" ]] || { echo 'Expected regular, non-symlink input' >&2; exit 1; }
done
[[ ${4^^} =~ ^([0-9A-F]{40}|[0-9A-F]{64})$ ]] || exit 2
# Explicit keyring only: do not retrieve keys or use the user's GnuPG home.
vacant=$(mktemp -d)
trap 'rmdir -- "$vacant"' EXIT
status=$(gpgv --homedir "$vacant" --keyring "$keyring" --status-fd 1 -- "$signature" "$sums")
printf '%s\n' "$status" | awk -v expected="${4^^}" '
  $1 == "[GNUPG:]" && $2 == "VALIDSIG" { valid++; if (toupper($3) == expected) matched++ }
  END { exit !(valid == 1 && matched == 1) }'
echo 'PASS Linux detached signature on SHA256SUMS from the pinned signing key.'
