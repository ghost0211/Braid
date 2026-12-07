/// Parses the RFC 3339 timestamps emitted by agy, including fractional seconds and offsets.
pub(crate) fn timestamp_ms(value: &str) -> Option<i64> {
    let number = |start, end| {
        let digits: &str = value.get(start..end)?;
        digits
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then_some(())?;
        digits.parse::<i64>().ok()
    };
    let bytes = value.as_bytes();
    for (index, separator) in [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')] {
        if bytes.get(index) != Some(&separator) {
            return None;
        }
    }
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let leap = |year| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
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
    let mut millis = 0;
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
        b"Z" => 0,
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
    let leap_years_through =
        |year: i64| year.div_euclid(4) - year.div_euclid(100) + year.div_euclid(400);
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
    fn parses_zoned_timestamps_and_ignores_invalid_values() {
        assert_eq!(timestamp_ms("1970-01-01T08:00:00.123456+08:00"), Some(123));
        assert_eq!(
            timestamp_ms("2024-02-29T00:00:00Z"),
            Some(1_709_164_800_000)
        );
        assert_eq!(timestamp_ms("2025-02-29T00:00:00Z"), None);
        assert_eq!(timestamp_ms("2025-12-07T00:00:00.�"), None);
    }
}
