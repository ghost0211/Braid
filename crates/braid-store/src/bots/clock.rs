//! Injectable clock abstraction, UTC day calculations, and ULID helpers for Bot persistence.

use std::sync::{
    Arc,
    atomic::{AtomicI64, AtomicU64, Ordering},
};
use std::time::{SystemTime, UNIX_EPOCH};

/// Number of milliseconds in one UTC calendar day.
pub const MS_PER_UTC_DAY: i64 = 86_400_000;

const CROCKFORD_BASE32: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static BOT_ULID_SEQ: AtomicU64 = AtomicU64::new(1);

/// Injectable millisecond clock for deterministic UTC day rollover and timeout testing.
pub trait BotClock: Send + Sync {
    /// Returns the current Unix epoch timestamp in milliseconds.
    fn now_ms(&self) -> i64;
}

/// Mutable atomic clock for deterministic tests across WP-155, WP-158, and WP-159.
#[derive(Debug)]
pub struct ManualBotClock {
    now_ms: AtomicI64,
}

impl ManualBotClock {
    /// Creates a manual clock initialized to `initial_ms` (Unix epoch milliseconds).
    pub const fn new(initial_ms: i64) -> Self {
        Self {
            now_ms: AtomicI64::new(initial_ms),
        }
    }

    /// Sets the clock to an explicit Unix epoch millisecond timestamp.
    pub fn set(&self, now_ms: i64) {
        self.now_ms.store(now_ms, Ordering::SeqCst);
    }

    /// Advances (or rewinds) the clock by `delta_ms` milliseconds and returns the new timestamp.
    pub fn advance_ms(&self, delta_ms: i64) -> i64 {
        self.now_ms
            .fetch_add(delta_ms, Ordering::SeqCst)
            .saturating_add(delta_ms)
    }

    /// Returns the currently stored timestamp.
    pub fn get(&self) -> i64 {
        self.now_ms.load(Ordering::SeqCst)
    }
}

impl BotClock for ManualBotClock {
    fn now_ms(&self) -> i64 {
        self.get()
    }
}

#[derive(Clone, Default)]
pub(super) enum BotClockSource {
    #[default]
    System,
    Fixed(i64),
    Shared(Arc<dyn BotClock>),
}

impl BotClockSource {
    pub(super) fn now_ms(&self) -> i64 {
        match self {
            Self::System => system_now_ms(),
            Self::Fixed(ts) => *ts,
            Self::Shared(clock) => clock.now_ms(),
        }
    }
}

pub(super) fn system_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Formats the UTC calendar date (`YYYY-MM-DD`) for a Unix epoch millisecond timestamp.
pub fn utc_day_from_ms(now_ms: i64) -> String {
    let days = now_ms.div_euclid(MS_PER_UTC_DAY);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Returns the Unix epoch millisecond timestamp of the next `00:00:00.000 UTC` boundary after `now_ms`.
pub fn next_utc_midnight_ms(now_ms: i64) -> i64 {
    let days = now_ms.div_euclid(MS_PER_UTC_DAY);
    (days + 1).saturating_mul(MS_PER_UTC_DAY)
}

/// Howard Hinnant's `civil_from_days`: converts days since 1970-01-01 to `(year, month, day)`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Generates a 26-character Crockford Base32 ULID anchored to `timestamp_ms`.
pub(super) fn generate_ulid_at(timestamp_ms: i64) -> String {
    let ts_ms = u64::try_from(timestamp_ms).unwrap_or(0) & ((1u64 << 48) - 1);
    let seq = BOT_ULID_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = u64::from(std::process::id());
    let mut state = ts_ms
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        .wrapping_add(seq.wrapping_mul(0xBF58_476D_1CE4_E5B9))
        .wrapping_add(pid.wrapping_mul(0x94D0_49BB_1331_11EB));
    let mut next_u64 = || {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    };
    let rand_hi = next_u64() & 0xFFFF;
    let rand_lo = next_u64();
    let value: u128 = (u128::from(ts_ms) << 80) | (u128::from(rand_hi) << 64) | u128::from(rand_lo);

    let mut chars = [0u8; 26];
    for (idx, slot) in chars.iter_mut().enumerate() {
        let shift = (25 - idx) * 5;
        let nibble = ((value >> shift) & 0x1F) as usize;
        *slot = CROCKFORD_BASE32[nibble];
    }
    String::from_utf8(chars.to_vec()).expect("ASCII ULID")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_day_and_midnight_handle_boundaries_and_leap_years() {
        assert_eq!(utc_day_from_ms(0), "1970-01-01");
        assert_eq!(next_utc_midnight_ms(0), MS_PER_UTC_DAY);

        // 2024-02-29 23:59:59.999 UTC (leap day)
        let leap_end = 19_782 * MS_PER_UTC_DAY + MS_PER_UTC_DAY - 1;
        assert_eq!(utc_day_from_ms(leap_end), "2024-02-29");
        assert_eq!(next_utc_midnight_ms(leap_end), 19_783 * MS_PER_UTC_DAY);
        assert_eq!(utc_day_from_ms(19_783 * MS_PER_UTC_DAY), "2024-03-01");

        // 2026-12-31 23:59:59.999 UTC -> 2027-01-01 00:00:00.000 UTC
        let year_end = 20_818 * MS_PER_UTC_DAY + MS_PER_UTC_DAY - 1;
        assert_eq!(utc_day_from_ms(year_end), "2026-12-31");
        assert_eq!(
            utc_day_from_ms(next_utc_midnight_ms(year_end)),
            "2027-01-01"
        );
    }

    #[test]
    fn ulid_is_26_crockford_chars_and_unique() {
        let a = generate_ulid_at(1_796_364_000_000);
        let b = generate_ulid_at(1_796_364_000_000);
        assert_eq!(a.len(), 26);
        assert_eq!(b.len(), 26);
        assert_ne!(a, b);
        assert!(a.bytes().all(|ch| CROCKFORD_BASE32.contains(&ch)));
    }
}
