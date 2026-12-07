//! OpenCode external session history helpers and RFC 3339 timestamp parsing.

/// Logical source tag stored in `ExternalSessionInfo::source` for OpenCode sessions.
pub const SOURCE_OPENCODE: &str = "opencode";

/// Parses an RFC 3339 timestamp emitted by `opencode acp`'s `session/list`
/// (e.g. `"2026-12-07T12:25:22.503Z"` or with a `±HH:MM` offset) into Unix milliseconds.
pub fn timestamp_ms(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 20 {
        return None;
    }

    let number = |start: usize, end: usize| -> Option<i64> {
        let digits = trimmed.get(start..end)?;
        digits
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then_some(())?;
        digits.parse::<i64>().ok()
    };

    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }

    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let leap = |y: i64| y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days_per_month = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_per_month[month as usize - 1]
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut zone_start = 19;
    let mut millis = 0i64;
    if bytes.get(zone_start) == Some(&b'.') {
        zone_start += 1;
        let fraction = bytes[zone_start..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if fraction == 0 {
            return None;
        }
        for place in 0..fraction.min(3) {
            millis += i64::from(bytes[zone_start + place] - b'0') * [100, 10, 1][place];
        }
        zone_start += fraction;
    }

    let offset = match bytes.get(zone_start..)? {
        b"Z" | b"z" => 0,
        [sign @ (b'+' | b'-'), _, _, b':', _, _] => {
            let hours = number(zone_start + 1, zone_start + 3)?;
            let minutes = number(zone_start + 4, zone_start + 6)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            (hours * 3600 + minutes * 60) * if *sign == b'+' { 1 } else { -1 }
        }
        _ => return None,
    };

    let leap_years_through = |y: i64| y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400);
    let days = (year - 1970) * 365 + leap_years_through(year - 1) - leap_years_through(1969)
        + days_per_month[..month as usize - 1].iter().sum::<i64>()
        + day
        - 1;
    Some((days * 86_400 + hour * 3600 + minute * 60 + second - offset) * 1000 + millis)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_opencode_rfc3339_timestamps_and_rejects_invalid() {
        assert_eq!(
            timestamp_ms("2026-12-07T12:25:22.503Z"),
            Some(1_796_646_322_503)
        );
        assert_eq!(timestamp_ms("1970-01-01T08:00:00.123456+08:00"), Some(123));
        assert_eq!(
            timestamp_ms("2024-02-29T00:00:00Z"),
            Some(1_709_164_800_000)
        );
        assert_eq!(timestamp_ms("2025-02-29T00:00:00Z"), None);
        assert_eq!(timestamp_ms("not-a-timestamp"), None);
        assert_eq!(timestamp_ms("2026-12-07T12:25:22.Z"), None);
    }
}
