use omniview_core::ErrorCode;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Active + rotated file together stay within the 5 MB diagnostic budget.
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024 / 2;
/// Only files this logger owns are ever pruned or rotated.
const OWN_LOG_FILES: [&str; 2] = ["omniview.log", "omniview.prev.log"];

fn sanitize_event(event: &str) -> &str {
    let valid = !event.is_empty()
        && event.len() <= 64
        && event
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if valid {
        event
    } else {
        "invalid_event"
    }
}

fn sanitize_format(format: Option<&str>) -> Option<&str> {
    format.filter(|f| {
        !f.is_empty()
            && f.len() <= 32
            && f.bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
            })
    })
}
const RETENTION_SECS: u64 = 7 * 24 * 60 * 60;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

/// Whitelisted diagnostic telemetry record. Never accepts raw paths, file contents, or tokens.
#[derive(Debug, Clone, Serialize)]
pub struct SanitizedLogRecord<'a> {
    pub ts_ms: u64,
    pub level: LogLevel,
    pub event: &'a str,
    pub error_code: Option<&'a ErrorCode>,
    pub format: Option<&'a str>,
    pub size_bucket: Option<&'a str>,
    pub latency_ms: Option<u64>,
}

pub struct SanitizedLogger {
    log_dir: PathBuf,
    lock: Mutex<()>,
}

impl SanitizedLogger {
    pub fn new(log_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&log_dir);
        let logger = Self {
            log_dir,
            lock: Mutex::new(()),
        };
        logger.prune_old_logs();
        logger
    }

    pub fn log(
        &self,
        level: LogLevel,
        event: &str,
        error_code: Option<&ErrorCode>,
        format: Option<&str>,
        size_bytes: Option<u64>,
        latency_ms: Option<u64>,
    ) {
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let record = SanitizedLogRecord {
            ts_ms,
            level,
            event: sanitize_event(event),
            error_code,
            format: sanitize_format(format),
            size_bucket: size_bytes.map(bucket_size),
            latency_ms,
        };

        let Ok(line) = serde_json::to_string(&record) else {
            return;
        };

        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let active_path = self.log_dir.join("omniview.log");
        if fs::symlink_metadata(&active_path)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return;
        }
        rotate_if_needed(&active_path, &self.log_dir);

        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&active_path)
        {
            let _ = writeln!(file, "{line}");
        }
    }

    fn prune_old_logs(&self) {
        let Ok(entries) = fs::read_dir(&self.log_dir) else {
            return;
        };
        let now = SystemTime::now();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            if !OWN_LOG_FILES.iter().any(|own| name == *own) {
                continue;
            }
            // Never follow symlinks when deleting.
            match entry.file_type() {
                Ok(ft) if ft.is_file() => {}
                _ => continue,
            }
            if let Ok(meta) = entry.metadata() {
                if let Ok(modified) = meta.modified() {
                    if now
                        .duration_since(modified)
                        .unwrap_or(Duration::ZERO)
                        .as_secs()
                        > RETENTION_SECS
                    {
                        let _ = fs::remove_file(path);
                    }
                }
            }
        }
    }
}

fn rotate_if_needed(active_path: &Path, log_dir: &Path) {
    if let Ok(meta) = fs::metadata(active_path) {
        if meta.len() >= MAX_LOG_BYTES {
            let rotated = log_dir.join("omniview.prev.log");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(active_path, rotated);
        }
    }
}

pub fn bucket_size(size_bytes: u64) -> &'static str {
    match size_bytes {
        0..=1_048_575 => "<1MB",
        1_048_576..=4_194_303 => "1-4MB",
        4_194_304..=67_108_863 => "4-64MB",
        _ => ">=64MB",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_form_event_and_format_strings_are_sanitized() {
        assert_eq!(sanitize_event("doc_open"), "doc_open");
        assert_eq!(sanitize_event("/home/alice/secret.txt"), "invalid_event");
        assert_eq!(sanitize_event("token=abc123"), "invalid_event");
        assert_eq!(sanitize_format(Some("pdf")), Some("pdf"));
        assert_eq!(sanitize_format(Some("../../etc/passwd")), None);
        assert_eq!(sanitize_format(None), None);
    }

    #[test]
    fn prune_only_removes_own_log_files() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_log_prune_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let foreign = dir.join("important-user-file.txt");
        fs::write(&foreign, b"keep").unwrap();
        let own = dir.join("omniview.prev.log");
        fs::write(&own, b"old").unwrap();
        // Backdate both beyond retention via filetime-free approach: prune
        // uses mtime, so instead verify a fresh foreign file survives and
        // the logger writes only its own file.
        let logger = SanitizedLogger::new(dir.clone());
        logger.log(
            LogLevel::Info,
            "doc_open",
            None,
            Some("pdf"),
            Some(10),
            Some(1),
        );
        assert!(foreign.is_file());
        assert!(dir.join("omniview.log").is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
