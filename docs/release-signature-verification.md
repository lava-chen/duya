# Release-only signature checks

Run on the exact staged candidate pinned by the trusted receipt and check the receipt again before promotion. Native smoke must pass independently. These commands neither sign nor publish. Do not change gate policy in response to an unsigned diagnosis build.

- macOS Intel and Apple Silicon: on the matching native runner, run `bash apps/desktop/scripts/check-macos-dmg.sh <staged.dmg> <x64|arm64> --require-notarized --coding-recovery`. The checker mounts and verifies the copied app's signature, Gatekeeper assessment and notarization ticket. Separately confirm the TeamIdentifier from `codesign -dv --verbose=4` matches the independently configured publisher. This does not sign or verify a CLI archive; authenticate its immutable bytes against the signed release manifest.
- Windows x64 and ARM64: first verify the staged installer **before executing it**: `pwsh -File scripts/check-windows-release-signature.ps1 -Installer <staged.exe> -InstallerOnly -CertificateSha256 <pinned-cert-digest>`. In an isolated installation of those exact bytes, rerun with `-InstalledRoot <temp-install>` in place of `-InstallerOnly` before launching the app. This checks Authenticode for installed Desktop, daemon and Provider bridge, rejects broad write grants or reparse points on the verified paths, and requires a timestamp and pinned publisher. The packaged Node binary has its own upstream provenance. Native sandbox, supporting-file integrity and updater behavior remain separate.
- Linux x64 and ARM64: run `bash scripts/check-linux-release-signature.sh <SHA256SUMS> <SHA256SUMS.sig> <trusted-keyring> <pinned-signing-key-fingerprint>` and independently verify the pinned receipt and every actual candidate file. The keyring and pin must come from trusted release configuration, not from the artifact download. This is detached checksum-list provenance, not RPM or apt repository signing; never advertise repository trust until repository signing is separately verified.

Do not mark any unavailable signature, timestamp, Gatekeeper, or native platform check as passed.

## RPM release key rotation (2026-12-30)

The current release public certificate is
`resources/keys/DUYA-RPM-GPG-KEY.asc`. The new cert-only primary and dedicated
signing-only subkey are pinned independently:

- Primary fingerprint: `E376 0C8F 87C8 FEF2 F9AB D5AC 2E6A A788 CB9D C0A8`
- Signing subkey: `3458 0763 4EF3 E160 0065 5B9D 6011 C101 E183 10A3`
- Signing subkey expiry: 2027-12-30 UTC

Verify the complete fingerprints through a trusted independent channel
before importing this public certificate. The already-published Linux RPM
0.1.2 continues to use its original public key, primary fingerprint
`D036 8A88 658B 1D9B AE04 47DB 7A31 8418 FC72 F17A`. Its certificate is
retained as `resources/keys/DUYA-RPM-GPG-KEY-0.1.2-legacy.asc` and the original
public key and RPM attached to `linux-rpm/v0.1.2` remain unchanged. The signed
0.1.2 RPM SHA-256 is
`0e659f9ec819947db6f4eb3a1342c49df954659d29d96b515c27b9105fd4da37`.

Use the old public cert for 0.1.2, and the new public cert for later releases
signed under the rotated key. Do not substitute one for the other. Existing
users must explicitly verify and import the new cert before accepting a new
RPM; do not silently replace or revoke the historical trust key.

```sh
# After independently checking the complete primary + signing subkey fingerprints:
gpg --show-keys --with-fingerprint --with-subkey-fingerprint DUYA-RPM-GPG-KEY.asc
sudo rpm --import DUYA-RPM-GPG-KEY.asc
rpm -Kv DUYA-<version>-x86_64.rpm
```

Confirm RPM reports an actual valid OpenPGP signature from the appropriate
key, not only a digest check. RPM may display a signing subkey key ID or the
primary fingerprint, depending on its version. The current signing subkey
ends in `E18310A3`, the new primary in `CB9DC0A8`, and the historical 0.1.2
signing primary in `FC72F17A`. For a trusted isolated release acceptance
DB, obtain the public cert independently, import it into an empty dedicated
RPM database and check the exact candidate:

```sh
db=$(mktemp -d)
rpm --dbpath "$db" --import DUYA-RPM-GPG-KEY.asc
rpmkeys --dbpath "$db" --checksig --verbose DUYA-<version>-x86_64.rpm
```

Reject unsigned, digest-only, NOKEY and failed verification results. Remove
the temporary database only after verification. Also check the detached
signature on the signed checksum list using the trusted keyring and the
full reviewed signing subkey fingerprint (for new releases), then verify
every file named by that list. The already-published RPM 0.1.2 has an RPM
signature and a checksum list, not a claimed detached manifest signature.
Desktop 0.1.1 RPM was unsigned.

## Preparing a signed RPM candidate

Follow [protected signing automation](linux-rpm-signing-automation.md).
Keep the approved unsigned candidate and its original provenance receipt
intact; RPM signing changes the package bytes. The protected GitHub signing
environment uses only the specifically approved time-limited signing
subkey and its separately protected passphrase; the primary secret remains
offline and is never exported to CI. The workflow verifies the expected
source, successful native candidate CI, archive and exact package digests,
uses the source-pinned primary and subkey, retains signed checksum and
provenance records, and never publishes automatically.

Verify the final signed RPM on a clean native Linux machine and run the
native installation and launch acceptance on the exact signed bytes. Stage
those exact bytes and the final signed manifest for separate release review.
Never rebuild or overwrite an already-published version after signing.
An RPM package signature is not an APT repository or package repository
metadata signature; do not advertise such trust until separately verified.
