# Release-only signature checks

Run on the exact staged candidate pinned by the trusted receipt and check the receipt again before promotion. Native smoke must pass independently. These commands neither sign nor publish. Do not change gate policy in response to an unsigned diagnosis build.

- macOS Intel and Apple Silicon: on the matching native runner, run `bash apps/desktop/scripts/check-macos-dmg.sh <staged.dmg> <x64|arm64> --require-notarized --coding-recovery`. The checker mounts and verifies the copied app's signature, Gatekeeper assessment and notarization ticket. Separately confirm the TeamIdentifier from `codesign -dv --verbose=4` matches the independently configured publisher. This does not sign or verify a CLI archive; authenticate its immutable bytes against the signed release manifest.
- Windows x64 and ARM64: first verify the staged installer **before executing it**: `pwsh -File scripts/check-windows-release-signature.ps1 -Installer <staged.exe> -InstallerOnly -CertificateSha256 <pinned-cert-digest>`. In an isolated installation of those exact bytes, rerun with `-InstalledRoot <temp-install>` in place of `-InstallerOnly` before launching the app. This checks Authenticode for installed Desktop, daemon and Provider bridge, rejects broad write grants or reparse points on the verified paths, and requires a timestamp and pinned publisher. The packaged Node binary has its own upstream provenance. Native sandbox, supporting-file integrity and updater behavior remain separate.
- Linux x64 and ARM64: run `bash scripts/check-linux-release-signature.sh <SHA256SUMS> <SHA256SUMS.sig> <trusted-keyring> <pinned-signing-key-fingerprint>` and independently verify the pinned receipt and every actual candidate file. The keyring and pin must come from trusted release configuration, not from the artifact download. This is detached checksum-list provenance, not RPM or apt repository signing; never advertise repository trust until repository signing is separately verified.

Do not mark any unavailable signature, timestamp, Gatekeeper, or native platform check as passed.

## RPM release key

The Duya RPM public key is in `resources/keys/DUYA-RPM-GPG-KEY.asc`.
Its fingerprint is `D036 8A88 658B 1D9B AE04 47DB 7A31 8418 FC72 F17A`.
Verify this fingerprint through a trusted independent channel before importing the key.

```sh
gpg --show-keys --fingerprint DUYA-RPM-GPG-KEY.asc
sudo rpm --import DUYA-RPM-GPG-KEY.asc
rpm -Kv DUYA-<version>-x86_64.rpm
```

Confirm the output identifies a valid signature from this key. A digest-only
result is not a signature. The key does not sign packages automatically, and
Desktop 0.1.1 RPM was released unsigned. RPM signature verification is separate
from detached checksum-list verification and native installation tests.

## Preparing a signed RPM candidate

RPM signing changes the package bytes. Keep the accepted unsigned candidate and
its independently pinned receipt intact; do not sign in place. Use a new release
candidate, and never replace an already published version's RPM or checksum list.
A signed RPM alone does not establish repository metadata trust.

1. On the signing machine, verify the unsigned candidate against its pinned
   receipt and the successful native smoke record. Copy it to an isolated staging
   directory. Verify the full fingerprint above through an independent channel,
   and confirm that the matching private key is available locally. Do not put
   the private key or passphrase in the repository, an Actions secret, or logs.
2. Sign only the staged copy using the local RPM signing configuration, for
   example `rpmsign --addsign DUYA-<version>-x86_64.rpm`. Do not change the other
   accepted release files. Record the signed RPM's SHA-256 separately from the
   original receipt: the original receipt cannot authenticate the changed bytes.
3. On a clean native Linux verifier, independently obtain and fingerprint the
   public key. Verify the signature using an isolated RPM database containing only
   that key; do not rely on a key downloaded alongside the package as its own
   trust anchor. For example:

   ```sh
   gpg --show-keys --with-fingerprint DUYA-RPM-GPG-KEY.asc
   db=$(mktemp -d)
   rpm --dbpath "$db" --initdb
   rpm --dbpath "$db" --import DUYA-RPM-GPG-KEY.asc
   rpmkeys --dbpath "$db" --checksig --verbose DUYA-<version>-x86_64.rpm
   ```

   The fingerprint must match the independently pinned full fingerprint. Check
   that RPM reports an actual signature from the imported key as `OK` (RPM may
   display a shortened key ID ending in `FC72F17A`);
   an unsigned package, digest-only output, `NOKEY`, or any failed check is a
   failure. The isolated database must contain no other keys. Remove the temporary
   database after verification. Repeat the native package installation and smoke
   test on the signed bytes and retain the result alongside their digest.
4. Once all final artifacts are fixed, generate a new `SHA256SUMS` over the exact
   release inventory, including the signed RPM, then run `sha256sum -c` against
   those same files. Pin a new receipt to those final bytes and verify it again
   immediately before promotion. Retain the original receipt, native test
   evidence, signed RPM digest, trusted public-key fingerprint, and new receipt
   separately. A checksum list by itself is not publisher authentication; if
   signed checksum provenance is claimed, independently sign and verify it with
   the detached-signature procedure above.
5. Stage the verified artifacts as a draft for review. Publish only after the
   signed bytes, final inventory and checksums have been reviewed. Do not claim a
   package or repository is signed until the corresponding verification passes.
