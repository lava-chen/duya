import { z } from "zod";

export const REVIEW_KINDS = ["clarity", "consistency", "structure"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type WritingSuggestionKind = ReviewKind | "inline_draft";

export const DISMISSAL_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1_000;
export const PROMOTION_MIN_ACCEPTANCES = 2;
const MAX_DISMISSALS = 128;
const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
const kindSchema = z.enum(REVIEW_KINDS);
const profileSchema = z.strictObject({
  version: z.literal(1),
  dismissals: z.array(z.strictObject({
    key: keySchema,
    until: z.number().int().nonnegative(),
  })).max(MAX_DISMISSALS),
  evidence: z.array(z.strictObject({
    kind: kindSchema,
    keys: z.array(keySchema).min(1).max(PROMOTION_MIN_ACCEPTANCES),
  })).max(REVIEW_KINDS.length),
  promoted: z.array(kindSchema).max(REVIEW_KINDS.length),
}).refine(({ dismissals, evidence, promoted }) => (
  new Set(dismissals.map(({ key }) => key)).size === dismissals.length &&
  new Set(evidence.map(({ kind }) => kind)).size === evidence.length &&
  evidence.every(({ keys }) => new Set(keys).size === keys.length) &&
  new Set(promoted).size === promoted.length &&
  promoted.every((kind) => evidence.some((entry) =>
    entry.kind === kind && entry.keys.length >= PROMOTION_MIN_ACCEPTANCES))
));

export type WritingProfile = Readonly<{
  version: 1;
  dismissals: readonly Readonly<{ key: string; until: number }>[];
  evidence: readonly Readonly<{ kind: ReviewKind; keys: readonly string[] }>[];
  promoted: readonly ReviewKind[];
}>;

export interface WritingFeedbackTarget {
  readonly kind: WritingSuggestionKind;
  readonly feedback_key: string;
}

export function createWritingProfile(): WritingProfile {
  return { version: 1, dismissals: [], evidence: [], promoted: [] };
}

/** Parse decoded JSON from caller-owned storage. Invalid snapshots are not partially loaded. */
export function parseWritingProfile(value: unknown): WritingProfile | null {
  const parsed = profileSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function isWritingSuggestionCoolingDown(
  profile: WritingProfile,
  target: WritingFeedbackTarget,
  nowMs: number,
): boolean {
  return profile.dismissals.some(({ key, until }) => key === target.feedback_key && nowMs < until);
}

/** Call only for explicit user dismissal. Never store document text or model prose. */
export function dismissWritingSuggestion(
  profile: WritingProfile,
  target: WritingFeedbackTarget,
  nowMs: number,
): WritingProfile {
  const until = nowMs + DISMISSAL_COOLDOWN_MS;
  if (!keySchema.safeParse(target.feedback_key).success ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(until)) return profile;
  const active = profile.dismissals.filter(({ key, until }) => key !== target.feedback_key && until > nowMs);
  const previous = profile.dismissals.find(({ key }) => key === target.feedback_key);
  return {
    ...profile,
    dismissals: [...active.slice(-(MAX_DISMISSALS - 1)), {
      key: target.feedback_key,
      until: Math.max(until, previous?.until ?? 0),
    }],
  };
}

/** Only an explicit user acceptance counts, once per stable target. Drafts are never learned. */
export function acceptWritingSuggestion(
  profile: WritingProfile,
  target: WritingFeedbackTarget,
): WritingProfile {
  const parsedKind = kindSchema.safeParse(target.kind);
  if (!parsedKind.success || !keySchema.safeParse(target.feedback_key).success) return profile;
  const kind = parsedKind.data;
  const keys = profile.evidence.find((entry) => entry.kind === kind)?.keys ?? [];
  if (keys.includes(target.feedback_key) || keys.length >= PROMOTION_MIN_ACCEPTANCES) return profile;
  return {
    ...profile,
    evidence: [...profile.evidence.filter((entry) => entry.kind !== kind), {
      kind,
      keys: [...keys, target.feedback_key],
    }],
  };
}

/** Confirm a preference explicitly. Even promoted preferences can only steer L2 review. */
export function promoteWritingPreference(profile: WritingProfile, kind: ReviewKind): WritingProfile {
  if (profile.promoted.includes(kind) || !profile.evidence.some((entry) =>
    entry.kind === kind && entry.keys.length >= PROMOTION_MIN_ACCEPTANCES)) return profile;
  return { ...profile, promoted: [...profile.promoted, kind] };
}
