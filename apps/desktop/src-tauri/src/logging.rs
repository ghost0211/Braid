//! Daily file logging (`logs/app-YYYYMMDD.log`) and UTC timestamp formatting.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, fmt};

/// Breaks a [`SystemTime`] into UTC `(year, month, day, hour, minute, second)`.
pub(crate) fn utc_datetime_parts(now: SystemTime) -> (i32, u32, u32, u32, u32, u32) {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400) as u32;

    // Howard Hinnant's civil-from-days algorithm (proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = (y + i64::from(m <= 2)) as i32;

    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    (year, m as u32, d as u32, hour, minute, second)
}

/// Formats UTC date as `YYYYMMDD`.
pub(crate) fn utc_date_yyyymmdd(now: SystemTime) -> String {
    let (y, m, d, _, _, _) = utc_datetime_parts(now);
    format!("{y:04}{m:02}{d:02}")
}

/// Formats UTC timestamp as `YYYYMMDD-HHMMSS` for diagnostic export filenames.
pub(crate) fn utc_timestamp_compact(now: SystemTime) -> String {
    let (y, m, d, h, min, s) = utc_datetime_parts(now);
    format!("{y:04}{m:02}{d:02}-{h:02}{min:02}{s:02}")
}

/// Formats UTC timestamp as RFC 3339 (`YYYY-MM-DDTHH:MM:SSZ`).
pub(crate) fn utc_timestamp_iso(now: SystemTime) -> String {
    let (y, m, d, h, min, s) = utc_datetime_parts(now);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}Z")
}

struct DailyFileState {
    dir: PathBuf,
    current_date: String,
    file: Option<File>,
}

impl DailyFileState {
    fn ensure_file(&mut self) -> io::Result<&mut File> {
        let today = utc_date_yyyymmdd(SystemTime::now());
        if self.current_date != today || self.file.is_none() {
            fs::create_dir_all(&self.dir)?;
            let path = self.dir.join(format!("app-{today}.log"));
            let file = OpenOptions::new().create(true).append(true).open(path)?;
            self.current_date = today;
            self.file = Some(file);
        }
        Ok(self.file.as_mut().expect("log file opened"))
    }
}

/// Thread-safe daily rotating file writer producing `<logs_dir>/app-YYYYMMDD.log`.
#[derive(Clone)]
pub(crate) struct DailyLogWriter {
    inner: Arc<Mutex<DailyFileState>>,
}

impl DailyLogWriter {
    pub(crate) fn new(logs_dir: PathBuf) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DailyFileState {
                dir: logs_dir,
                current_date: String::new(),
                file: None,
            })),
        }
    }

    pub(crate) fn current_log_path(&self) -> PathBuf {
        let guard = self.inner.lock();
        let date = if guard.current_date.is_empty() {
            utc_date_yyyymmdd(SystemTime::now())
        } else {
            guard.current_date.clone()
        };
        guard.dir.join(format!("app-{date}.log"))
    }
}

pub(crate) struct DailyLogGuard {
    inner: Arc<Mutex<DailyFileState>>,
}

impl Write for DailyLogGuard {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut state = self.inner.lock();
        match state.ensure_file() {
            Ok(file) => file.write(buf),
            Err(_) => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut state = self.inner.lock();
        if let Some(file) = state.file.as_mut() {
            let _ = file.flush();
        }
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for DailyLogWriter {
    type Writer = DailyLogGuard;

    fn make_writer(&'a self) -> Self::Writer {
        DailyLogGuard {
            inner: Arc::clone(&self.inner),
        }
    }
}

/// Initializes global `tracing` subscribers writing to `<logs_dir>/app-YYYYMMDD.log` and stderr.
///
/// Returns the active log file path on best-effort basis. Subsequent calls are safe no-ops.
pub(crate) fn init_logging(logs_dir: &Path) -> PathBuf {
    let _ = fs::create_dir_all(logs_dir);
    let writer = DailyLogWriter::new(logs_dir.to_path_buf());
    let log_path = writer.current_log_path();

    let default_directive = if cfg!(debug_assertions) {
        "info,braid_desktop=debug,braid_core=debug,braid_acp=debug,braid_provider_agy=debug"
    } else {
        "info"
    };
    let env_filter = EnvFilter::try_from_env("BRAID_LOG")
        .or_else(|_| EnvFilter::try_from_default_env())
        .unwrap_or_else(|_| EnvFilter::new(default_directive));

    let file_layer = fmt::layer()
        .with_ansi(false)
        .with_target(true)
        .with_writer(writer);
    let stderr_layer = fmt::layer().with_target(true).with_writer(io::stderr);

    let _ = tracing_subscriber::registry()
        .with(env_filter)
        .with(file_layer)
        .with(stderr_layer)
        .try_init();

    log_path
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn formats_known_utc_timestamps() {
        // 1970-01-01T00:00:00Z
        assert_eq!(utc_date_yyyymmdd(UNIX_EPOCH), "19700101");
        assert_eq!(utc_timestamp_iso(UNIX_EPOCH), "1970-01-01T00:00:00Z");

        // 2024-02-29T12:34:56Z (leap day): 19782 days * 86400 + 12*3600 + 34*60 + 56
        let leap = UNIX_EPOCH + Duration::from_secs(19_782 * 86_400 + 12 * 3_600 + 34 * 60 + 56);
        assert_eq!(utc_date_yyyymmdd(leap), "20240229");
        assert_eq!(utc_timestamp_compact(leap), "20240229-123456");
        assert_eq!(utc_timestamp_iso(leap), "2024-02-29T12:34:56Z");
    }

    #[test]
    fn daily_log_writer_creates_app_yyyymmdd_log() {
        let dir = tempfile::tempdir().unwrap();
        let logs_dir = dir.path().join("logs");
        let writer = DailyLogWriter::new(logs_dir.clone());

        let mut handle = writer.make_writer();
        writeln!(handle, "hello braid log").unwrap();
        handle.flush().unwrap();

        let path = writer.current_log_path();
        assert!(path.starts_with(&logs_dir));
        let filename = path.file_name().unwrap().to_string_lossy();
        assert!(filename.starts_with("app-") && filename.ends_with(".log"));
        let content = fs::read_to_string(&path).unwrap();
        assert!(content.contains("hello braid log"));
    }
}
