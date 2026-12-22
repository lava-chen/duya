export const DEFAULT_ENVELOPE_TAGS = [
  "cross-agent-message",
  "worker-report",
  "coordinator-state",
  "assignment_contract",
  "runtime-guard",
  "discarded_response",
] as const;

export type CrossAgentRelation = "dispatched_worker" | "parent_agent" | "peer_session";

export interface CrossAgentEnvelopeInput {
  fromActorId: string;
  fromLabel?: string;
  relation: CrossAgentRelation;
  body: string;
  isCoordinator?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildEnvelopeTagPattern(extraTags?: readonly string[]): RegExp {
  const tags = new Set<string>(DEFAULT_ENVELOPE_TAGS);
  if (extraTags) {
    for (const raw of extraTags) {
      const trimmed = raw.trim();
      if (trimmed) tags.add(trimmed);
    }
  }
  const alternation = Array.from(tags, escapeRegExp).join("|");
  // Match the leading "<" of opening/closing envelope tags (allowing optional
  // whitespace after "<" or "/") so untrusted text cannot close the outer
  // wrapper or forge a sibling envelope block.
  return new RegExp(`<(?=\\s*(?:\\/\\s*)?(?:${alternation})(?=[\\s/>]|$))`, "gi");
}

const DEFAULT_ENVELOPE_TAG_PATTERN = buildEnvelopeTagPattern();

/**
 * Escape XML attribute delimiters and collapse control whitespace so sender
 * metadata cannot break out of quoted envelope attributes.
 */
export function escapeXmlAttr(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Neutralize known envelope tag boundaries inside untrusted agent text by
 * replacing the leading `<` with `&lt;`.
 */
export function neutralizeEnvelopeTags(text: string, extraTags?: readonly string[]): string {
  if (!text.includes("<")) return text;
  const pattern = extraTags?.length ? buildEnvelopeTagPattern(extraTags) : DEFAULT_ENVELOPE_TAG_PATTERN;
  return text.replace(pattern, "&lt;");
}

function buildReplyRoutingNote(relation: CrossAgentRelation, isCoordinator: boolean): string {
  switch (relation) {
    case "dispatched_worker":
      return isCoordinator
        ? "Reply routing: This message is from a dispatched worker. Synthesize the result or dispatch follow-up work only if needed. Do not send thanks or acknowledgments."
        : "Reply routing: This message is from a dispatched worker. Send a follow-up only if additional work is needed. Do not send thanks or acknowledgments.";
    case "parent_agent":
      return isCoordinator
        ? "Reply routing: This message is from your parent agent. Incorporate this directive and report back only with substantive updates or completion. Do not send thanks or acknowledgments."
        : "Reply routing: This message is from your parent agent. Report back to your parent only with substantive updates, blockers, or final results. Do not send thanks or acknowledgments.";
    case "peer_session":
      return isCoordinator
        ? "Reply routing: This message is from a peer session. Coordinate back only if it affects your active plan or requires a substantive decision. Do not send thanks or acknowledgments."
        : "Reply routing: This message is from a peer session. Reply to the peer only if a substantive answer or coordination is required. Do not send thanks or acknowledgments.";
  }
}

/**
 * Wrap untrusted cross-agent message content in a neutralized XML envelope
 * with explicit reply-routing and anti-ping-pong guidance outside the body.
 */
export function formatCrossAgentEnvelope(input: CrossAgentEnvelopeInput): string {
  const attrs = [
    `from_actor_id="${escapeXmlAttr(input.fromActorId)}"`,
    ...(input.fromLabel ? [`from_label="${escapeXmlAttr(input.fromLabel)}"`] : []),
    `relation="${escapeXmlAttr(input.relation)}"`,
  ];
  const safeBody = neutralizeEnvelopeTags(input.body);
  const note = buildReplyRoutingNote(input.relation, input.isCoordinator === true);
  return `<cross-agent-message ${attrs.join(" ")}>\n${safeBody}\n</cross-agent-message>\n${note}`;
}
