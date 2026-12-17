# Desktop local session recovery

There are three separate steps: start or reconnect to the local Kernel, restore the session's runtime registration, and deliver a message. A healthy endpoint or a persisted inbox receipt does not mean an Actor is ready to process a turn.

## Restart failure

A protected Coding session stores a reference to a private per-session template. The Actor and inbox are durable, but template registration and its connection-scoped memory provider live in the Host. After a restart, a missing template prevents the Kernel from leasing the Actor. Retrying in this state only adds more inbox records.

For a protected Coding session, submitting a draft now calls the trusted local Desktop host. It obtains the current Kernel endpoint, conditionally re-registers the same isolated template and scoped provider, then delivers the new message using a stable retry key. The chat no longer presents a manual session-recovery banner. A blocked send leaves the draft intact. Older unverified queued messages are not replayed; recovery requires a clean creation or a contiguous journal with no other admissions since a verified idle park. The user must choose how to handle a backlog separately.

Before re-registering a template Desktop checks the original local workspace, present authorization, exact Contract slots, current grants, and isolation. A connection close discards old Host-owned registrations, not session data. Desktop reconnects the view when the accepted send used a replacement endpoint. Remote sessions and ordinary Coding are not routed through the protected-session path.

Remaining hardening: durable outbox across app crashes, a first-class Kernel API for finding and resolving pending inbox items without replay, arrival races across multiple clients, and wider offline coverage for other Harnesses. Do not deduplicate legacy messages by their text.

Acceptance: stop the local Kernel while Desktop remains open, send once, and receive a reply from the same Actor. Repeat with a connection drop after admission, two concurrent sends, revoked memory permission, and an inherited old queue. Verify one admission per stable message ID, no repeated tool effects, and no automatic processing of the legacy backlog.
