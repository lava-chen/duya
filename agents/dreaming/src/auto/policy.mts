import { digest, fields, identifier } from "../model.mts";

const HOUR = 3_600_000;
export const AUTO_LEASE_MS = 45_000;
export const AUTO_SCAN_INTERVAL_MS = 5 * 60_000;

export function parseAutoDreamPolicy(raw: unknown) {
  const row = raw === undefined ? {} : fields(raw, "auto_dream");
  const positive = (key: string, fallback: number, maximum: number, minimum = 0) => {
    const value = row[key] ?? fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
      throw new Error(`Invalid auto_dream.${key}`);
    }
    return value;
  };
  if (row.enabled !== undefined && typeof row.enabled !== "boolean") throw new Error("Invalid auto_dream.enabled");
  const egress = row.egress_policy ?? "local_only";
  if (egress !== "local_only" && egress !== "approved_destination") throw new Error("Invalid auto_dream.egress_policy");
  if (row.publish_policy !== undefined && row.publish_policy !== "manual_review") throw new Error("Invalid auto_dream.publish_policy");
  const minSessions = positive("min_new_sessions", 3, 10, 1);
  if (!Number.isInteger(minSessions)) throw new Error("Invalid auto_dream.min_new_sessions");
  const approval = row.destination_approval;
  if (approval !== undefined && (typeof approval !== "string" || !/^[a-f0-9]{64}$/.test(approval))) {
    throw new Error("Invalid auto_dream.destination_approval");
  }
  return {
    enabled: row.enabled === true,
    profile: row.model_profile === undefined ? undefined : identifier(row.model_profile, "auto_dream.model_profile"),
    egress, approval, minSessions,
    idleMs: positive("min_idle_hours", 3, 720) * HOUR,
    intervalMs: positive("min_interval_hours", 24, 720) * HOUR,
    candidateTtlMs: positive("candidate_ttl_days", 30, 365, 1) * 24 * HOUR,
    maxWaitMs: positive("max_wait_days", 7, 90) * 24 * HOUR,
  };
}
export type AutoDreamPolicy = ReturnType<typeof parseAutoDreamPolicy>;

export type ModelDestination = {
  profile: string;
  provider: string;
  model: string;
  endpoint: string;
  localService: string | null;
  account?: string;
  routeOptions?: string;
};

export function destinationApproval(projectScope: string, route: ModelDestination) {
  return digest({ use: "automatic-coding-evidence/v1", projectScope, ...route });
}

export function authorizeAutoModel(projectScope: string, policy: AutoDreamPolicy, route: ModelDestination) {
  return Boolean(policy.profile === route.profile && (route.localService ||
    (policy.egress === "approved_destination" && policy.approval === destinationApproval(projectScope, route))));
}

export type AutoSkipReason = "disabled" | "model_unavailable" | "egress_not_approved" | "foreground_busy" | "candidate_pending" |
  "interval" | "backoff" | "scan_cooldown" | "no_increment" | "insufficient_sessions" | "lease_busy" |
  "baseline_changed" | "cancelled" | "failed";
export type AutoDecision =
  | { decision: "skip"; reason: AutoSkipReason; next_check_ms?: number }
  | { decision: "eligible"; sessions: number; windows: number }
  | { decision: "completed"; run_key: string; candidate_id: string | null };
