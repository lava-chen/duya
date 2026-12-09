# Artifact preview: Step 0 capability probe

Run from the repository root on Fedora with the Kernel, Desktop and Web builds
available. The probe creates its own daemon and temporary directories; it
does not change the user's configuration.

```sh
node scripts/experiments/artifact-preview-step0.mjs
```

## What passed

- The normal workspace text reader cannot round-trip a PNG. The existing
  authenticated Kernel WebSocket attachment API stores immutable, actor-scoped
  snapshots addressed by SHA-256. The test used
  `config.attachments.put` from a trusted fixture client and
  `config.attachments.get` from both actual product renderers.
- The fixture Host binds an opaque handle to the current actor and one declared
  resource, checks scope before calling the Kernel, and verifies MIME, size and
  SHA-256 against the expected descriptor before passing data to the iframe.
  An incorrect handle/resource, an injected path, another actor's attachment
  lookup, a scope change during a read, corrupted bytes, and a closed handle
  do not yield bytes in the fixture. This is not an audit of the permanent bridge.
- The already-bounded attachment RPC uses Base64 from Kernel to trusted Host
  (1 MiB max per PNG). Host-to-iframe transfers an `ArrayBuffer` over a
  `MessagePort` and detaches it on the sender. The iframe renders a local
  Blob, revokes its URL, gets no Kernel credential, and has no native bridge.
  The 77-byte test proves transport and scoping, not large-deck performance.
- Desktop used the existing approach of a sandboxed `srcdoc` with an inline
  bootstrap. Real Web CSP rejected that bootstrap. Web passed with a
  fixture-only, same-origin static HTML/JS bootstrap inside an opaque-origin
  iframe, without loosening the app CSP. The production loading of arbitrary
  installed renderer code is not established by the static fixture.
- Sending the page note as an existing Coding text block preserves both the
  pre-existing draft and note in TUI history and model projection. Rich
  metadata alone must never be the only representation a client gets.

## Design decisions and remaining gate

V1 uses **Skill-driven publication**: the Skill triggers a render after it writes
the source. The Host only checks the currently selected source digest and
published index, marks stale when they differ, and swaps the revision only
when the complete replacement is available. No automatic Host render watcher.
Refreshing checks the existing index; re-rendering is a separate explicit action.

The test **also rejects a direct publish call from an actual Harness**:
`config.attachments.put` is not a Harness syscall. The current fixture uses a
trusted publisher, not the PPT Skill. Before building the product bridge,
verify a narrowly authorized publisher using existing Provider boundaries.
Do not pass the Host token into a Skill/shell, expose an arbitrary path read,
or open the attachment API directly to iframe code. Durable production
retention, revision ordering, and revocation generation (including leave/return)
still need implementation.
