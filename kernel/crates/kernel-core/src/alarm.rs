//! Pure Alarm trigger evaluation (At / Delay / Interval / 5-field UTC Cron).

use kernel_protocol::{AlarmTrigger, KernelError, KernelErrorCode, TimestampMs};

/// Reserved alarm key representing an anonymous one-shot `park(wake_at_ms)` timer
/// so `park(wake_at_ms)` and named alarms share a single unified scheduler table.
pub const PARK_WAKE_ALARM_KEY: &str = "__park_wake__";

/// Computes the initial fire timestamp (UTC epoch ms) for a newly scheduled alarm.
pub fn compute_initial_fire_ms(
    trigger: &AlarmTrigger,
    now_ms: TimestampMs,
) -> Result<TimestampMs, KernelError> {
    match trigger {
        AlarmTrigger::At { timestamp_ms } => Ok(*timestamp_ms),
        AlarmTrigger::Delay { delay_ms } => Ok(now_ms.saturating_add(*delay_ms as i64)),
        AlarmTrigger::Interval { interval_ms } => {
            if *interval_ms == 0 {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "alarm interval_ms must be > 0",
                ));
            }
            Ok(now_ms.saturating_add(*interval_ms as i64))
        }
        AlarmTrigger::Cron { expression } => next_cron_fire_ms(expression, now_ms),
    }
}

/// Computes the next fire timestamp after an alarm has fired, or `None` for one-shot alarms.
pub fn compute_next_fire_ms(
    trigger: &AlarmTrigger,
    fired_at_ms: TimestampMs,
    now_ms: TimestampMs,
) -> Result<Option<TimestampMs>, KernelError> {
    match trigger {
        AlarmTrigger::At { .. } | AlarmTrigger::Delay { .. } => Ok(None),
        AlarmTrigger::Interval { interval_ms } => {
            if *interval_ms == 0 {
                return Err(KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    "alarm interval_ms must be > 0",
                ));
            }
            let base = fired_at_ms.max(now_ms);
            Ok(Some(base.saturating_add(*interval_ms as i64)))
        }
        AlarmTrigger::Cron { expression } => {
            let next = next_cron_fire_ms(expression, fired_at_ms.max(now_ms))?;
            Ok(Some(next))
        }
    }
}

struct CronSchedule {
    minutes: [bool; 60],
    hours: [bool; 24],
    dom: [bool; 32],
    months: [bool; 13],
    dow: [bool; 7],
}

fn parse_cron_field(field: &str, min: usize, max: usize, out: &mut [bool]) -> Result<(), KernelError> {
    if field.trim().is_empty() {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            "empty cron field",
        ));
    }
    for part in field.split(',') {
        let (range_part, step) = match part.split_once('/') {
            Some((lhs, rhs)) => {
                let s: usize = rhs.parse().map_err(|_| {
                    KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        format!("invalid cron step '{rhs}'"),
                    )
                })?;
                if s == 0 {
                    return Err(KernelError::new(
                        KernelErrorCode::InvalidArgument,
                        "cron step must be > 0",
                    ));
                }
                (lhs, s)
            }
            None => (part, 1),
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            let s: usize = a.parse().map_err(|_| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid cron range start '{a}'"),
                )
            })?;
            let e: usize = b.parse().map_err(|_| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid cron range end '{b}'"),
                )
            })?;
            (s, e)
        } else {
            let v: usize = range_part.parse().map_err(|_| {
                KernelError::new(
                    KernelErrorCode::InvalidArgument,
                    format!("invalid cron value '{range_part}'"),
                )
            })?;
            (v, v)
        };

        if start < min || end > max || start > end {
            return Err(KernelError::new(
                KernelErrorCode::InvalidArgument,
                format!("cron range {start}-{end} out of bounds [{min}, {max}]"),
            ));
        }
        let mut cur = start;
        while cur <= end {
            let idx = if max == 7 && cur == 7 { 0 } else { cur };
            if idx < out.len() {
                out[idx] = true;
            }
            cur += step;
        }
    }
    Ok(())
}

fn parse_cron(expr: &str) -> Result<CronSchedule, KernelError> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err(KernelError::new(
            KernelErrorCode::InvalidArgument,
            format!("cron expression must have 5 fields, got {}", parts.len()),
        ));
    }
    let mut sched = CronSchedule {
        minutes: [false; 60],
        hours: [false; 24],
        dom: [false; 32],
        months: [false; 13],
        dow: [false; 7],
    };
    parse_cron_field(parts[0], 0, 59, &mut sched.minutes)?;
    parse_cron_field(parts[1], 0, 23, &mut sched.hours)?;
    parse_cron_field(parts[2], 1, 31, &mut sched.dom)?;
    parse_cron_field(parts[3], 1, 12, &mut sched.months)?;
    parse_cron_field(parts[4], 0, 7, &mut sched.dow)?;
    Ok(sched)
}

/// Converts UTC days since Unix epoch (1970-01-01) into `(year, month 1..=12, day 1..=31, dow 0=Sun..=6)`.
fn civil_from_days(days: i64) -> (i64, usize, usize, usize) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    // 1970-01-01 was Thursday (4)
    let dow = (days + 4).rem_euclid(7) as usize;
    (year, m as usize, d as usize, dow)
}

/// Computes the next strictly-future UTC timestamp (ms) matching a 5-field cron expression.
pub fn next_cron_fire_ms(expression: &str, after_ms: TimestampMs) -> Result<TimestampMs, KernelError> {
    let sched = parse_cron(expression)?;
    // Advance to the start of the next whole minute strictly after `after_ms`.
    let mut minute_epoch = after_ms.div_euclid(60_000) + 1;
    // Scan up to 366 days (~527,040 minutes).
    for _ in 0..(366 * 24 * 60) {
        let day = minute_epoch.div_euclid(1440);
        let min_of_day = minute_epoch.rem_euclid(1440) as usize;
        let hour = min_of_day / 60;
        let minute = min_of_day % 60;
        let (_, month, dom, dow) = civil_from_days(day);

        if !sched.months[month] || !sched.dom[dom] || !sched.dow[dow] {
            // Skip ahead to start of next UTC day.
            minute_epoch = (day + 1) * 1440;
            continue;
        }
        if !sched.hours[hour] {
            minute_epoch = day * 1440 + ((hour as i64) + 1) * 60;
            continue;
        }
        if sched.minutes[minute] {
            return Ok(minute_epoch * 60_000);
        }
        minute_epoch += 1;
    }

    Err(KernelError::new(
        KernelErrorCode::InvalidArgument,
        format!("cron expression '{expression}' has no match within 366 days"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_at_delay_interval_and_cron() {
        assert_eq!(
            compute_initial_fire_ms(&AlarmTrigger::At { timestamp_ms: 5000 }, 1000).unwrap(),
            5000
        );
        assert_eq!(
            compute_initial_fire_ms(&AlarmTrigger::Delay { delay_ms: 2500 }, 1000).unwrap(),
            3500
        );
        assert!(compute_initial_fire_ms(&AlarmTrigger::Interval { interval_ms: 0 }, 1000).is_err());

        // 1970-01-01 00:00:00 UTC -> next "*/15 * * * *" is 00:15:00 UTC (900_000 ms)
        let next = compute_initial_fire_ms(
            &AlarmTrigger::Cron {
                expression: "*/15 * * * *".into(),
            },
            0,
        )
        .unwrap();
        assert_eq!(next, 15 * 60_000);
    }
}
