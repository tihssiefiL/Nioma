//! Nioma Rust Core 协议类型（单一语义来源见 packages/protocol/src/rust-core/contract.json）。
//!
//! 帧格式：
//! - UDS：`[u32 BE length][u8 flags][payload]`，flags=0 表示 UTF-8 JSON 控制消息；
//! - stdio：每行一条 JSON（与现有 Node Headless stdio 协议兼容）。
//!
//! 消息形状（与现有 Headless JSON-RPC 对齐）：
//! - 请求：`{ id, method, params?, deadlineMs?, idempotencyKey?, traceId? }`
//! - 响应：`{ id, ok: true, result }` 或 `{ id, ok: false, error: { code, message, retryable, details? } }`
//! - 事件：`{ event: { id, method, params, ts } }`

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::OnceLock;

pub const PROTOCOL_VERSION: &str = "0.1";
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const METHOD_HELLO: &str = "core.hello";
pub const METHOD_CONTRACT: &str = "core.contract";
pub const METHOD_PING: &str = "core.ping";
pub const METHOD_DIAGNOSTICS: &str = "core.diagnostics";
pub const METHOD_SHUTDOWN: &str = "core.shutdown";
pub const METHOD_CANCEL: &str = "core.cancel";
pub const METHOD_NODE_HOST: &str = "core.nodeHost";
pub const METHOD_HEALTH: &str = "health";

pub const FRAME_FLAG_JSON: u8 = 0;
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

/// 稳定错误码常量（与 contract.json / TS 侧逐项一致）。
pub mod codes {
    pub const CORE_UNAVAILABLE: &str = "CORE_UNAVAILABLE";
    pub const CORE_VERSION_UNSUPPORTED: &str = "CORE_VERSION_UNSUPPORTED";
    pub const CORE_CANCELLED: &str = "CORE_CANCELLED";
    pub const CORE_TIMEOUT: &str = "CORE_TIMEOUT";
    pub const CORE_BUSY: &str = "CORE_BUSY";
    pub const CORE_INVALID_REQUEST: &str = "CORE_INVALID_REQUEST";
    pub const CORE_METHOD_NOT_FOUND: &str = "CORE_METHOD_NOT_FOUND";
    pub const CORE_UNAUTHORIZED: &str = "CORE_UNAUTHORIZED";
    pub const CORE_NOT_READY: &str = "CORE_NOT_READY";
    pub const CORE_SHUTTING_DOWN: &str = "CORE_SHUTTING_DOWN";
    pub const CORE_NODE_HOST_UNAVAILABLE: &str = "CORE_NODE_HOST_UNAVAILABLE";
    pub const CORE_NODE_HOST_FAILED: &str = "CORE_NODE_HOST_FAILED";
    pub const CORE_FRAME_TOO_LARGE: &str = "CORE_FRAME_TOO_LARGE";

