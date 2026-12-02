//! Exponential backoff calculation for actor crash recovery.

const BASE_BACKOFF_MS: i64 = 1_000;
const MAX_BACKOFF_MS: i64 = 60_000;

/// Computes crash backoff duration in milliseconds: `min(1_000 * 2^(n-1), 60_000)`.
pub fn compute_crash_backoff_ms(consecutive_failures: u32) -> i64 {
    let exp = consecutive_failures.saturating_sub(1).min(16);
    let factor = 1_i64.checked_shl(exp).unwrap_or(i64::MAX);
    BASE_BACKOFF_MS.saturating_mul(factor).min(MAX_BACKOFF_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_schedule_matches_spec() {
        assert_eq!(compute_crash_backoff_ms(1), 1_000);
        assert_eq!(compute_crash_backoff_ms(2), 2_000);
        assert_eq!(compute_crash_backoff_ms(3), 4_000);
        assert_eq!(compute_crash_backoff_ms(4), 8_000);
        assert_eq!(compute_crash_backoff_ms(5), 16_000);
        assert_eq!(compute_crash_backoff_ms(6), 32_000);
        assert_eq!(compute_crash_backoff_ms(7), 60_000);
        assert_eq!(compute_crash_backoff_ms(100), 60_000);
    }
}
