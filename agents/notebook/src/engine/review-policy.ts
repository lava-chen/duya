export const FAST_DEBOUNCE_MS = 400;
export const SLOW_IDLE_MS = 18_000;
export const SLOW_REVIEW_MAX_CHARS = 16_000;
export const SLOW_REVIEW_MAX_LINES = 400;

export function canReviewWholeNote(text: string): boolean {
  return Boolean(text.trim()) && text.length <= SLOW_REVIEW_MAX_CHARS &&
    text.split(/\r\n|\n|\r/).length <= SLOW_REVIEW_MAX_LINES;
}

// A whole structured model reply must fit, not just the time to first token.
export const FAST_MODEL_TIMEOUT_MS = 9_000;
export const FAST_AUDIT_TIMEOUT_MS = FAST_MODEL_TIMEOUT_MS + 2_000;
export const SLOW_MODEL_TIMEOUT_MS = 30_000;
export const SLOW_AUDIT_TIMEOUT_MS = SLOW_MODEL_TIMEOUT_MS + 5_000;

export function hasReviewBudget(before: string, after: string): boolean {
  if (before === after) return false;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start &&
    before[before.length - end - 1] === after[after.length - end - 1]) end++;
  const removed = before.slice(start, before.length - end);
  const inserted = after.slice(start, after.length - end);
  return Math.max(removed.length, inserted.length) >= 120 ||
    Math.max(removed.split("\n").length, inserted.split("\n").length) >= 3 ||
    /(?:^|\n)\s*(?:\/\/ai\s|\?\?\s)/m.test(after);
}
