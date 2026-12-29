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
