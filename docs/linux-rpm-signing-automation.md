# Protected Linux RPM signing (candidate only)

The Linux RPM candidate build and release signing are separate. The ordinary
candidate CI has no private signing credentials and runs packaging, payload
parity and installed-app smoke checks on its exact source commit. The new
signer is manually dispatched **from master only**, after reviewing the source
commit, workflow, run, artifact and its digest. It never creates or modifies
a GitHub Release.

## Initial setup (repository owner, once)

- Create GitHub Environment `linux-release-signing`: selected deployment
  branches limited to `master`, required reviewer(s), disable administrator
  bypass. Review each deployment before approving; this is especially
  important if branch protection is not enabled.
- The current offline cert-only primary release key was rotated on 2026-12-30:
  `E3760C8F87C8FEF2F9ABD5AC2E6AA788CB9DC0A8`. Keep it on the owner's
  Fedora machine, backed up securely. Never export the primary secret to
  CI; do not give CI a personal key or the primary passphrase. The legacy
  key `D0368A88658B1D9BAE0447DB7A318418FC72F17A` remains authentic for the
  already-published 0.1.2 RPM; its public certificate is archived at
  `resources/keys/DUYA-RPM-GPG-KEY-0.1.2-legacy.asc`. No existing release bytes
  or files are replaced.
- Generate a time-limited dedicated **signing-only** GnuPG subkey bound to
  that primary; export only this subkey and its public certificate. Store a
  separately protected subkey passphrase and the subkey-only armored export
  exclusively in environment secrets `DUYA_RPM_SIGNING_PASSPHRASE` and
  `DUYA_RPM_SIGNING_SUBKEY`. Store the exact uppercase 40-digit subkey
  fingerprint in the environment variable `DUYA_RPM_SIGNING_SUBKEY_FPR`.
  The current reviewed signing-only subkey is
  `345807634EF3E16000655B9D6011C101E18310A3` (expires 2027-12-30 UTC).
  Both primary and active signing subkey are independently pinned in source;
  the environment variable must match this reviewed pin. Rotation requires a
  new reviewed source pin and updated public certificate. Never commit a private
  key or passphrase, print it in command output, or use repository-wide secrets.
- New release users verify the new primary and subkey fingerprints through
  a trusted independent channel and import the new `DUYA-RPM-GPG-KEY.asc`.
  The old key is **not** the new key: 0.1.2 users can retain the old public
  key to verify 0.1.2, but must explicitly trust the new certificate for
  later RPMs. Never overwrite a published RPM or its verification metadata.

## Check production key access (no RPM required)

After configuring or rotating the key, dispatch **Linux RPM signing key
health** from master and manually approve the same protected environment.
It imports and verifies the pinned primary certificate and exact signing
subkey, signs only a fixed non-release challenge identifying the workflow
commit/run, and verifies its signature using a separate public-only
GnuPG home. The artifact contains the public certificate, signed challenge
and receipt; it never builds, signs or publishes an RPM. A PASS proves
protected signer access, not a particular release's package signature or
native acceptance. Run the real RPM signing workflow only for an approved
new release with its own candidate artifact.

## Release procedure

1. Build `Linux RPM candidate` (existing `.github/workflows/linux-rpm-candidate.yml`).
   Ensure the exact source commit is merged into master, inspect the job's
   smoke/parity gates, ensure Desktop's package version is the desired NEW
   version, and copy its run ID and full commit SHA.
2. Read the candidate artifact ID and GitHub's `sha256:...` ZIP digest:
   `gh api repos/lava-chen/duya/actions/runs/RUN_ID/artifacts`.
   The exact name must be `linux-rpm-candidate-FULL_SOURCE_SHA`.
3. Dispatch **Linux RPM signing candidate** from master with the run ID,
   source SHA, exact artifact ID and full ZIP digest (no `sha256:` prefix).
   The safe default is `verify_only=true` (no signing environment); set it to
   `false` for an approved NEW release that should request signing.
   The first job validates all metadata and candidate files without key
   access. Inspect that preflight and only approve the protected environment
   job if the exact candidate is intended for signing.
4. The protected job re-queries GitHub and revalidates the same archive before
   importing any key. It refuses previous releases containing that RPM;
   it does not sign a bundle that has another signature, fails a checksum,
   contains extra files, has unexpected RPM name/architecture/version, or
   mismatches the embedded Kernel receipt. No RPM is installed/executed.
5. The signing-only key is imported into an ephemeral GNUPGHOME; the script
   requires an unavailable primary secret stub plus the single active,
   unexpired, exactly pinned signing subkey. Its temporary passphrase file
   has private permissions and is deleted by cleanup. No raw key data is
   written to a release artifact. RPMSign signs the approved bytes; a fresh
   isolated RPM database imports the public key and verifies signature and
   actual packet issuer. Header SHA256, payload digest and actual cpio bytes
   must be unchanged. GPG creates and verifies a detached signature over
   package, public key and provenance checksums.
6. Download the resulting `linux-rpm-signed-candidate-RUN_ATTEMPT` artifact.
   It contains the signed RPM, updated public key, `SHA256SUMS.signed`,
   `SHA256SUMS.signed.asc`, and `signing-receipt.json`. Verify final hashes
   and signatures and perform a native Fedora clean install/upgrade/launch
   acceptance. Publish those exact signed bytes separately when approved;
   never rebuild after signing.

The public key is not a package repository. A future APT repository should
use signed Release/InRelease metadata and signed package-manifest
verification; do not claim an unsigned .deb is RPM-signed. Windows/macOS
platform-specific signing is outside this procedure.

## Automated tests

`python3 scripts/linux-signing/test_sign.py` performs real signing of a tiny
disposable RPM with a disposable key, manifest signature verification,
payload parity, rejects wrong archive/tree, unsafe ZIP, already-signed RPM,
wrong subkey and bundles containing the primary secret, verifies the
fixed non-release key-health challenge with a disposable signing key, and
tests the exact GitHub master/workspace/SHA guard. The associated fixture
workflow never accesses the protected signing environment.

This is a review/approval-triggered pipeline, not a background signing
daemon. Every release requires a selected candidate and a reviewer to
approve signing; package publication is separate.
