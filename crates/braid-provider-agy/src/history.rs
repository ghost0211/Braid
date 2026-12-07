use std::path::{Path, PathBuf};

use crate::AgyConfig;

/// Logical source tag for Antigravity CLI sessions (`~/.gemini/antigravity-cli`).
pub const SOURCE_ANTIGRAVITY_CLI: &str = "antigravity-cli";

/// Logical source tag for Antigravity Desktop sessions (`~/.gemini/antigravity`).
pub const SOURCE_ANTIGRAVITY_DESKTOP: &str = "antigravity-desktop";

/// Namespace prefix encoded onto Antigravity Desktop session IDs (`desktop:<raw_session_id>`).
pub const DESKTOP_SESSION_PREFIX: &str = "desktop:";

/// Default `--app-data-dir` value targeting Antigravity Desktop storage.
pub const DEFAULT_DESKTOP_APP_DATA_DIR: &str = "antigravity";

/// Optional environment variable overriding Antigravity Desktop directory discovery.
pub const DESKTOP_APP_DATA_DIR_ENV: &str = "BRAID_AGY_DESKTOP_APP_DATA_DIR";

/// Encodes a raw Antigravity Desktop ACP session ID with the stable `desktop:` prefix.
pub fn encode_desktop_session_id(raw_id: &str) -> String {
    format!("{DESKTOP_SESSION_PREFIX}{raw_id}")
}

/// Strips the `desktop:` namespace prefix from a persisted `provider_session_id`, if present.
pub fn strip_desktop_session_prefix(provider_session_id: &str) -> Option<&str> {
    provider_session_id.strip_prefix(DESKTOP_SESSION_PREFIX)
}

/// Returns `true` if `args` already explicitly configure `--app-data-dir` or `--app_data_dir`.
pub fn has_explicit_app_data_dir(args: &[String]) -> bool {
    args.iter().any(|arg| {
        matches!(arg.as_str(), "--app-data-dir" | "--app_data_dir")
            || arg.starts_with("--app-data-dir=")
            || arg.starts_with("--app_data_dir=")
    })
}

/// Removes any explicit `--app-data-dir` / `--app_data_dir` flag and value pairs from `args`.
pub fn strip_app_data_dir_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if matches!(arg.as_str(), "--app-data-dir" | "--app_data_dir") {
            let _ = iter.next();
            continue;
        }
        if arg.starts_with("--app-data-dir=") || arg.starts_with("--app_data_dir=") {
            continue;
        }
        out.push(arg.clone());
    }
    out
}

fn default_desktop_data_dir_path() -> Option<PathBuf> {
    if let Some(base) = directories::BaseDirs::new() {
        return Some(
            base.home_dir()
                .join(".gemini")
                .join(DEFAULT_DESKTOP_APP_DATA_DIR),
        );
    }
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    } else {
        std::env::var_os("HOME")
    };
    home.map(|dir| {
        PathBuf::from(dir)
            .join(".gemini")
            .join(DEFAULT_DESKTOP_APP_DATA_DIR)
    })
}

fn desktop_app_data_dir_override(config: &AgyConfig) -> Option<String> {
    if let Some(value) = config.desktop_app_data_dir.as_deref() {
        return Some(value.to_string());
    }
    if let Some((_, value)) = config.env.iter().rev().find(|(key, _)| {
        if cfg!(windows) {
            key.eq_ignore_ascii_case(DESKTOP_APP_DATA_DIR_ENV)
        } else {
            key == DESKTOP_APP_DATA_DIR_ENV
        }
    }) {
        return Some(value.clone());
    }
    std::env::var(DESKTOP_APP_DATA_DIR_ENV).ok()
}

/// Detects whether Antigravity Desktop history scanning should be enabled and returns
/// the `--app-data-dir` argument value to pass to `agy acp`.
pub fn detect_desktop_app_data_dir(
    config: &AgyConfig,
    spec_extra_args: &[String],
) -> Option<String> {
    let default_dir = default_desktop_data_dir_path();
    detect_desktop_app_data_dir_with_default(config, spec_extra_args, default_dir.as_deref())
}

