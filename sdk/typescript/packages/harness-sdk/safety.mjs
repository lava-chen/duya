import crypto from "node:crypto";

const LEASE_LOST_CODES = new Set(["STALE_EPOCH", "LEASE_EXPIRED"]);

/**
 * Returns true when an error indicates the harness no longer owns its actor lease.
 * Callers must stop issuing side effects or retries when this happens.
 */
export function isLeaseLostError(err) {
  return Boolean(err && typeof err === "object" && LEASE_LOST_CODES.has(err.code));
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    // Match JSON.stringify omission semantics so structurally equivalent objects hash identically.
    if (v === undefined) continue;
    out[key] = canonicalize(v);
  }
  return out;
}

/**
 * Builds a deterministic SHA-256 idempotency key from resource, action, and canonicalized args.
 * Optional non-empty `scope` prefixes the digest to isolate keys across turns or workflows.
 */
export function createDeterministicIdempotencyKey(resource, action, args, scope) {
  const canonical = JSON.stringify(canonicalize({ resource, action, args }));
  const digest = crypto.createHash("sha256").update(canonical).digest("hex");
  if (typeof scope === "string" && scope.length > 0) {
    return `${scope}:${digest}`;
  }
  return digest;
}

function assertNonNegativeSeq(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function extractSeq(messageOrSeq) {
  if (typeof messageOrSeq === "number") {
    return assertNonNegativeSeq(messageOrSeq, "seq");
  }
  if (
    messageOrSeq !== null &&
    typeof messageOrSeq === "object" &&
    !Array.isArray(messageOrSeq) &&
    Object.hasOwn(messageOrSeq, "seq")
  ) {
    return assertNonNegativeSeq(messageOrSeq.seq, "message.seq");
  }
  throw new TypeError("ack() requires a non-negative safe integer seq or a message object with an integer seq");
}

function mergeAckedSeqs(tracked, explicit) {
  const merged = new Set(tracked);
  if (explicit !== undefined) {
    if (!Array.isArray(explicit)) {
      throw new TypeError("ackedSeqs must be an array of non-negative safe integers");
    }
    for (const seq of explicit) {
      merged.add(assertNonNegativeSeq(seq, "ackedSeqs entry"));
    }
  }
  return Array.from(merged).sort((a, b) => a - b);
}

/**
 * Tracks exact acknowledged message sequence numbers and optimistic checkpoint progression
 * across a turn. On commit/park failure, state is preserved so the caller can handle conflicts.
 */
export function createTurnTracker(initialCheckpointSeq = 0) {
  let checkpointSeq = assertNonNegativeSeq(initialCheckpointSeq, "initialCheckpointSeq");
  const acked = new Set();

  function applyReply(reply) {
    acked.clear();
    if (
      reply !== null &&
      typeof reply === "object" &&
      typeof reply.cp_seq === "number" &&
      Number.isSafeInteger(reply.cp_seq) &&
      reply.cp_seq >= 0
    ) {
      checkpointSeq = reply.cp_seq;
    }
  }

  return {
    get checkpointSeq() {
      return checkpointSeq;
    },
    get ackedSeqs() {
      return Array.from(acked).sort((a, b) => a - b);
    },
    ack(messageOrSeq) {
      acked.add(extractSeq(messageOrSeq));
    },
    async commit(conn, input = {}) {
      const ackedSeqs = mergeAckedSeqs(acked, input.ackedSeqs);
      const reply = await conn.commit({
        ...input,
        expectedCheckpointSeq: checkpointSeq,
        ackedSeqs,
      });
      applyReply(reply);
      return reply;
    },
    async park(conn, input = {}) {
      const ackedSeqs = mergeAckedSeqs(acked, input.ackedSeqs);
      const reply = await conn.park({
        ...input,
        expectedCheckpointSeq: checkpointSeq,
        ackedSeqs,
      });
      applyReply(reply);
      return reply;
    },
    resetAcks() {
      acked.clear();
    },
  };
}

/**
 * Bootstraps a harness connection and reconciles every unresolved effect sequentially
 * before the harness starts accepting new work.
 */
export async function reconcileOnBootstrap(conn, handler) {
  const bootstrap = await conn.bootstrap();
  const unresolved = Array.isArray(bootstrap.unresolved_effects)
    ? bootstrap.unresolved_effects
    : [];
  const results = [];
  for (const effect of unresolved) {
    results.push(await handler(effect, conn));
  }
  return {
    bootstrap,
    reconciledCount: unresolved.length,
    results,
  };
}
