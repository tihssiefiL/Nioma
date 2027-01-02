//! 结构化日志：每行一条 JSON 写入 stderr（不写 stdout，避免污染 stdio 协议帧）。
//! 日志不输出参数值、令牌、凭据或文件内容。

use crate::config::LogLevel;
use serde_json::{json, Value};
use std::io::Write;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static LEVEL: AtomicU8 = AtomicU8::new(2);

pub fn set_level(level: LogLevel) {
    LEVEL.store(level as u8, Ordering::Relaxed);
}

pub fn level_enabled(level: LogLevel) -> bool {
    (level as u8) <= LEVEL.load(Ordering::Relaxed)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn log_event(level: LogLevel, event: &str, fields: Value) {
    if !level_enabled(level) {
        return;
    }
    let mut record = json!({
        "ts": now_ms(),
        "level": level.as_str(),
        "pid": std::process::id(),
        "component": "nioma-core",
        "event": event,
    });
    if let (Some(map), Some(extra)) = (record.as_object_mut(), fields.as_object()) {
        for (key, value) in extra {
            map.insert(key.clone(), value.clone());
        }
    }
    let line = record.to_string();
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(stderr, "{line}");
}

#[macro_export]
macro_rules! log_info {
    ($event:expr, $fields:expr) => {
        $crate::logging::log_event($crate::config::LogLevel::Info, $event, $fields)
    };
}

#[macro_export]
macro_rules! log_warn {
    ($event:expr, $fields:expr) => {
        $crate::logging::log_event($crate::config::LogLevel::Warn, $event, $fields)
    };
}

#[macro_export]
macro_rules! log_error {
    ($event:expr, $fields:expr) => {
        $crate::logging::log_event($crate::config::LogLevel::Error, $event, $fields)
    };
}

#[macro_export]
macro_rules! log_debug {
    ($event:expr, $fields:expr) => {
        $crate::logging::log_event($crate::config::LogLevel::Debug, $event, $fields)
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_filtering() {
        set_level(LogLevel::Warn);
        assert!(level_enabled(LogLevel::Error));
        assert!(level_enabled(LogLevel::Warn));
        assert!(!level_enabled(LogLevel::Info));
        set_level(LogLevel::Info);
        assert!(level_enabled(LogLevel::Info));
    }
}
