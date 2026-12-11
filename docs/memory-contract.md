# Semantic memory contract v1

This contract describes approved semantic memory represented as Wiki topics and
Notes. It does not define vector search or a structured preferences store;
those may use other versioned capability IDs. Its TypeScript definitions and
JSON Schemas are exported from `@duya-ai/harness-sdk/memory-contract`.

The capabilities are `duya.memory.read/v1`, `duya.memory.trace/v1` and
`duya.memory.propose/v1`. They are independently authorized. Declaring or
resolving a capability does not grant access. The trusted Host selects the
resource, grants actions and binds each Actor to authorized instances. A
Provider must validate the Actor identity supplied by the Kernel and the
binding for every request. A direct connection to a Provider socket is not an
authenticated Kernel invocation; the Host must keep that socket inaccessible
to Harness processes and their subprocesses.

`bindings` lists only the calling Actor's bindings and the actions authorized
for each. A proposal-only or trace-only consumer discovers routing metadata
through its own contract's optional `bindings` action; it does not acquire a
read slot or access to startup summaries and published notes. Existing clients
continue to discover through the read slot when it is authorized. A binding consists of an opaque `binding_id`, a scope kind and an
opaque scope ID. Every other operation requires that ID. IDs are routing keys,
not file paths or proof of authorization. A caller can use several bindings,
but results from different bindings are never implicitly combined; callers
that aggregate them retain the binding identity alongside each result.
Providers can include `revocation_epoch` in each binding. It is the current
generation for that scope and changes when memory is revoked. A client that
caches startup text must compare this generation before each new model request
and discard its cached text if the generation changes or cannot be verified.
Providers that omit this additive v1 field remain usable for retrieval; Coding
does not inject their startup text into a persistent session prompt.

| Action | Request | Result |
| --- | --- | --- |
| `bindings` | `{}` | Authorized binding metadata. |
| `startup` | `binding_id`, optional `max_bytes` (1–4096 UTF-8 bytes) | Summary, version and revocation epoch pinned by the Host for this session. |
| `wiki` | `binding_id`, `query` | Matching approved topic index and current version. |
| `page` | `binding_id`, `topic` | Approved topic notes, synthesis and links, or `null`. |
| `note` | `binding_id`, `entry_id` | Approved note and public evidence references, or `null`. |
| `trace` | `binding_id`, `query` | Bounded sanitized evidence matches; requires separate trace permission. |
| `propose` | `binding_id`, `key`, `category`, `value`, `session_id`, `entry_id`, `quote` | Candidate ID awaiting human review; requires separate proposal permission and authorized evidence. |

Only `startup` is session-pinned. Search and detail actions use the current
approved version so an ongoing session can discover newly approved memory.
Revocation takes precedence over a previously issued snapshot: a snapshot not
yet returned must be cleared, and a later request for a previously returned
snapshot fails with `VERSION_EXPIRED`. A prompt already delivered to a model
cannot be recalled. A check before dispatch cannot recall a request already
in flight. Providers enforce byte limits in addition to the JSON
Schema character limits.

Errors have the following semantic codes: `PERMISSION_DENIED` for a denied
action, `SCOPE_DENIED` for a scope mismatch, `VERSION_EXPIRED` for an invalid
snapshot, `INVALID_ARGUMENT` for malformed requests, `PLUGIN_DISABLED` when
the Host knows the plugin is disabled, and `PROVIDER_UNAVAILABLE` for an
unavailable or timed-out provider. Kernel transport errors retain their Kernel
code; a provider may carry the semantic code in `details.memory_code`.
Absence of a binding is not an error during discovery. Callers must not infer
that a missing binding is authorized merely because a manifest declares it.

The major version identifies the wire contract. New optional fields and
additional error details may be added within v1; consumers must tolerate
unknown output fields. Breaking changes require a new capability major version.
An implementation must not silently promote an optional action or an
unapproved note into a read grant.

## Session evidence draft

`duya.session-evidence/v1` records the Harness, Actor, session and project
scope, an inclusive entry-sequence watermark, the applied redaction policy and
count, and completed turns containing original entry IDs, sequences and
bounded text. The Host verifies that all identities, entry references,
watermarks, completed turns and project scope match its authoritative session
records; a Harness-provided scope is never authorization. Unknown Harnesses
are not collected without a registered export adapter and explicit user
authorization. The Host enforces an overall 2 MiB UTF-8 serialized limit and
redaction before any model request, in addition to schema limits. This schema
is an interoperability draft until the Host exporter and validation are
connected.
