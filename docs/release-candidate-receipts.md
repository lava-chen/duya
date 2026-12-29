# Release candidate artifact receipts

An artifact receipt answers only: **are these the exact package bytes pinned by the trusted candidate job?**
It does not prove native execution, build provenance, platform signing, or authorization to publish.

1. Copy a single candidate's exact expected packages into a fresh, dedicated directory. Do not put build output directories, previous candidates, raw diagnostic logs, signatures, or unrelated assets in that directory.
2. On the trusted staging runner, bind the released version and full checkout Git SHA. Before the native smoke, create its receipt and checksums. For example:

   ```bash
   node scripts/release-receipt.mjs create --dir "$stage" \
     --commit "$GITHUB_SHA" --version 0.1.0 --platform darwin --arch arm64 --client both
   ```

3. Save the returned `receiptSha256` as a trusted workflow output or otherwise pin it independently of the uploaded candidate directory. Run native smoke **from these staged files**. Verify against the earlier pins before upload and again after download for a later, separately authorized, release decision:

   ```bash
   node scripts/release-receipt.mjs verify --dir "$stage" \
     --commit "$expected_commit" --version 0.1.0 --platform darwin --arch arm64 \
     --client both --receipt-sha256 "$pinned_receipt_sha256"
   ```

   Keep Desktop-only/CLI-only artifact groups distinct if they are tested and uploaded separately. A checksum read from the same freshly downloaded upload is not an independent pin; accepting it could mistake a substituted package and receipt for the original.

4. For combined Linux staging, reuse the `linux-<arch>-manifest.json` and `SHA256SUMS` already emitted by `scripts/verify-linux-release.py stage`. Do not create a second receipt. Pin the exact existing manifest's SHA-256 on the trusted producer before smoke, then run the same `verify` command with `--platform linux --client both --linux-manifest` and that pin. This does not rerun ELF/inner-content inspection; it verifies the exact previously inspected bytes.

Keep independent records for native coverage, missing or failed steps, and signed release authorization. Never use receipt verification to replace those gates or to justify publishing an artifact that changed after testing.