fn detect_desktop_app_data_dir_with_default(
    config: &AgyConfig,
    spec_extra_args: &[String],
    default_dir: Option<&Path>,
) -> Option<String> {
    if config.is_remote() {
        return None;
    }
    if has_explicit_app_data_dir(&config.extra_args) || has_explicit_app_data_dir(spec_extra_args) {
        return None;
    }
    if let Some(override_val) = desktop_app_data_dir_override(config) {
        let trimmed = override_val.trim();
        if trimmed.is_empty() {
            return None;
        }
        let path = Path::new(trimmed);
        if path.is_absolute() {
            return path.is_dir().then(|| trimmed.to_string());
        }
        return Some(trimmed.to_string());
    }
    default_dir
        .filter(|path| path.is_dir())
        .map(|_| DEFAULT_DESKTOP_APP_DATA_DIR.to_string())
}

/// Resolves the `--app-data-dir` argument value for an already-persisted `desktop:<id>` session.
pub fn desktop_app_data_dir_for_session(config: &AgyConfig) -> String {
    if let Some(override_val) = desktop_app_data_dir_override(config) {
        let trimmed = override_val.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_DESKTOP_APP_DATA_DIR.to_string()
}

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
    fn encodes_and_strips_desktop_session_prefix() {
        let encoded = encode_desktop_session_id("abc-123");
        assert_eq!(encoded, "desktop:abc-123");
        assert_eq!(strip_desktop_session_prefix(&encoded), Some("abc-123"));
        assert_eq!(strip_desktop_session_prefix("abc-123"), None);
    }

    #[test]
    fn detects_and_strips_explicit_app_data_dir_flags() {
        assert!(has_explicit_app_data_dir(&[
            "--app-data-dir".into(),
            "custom".into()
        ]));
        assert!(has_explicit_app_data_dir(&["--app-data-dir=custom".into()]));
        assert!(has_explicit_app_data_dir(&[
            "--app_data_dir".into(),
            "custom".into()
        ]));
        assert!(has_explicit_app_data_dir(&["--app_data_dir=custom".into()]));
        assert!(!has_explicit_app_data_dir(&["--verbose".into()]));

        let stripped = strip_app_data_dir_args(&[
            "--verbose".into(),
            "--app-data-dir".into(),
            "custom".into(),
            "--app_data_dir=other".into(),
            "--disable-telemetry".into(),
        ]);
        assert_eq!(stripped, vec!["--verbose", "--disable-telemetry"]);
    }

    #[test]
    fn desktop_discovery_gates_on_extra_args_override_and_directory_presence() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("antigravity");
        std::fs::create_dir_all(&existing).unwrap();
        let missing = dir.path().join("missing-antigravity");

        // Auto-detect enables desktop source when default dir exists, and skips when missing.
        let default_cfg = AgyConfig::new();
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&default_cfg, &[], Some(&existing)),
            Some(DEFAULT_DESKTOP_APP_DATA_DIR.to_string())
        );
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&default_cfg, &[], Some(&missing)),
            None
        );

        // Explicit --app-data-dir in config or spec disables desktop scanning.
        let explicit_arg_cfg =
            AgyConfig::new().with_extra_args(vec!["--app-data-dir".into(), "work".into()]);
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&explicit_arg_cfg, &[], Some(&existing)),
            None
        );
        assert_eq!(
            detect_desktop_app_data_dir_with_default(
                &default_cfg,
                &["--app_data_dir=work".into()],
                Some(&existing)
            ),
            None
        );

        // Config overrides: empty disables, relative enables directly, absolute requires existing dir.
        let disabled_cfg = AgyConfig::new().with_desktop_app_data_dir("");
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&disabled_cfg, &[], Some(&existing)),
            None
        );
        let named_cfg = AgyConfig::new().with_desktop_app_data_dir("antigravity");
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&named_cfg, &[], Some(&missing)),
            Some("antigravity".to_string())
        );
        let existing_abs_cfg =
            AgyConfig::new().with_desktop_app_data_dir(existing.to_string_lossy().into_owned());
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&existing_abs_cfg, &[], None),
            Some(existing.to_string_lossy().into_owned())
        );
        let missing_abs_cfg =
            AgyConfig::new().with_desktop_app_data_dir(missing.to_string_lossy().into_owned());
        assert_eq!(
            detect_desktop_app_data_dir_with_default(&missing_abs_cfg, &[], None),
            None
        );
    }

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
