# Dreaming batch A

A pre-integration experiment. Run on Node 22.13+ with its built-in SQLite and
type stripping. This directory is not an npm workspace package; neither the root
lockfile nor the shipping CLI dispatcher changes. The standalone command only
accepts inputs marked as synthetic v1. **Use manufactured examples, not real
session logs or credentials.** The format marker does not sanitize data.

From the repository root:

```sh
DB="$(mktemp -d)/memory.sqlite"
memory() {
  node --experimental-strip-types apps/cli/src/commands/memory/local.mjs \
    --db "$DB" --project duya-fixture --json "$@"
}
memory run agents/dreaming/fixtures/pitfall.json
memory review <candidate-id>
memory apply <candidate-id> <candidate-digest> <base-version> <revocation-epoch>
memory show
memory show 1
memory rule set releases.checks "Run the installer smoke test."
memory revoke source pitfall context
memory revoke entry <entry-id>
memory rollback 1
```

Pass exactly the review's four values to `apply`. Repeating the exact approval
returns its original receipt, including when a new revocation has subsequently
changed the effective view. To resolve a conflict with a user rule, issue an
explicit `rule set` and generate a fresh review. Conflict rows never write to
memory, even when other changes in that candidate are published. Independent CLI
processes serialize writes with SQLite `BEGIN IMMEDIATE`.

Reusing the same logical memory key across evidence windows preserves its ID;
an entry tombstone blocks it across recomputation and historical views. It does
not infer semantic equivalence of different keys. Source revocation is distinct:
all rows depending on the source exit effective reads. A later extraction with
only remaining inputs can propose a clean replacement. It does not rewrite
history, erase older database bytes or imply physical erasure of WAL/backups.
Rollbacks only restore still-effective dream entries and never revert user rules.

The extraction cache is keyed by the normalized window and extractor version;
the diff cache additionally binds the head and revocation epoch. Cache keys are
not approvals. Review digests bind the actual proposed patch as well as the
project, head and revocation epoch.

```sh
npm ci
./node_modules/.bin/tsc -p agents/dreaming/tsconfig.json
npm test -- agents/dreaming apps/cli/src/commands/memory
```