    pub const ALL: &[(&str, &str)] = &[
        (CORE_UNAVAILABLE, "核心服务不可用"),
        (CORE_VERSION_UNSUPPORTED, "协议版本不兼容"),
        (CORE_CANCELLED, "请求已取消"),
        (CORE_TIMEOUT, "请求超时"),
        (CORE_BUSY, "核心服务繁忙"),
        (CORE_INVALID_REQUEST, "请求格式无效"),
        (CORE_METHOD_NOT_FOUND, "方法不存在"),
        (CORE_UNAUTHORIZED, "未授权访问核心服务"),
        (CORE_NOT_READY, "核心服务尚未就绪"),
        (CORE_SHUTTING_DOWN, "核心服务正在关闭"),
        (CORE_NODE_HOST_UNAVAILABLE, "Node Agent 宿主不可用"),
        (CORE_NODE_HOST_FAILED, "Node Agent 宿主异常退出"),
        (CORE_FRAME_TOO_LARGE, "消息帧超过上限"),
    ];
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contract {
    pub protocol_version: String,
    pub min_client_version: String,
    pub native_methods: Vec<String>,
    pub proxy_prefixes: Vec<String>,
    pub capabilities: Vec<String>,
    pub error_codes: BTreeMap<String, String>,
}

/// 由仓库内 contract.json 解析出的运行时契约（TS 与 Rust 共用同一份文件）。
pub fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../packages/protocol/src/rust-core/contract.json"
        ))
        .expect("contract.json 必须是合法契约")
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: Value,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoreError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl CoreError {
    pub fn new(code: &str, message: impl Into<String>, retryable: bool) -> Self {
        let text = codes::ALL
            .iter()
            .find(|(key, _)| *key == code)
            .map(|(_, desc)| format!("{code}: {desc}"))
            .unwrap_or_else(|| code.to_string());
        let message = message.into();
        Self {
            code: code.to_string(),
            message: if message.is_empty() {
                text
            } else {
                format!("{text}（{message}）")
            },
            retryable,
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub id: Value,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CoreError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, error: CoreError) -> Self {
        Self {
            id,
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreEvent {
    pub id: u64,
    pub method: String,
    pub params: Value,
    pub ts: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventEnvelope {
    pub event: CoreEvent,
}

/// 客户端 → 服务端的控制消息：取消、确认等非请求帧（flags 目前只使用 JSON 请求行）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlMessage {
    Cancel {
        id: Value,
        target_id: String,
        reason: Option<String>,
    },
}

/// 只读方法可安全重试；有副作用方法在核心/宿主崩溃后不自动重试。
pub fn is_read_only_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_HEALTH
            | METHOD_PING
            | METHOD_CONTRACT
            | METHOD_DIAGNOSTICS
            | METHOD_HELLO
            | METHOD_NODE_HOST
            | "projects.list"
            | "sessions.list"
            | "sessions.history"
            | "sessions.export"
            | "sessions.search"
            | "sessions.tasks"
            | "sessions.plan"
            | "todos.list"
            | "memory.status"
            | "memory.list"
            | "schedules.list"
            | "files.tree"
            | "files.read"
            | "files.stat"
            | "git.status"
            | "git.diff"
            | "git.inspect"
            | "git.log"
            | "git.commitDetail"
            | "git.branches"
            | "git.remotes"
            | "agent.status"
            | "agent.interactions"
            | "agent.context"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contract_matches_protocol_constants() {
        let c = contract();
        assert_eq!(c.protocol_version, PROTOCOL_VERSION);
        assert!(c.native_methods.iter().any(|m| m == METHOD_HELLO));
        assert!(c.native_methods.iter().any(|m| m == METHOD_HEALTH));
        assert!(!c.native_methods.is_empty());
    }

    #[test]
    fn error_codes_match_contract_every_entry() {
        let c = contract();
        assert_eq!(c.error_codes.len(), codes::ALL.len());
        for (code, desc) in codes::ALL {
            let expected = c
                .error_codes
                .get(*code)
                .unwrap_or_else(|| panic!("contract.json 缺少错误码 {code}"));
            assert_eq!(expected, desc, "错误码 {code} 文案漂移");
        }
    }

    #[test]
    fn response_shape_is_compatible_with_headless_rpc() {
        let ok = serde_json::to_value(Response::ok(Value::from("1"), serde_json::json!({"a": 1})))
            .unwrap();
        assert_eq!(ok["id"], "1");
        assert_eq!(ok["ok"], true);
        let err = serde_json::to_value(Response::err(
            Value::Null,
            CoreError::new(codes::CORE_TIMEOUT, "", true),
        ))
        .unwrap();
        assert_eq!(err["ok"], false);
        assert_eq!(err["error"]["code"], "CORE_TIMEOUT");
        assert_eq!(err["error"]["retryable"], true);
    }

    #[test]
    fn request_accepts_headless_stdout_shape() {
        let req: Request =
            serde_json::from_str(r#"{"id":"7","method":"files.read","params":{"path":"a.txt"}}"#)
                .unwrap();
        assert_eq!(req.method, "files.read");
        assert_eq!(req.id, Value::from("7"));
        assert!(req.deadline_ms.is_none());
    }
}
