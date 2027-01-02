//! 核心 RPC 服务：原生方法（握手/健康/诊断/取消/关闭）+ 面向 Node Agent 宿主的代理方法，
//! 连接级并发请求、取消注册表、事件广播与优雅退出。

use crate::cancel::CancelToken;
use crate::config::Config;
use crate::ipc::{read_frame, write_frame, write_line, CodecError, LineReader};
use crate::logging::now_ms;
use crate::platform::{cpu_time_ms, current_rss_bytes};
use crate::supervisor::{NodeHostConfig, NodeHostSupervisor};
use nioma_protocol::{
    codes, contract, CoreError, CoreEvent, EventEnvelope, Request, Response, CORE_VERSION,
    METHOD_CANCEL, METHOD_CONTRACT, METHOD_DIAGNOSTICS, METHOD_HEALTH, METHOD_HELLO,
    METHOD_NODE_HOST, METHOD_PING, METHOD_SHUTDOWN, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{broadcast, mpsc, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodecKind {
    Lines,
    Frames,
}

pub struct CoreState {
    pub config: Config,
    pub started_ms: u64,
    pub supervisor: Arc<NodeHostSupervisor>,
    pub events: broadcast::Sender<CoreEvent>,
    event_seq: AtomicU64,
    connections: AtomicU32,
    active_requests: AtomicU32,
    cancels: StdMutex<HashMap<String, CancelToken>>,
    shutting_down: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
}

impl CoreState {
    pub fn new(config: Config) -> Arc<Self> {
        let host_config = NodeHostConfig {
            node_binary: config.node_binary.clone(),
            node_entry: config.node_entry.clone(),
            config_dir: config.config_dir.clone(),
            idle_ms: config.agent_idle_ms,
            handshake_timeout_ms: 15_000,
        };
        let supervisor = NodeHostSupervisor::new(host_config);
        let (events, _rx) = broadcast::channel(1024);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let state = Arc::new(Self {
            config,
            started_ms: now_ms(),
            supervisor,
            events,
            event_seq: AtomicU64::new(1),
            connections: AtomicU32::new(0),
            active_requests: AtomicU32::new(0),
            cancels: StdMutex::new(HashMap::new()),
            shutting_down: Arc::new(AtomicBool::new(false)),
            shutdown_tx,
        });
        // Node 宿主事件转发到客户端事件通道。
        let forward_state = Arc::clone(&state);
        let mut host_events = state.supervisor.subscribe();
        tokio::spawn(async move {
            loop {
                match host_events.recv().await {
                    Ok(event) => {
                        let seq = forward_state.event_seq.fetch_add(1, Ordering::SeqCst);
                        let _ = forward_state.events.send(CoreEvent {
                            id: seq,
                            method: event.method,
                            params: event.params,
                            ts: event.ts,
                        });
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        state
    }

    pub fn emit_event(&self, method: &str, params: Value) {
        let seq = self.event_seq.fetch_add(1, Ordering::SeqCst);
        let _ = self.events.send(CoreEvent {
            id: seq,
            method: method.to_string(),
            params,
            ts: now_ms(),
        });
    }

    pub fn uptime_ms(&self) -> u64 {
        now_ms().saturating_sub(self.started_ms)
    }

    pub fn trigger_shutdown(&self) {
        if !self.shutting_down.swap(true, Ordering::SeqCst) {
            let _ = self.shutdown_tx.send(true);
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub fn shutdown_signal(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub fn register_cancel(&self, id: &str) -> CancelToken {
        let token = CancelToken::new();
        let mut guard = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = guard.insert(id.to_string(), token.clone()) {
            previous.cancel();
        }
        token
    }

    pub fn unregister_cancel(&self, id: &str) {
        let mut guard = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(id);
    }

    pub fn cancel_request(&self, id: &str) -> bool {
        let guard = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    pub async fn shutdown(&self, graceful_ms: u64) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let _ = self.shutdown_tx.send(true);
        self.supervisor.shutdown(graceful_ms).await;
        // 取消仍在等待的请求。
        let tokens: Vec<CancelToken> = {
            let guard = self.cancels.lock().unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        for token in tokens {
            token.cancel();
        }
    }

    fn connection_opened(&self) -> u32 {
        self.connections.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn connection_closed(&self) {
        self.connections.fetch_sub(1, Ordering::SeqCst);
    }

    pub fn diagnostics(&self) -> Value {
        let tree = crate::tree::collect_tree(std::process::id());
        json!({
            "pid": std::process::id(),
            "uptimeMs": self.uptime_ms(),
            "rssBytes": current_rss_bytes(),
            "processTreeRssBytes": tree.rss_bytes,
            "processTreeProcessCount": tree.processes.len(),
            "processTree": tree.to_json(),
            "cpuTimeMs": cpu_time_ms(),
            "connections": self.connections.load(Ordering::SeqCst),
            "activeRequests": self.active_requests.load(Ordering::SeqCst),
            "protocolVersion": PROTOCOL_VERSION,
            "coreVersion": CORE_VERSION,
            "shuttingDown": self.is_shutting_down(),
            "transport": match self.config.transport {
                crate::config::TransportKind::Stdio => "stdio",
                crate::config::TransportKind::Uds => "uds",
            },
            "configDir": self.config.config_dir.display().to_string(),
            "nodeHost": self.supervisor.status(),
        })
    }

    pub fn health(&self) -> Value {
        json!({
            "ok": true,
            "headless": true,
            "service": "nioma-core",
            "version": CORE_VERSION,
            "coreVersion": CORE_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "pid": std::process::id(),
            "uptimeMs": self.uptime_ms(),
            "nodeHost": self.supervisor.status()["state"],
        })
    }
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn params_record(params: &Option<Value>) -> Result<serde_json::Map<String, Value>, CoreError> {
    match params {
        None | Some(Value::Null) => Ok(serde_json::Map::new()),
        Some(Value::Object(map)) => Ok(map.clone()),
        Some(_) => Err(CoreError::new(
            codes::CORE_INVALID_REQUEST,
            "params 必须是对象",
            false,
        )),
    }
}

fn token_matches(actual: Option<&str>, expected: &str) -> bool {
    match actual {
        Some(value) => {
            let a = value.as_bytes();
            let b = expected.as_bytes();
            if a.len() != b.len() {
                return false;
            }
            let mut diff = 0u8;
            for index in 0..a.len() {
                diff |= a[index] ^ b[index];
            }
            diff == 0
        }
        None => false,
    }
}

fn is_proxy_method(method: &str) -> bool {
    contract()
        .proxy_prefixes
        .iter()
        .any(|prefix| method.starts_with(prefix))
}

/// 单连接上下文：认证状态与断线时需要取消的请求 id。
pub struct ConnectionContext {
    authed: AtomicBool,
    pending_ids: StdMutex<Vec<String>>,
}

impl ConnectionContext {
    fn new(requires_token: bool) -> Self {
        Self {
            authed: AtomicBool::new(!requires_token),
            pending_ids: StdMutex::new(Vec::new()),
        }
    }

    fn is_authed(&self) -> bool {
        self.authed.load(Ordering::SeqCst)
    }

    fn mark_authed(&self) {
        self.authed.store(true, Ordering::SeqCst);
    }

    fn track(&self, id: String) {
        let mut guard = self.pending_ids.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(id);
    }

    fn untrack(&self, id: &str) {
        let mut guard = self.pending_ids.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|item| item != id);
    }

    fn drain(&self) -> Vec<String> {
        let mut guard = self.pending_ids.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *guard)
    }
}

/// 解析单条消息为 Request；失败返回可直接回写的错误响应。
pub fn parse_request(value: &Value) -> Result<Request, Box<Response>> {
    let id = value.get("id").cloned().unwrap_or(Value::Null);
    if !(id.is_string() || id.is_number() || id.is_null()) {
        return Err(Box::new(Response::err(
            Value::Null,
            CoreError::new(codes::CORE_INVALID_REQUEST, "请求 id 无效", false),
        )));
    }
    let method = match value.get("method").and_then(Value::as_str) {
        Some(method) if !method.trim().is_empty() => method.to_string(),
        _ => {
            return Err(Box::new(Response::err(
                id,
                CoreError::new(codes::CORE_INVALID_REQUEST, "缺少 method", false),
            )))
        }
    };
    let params = value.get("params").cloned();
    if let Some(params) = &params {
        if !(params.is_object() || params.is_null()) {
            return Err(Box::new(Response::err(
                id,
                CoreError::new(codes::CORE_INVALID_REQUEST, "params 必须是对象", false),
            )));
        }
    }
    let deadline_ms = value.get("deadlineMs").and_then(Value::as_u64);
    if value.get("deadlineMs").is_some() && deadline_ms.is_none() {
        return Err(Box::new(Response::err(
            id,
            CoreError::new(codes::CORE_INVALID_REQUEST, "deadlineMs 必须是数字", false),
        )));
    }
    Ok(Request {
        id,
        method,
        params,
        deadline_ms,
        idempotency_key: value
            .get("idempotencyKey")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        trace_id: value
            .get("traceId")
            .and_then(Value::as_str)
            .map(ToString::to_string),
    })
}

/// 处理单个请求（不写出传输，便于单元测试直接调用）。
pub async fn handle_request(
    state: Arc<CoreState>,
    request: Request,
    context: Arc<ConnectionContext>,
) -> Response {
    let id = request.id.clone();
    let key = id_key(&id);
    let method = request.method.clone();
    let timeout_ms = request
        .deadline_ms
        .unwrap_or(state.config.request_timeout_ms)
        .clamp(1, 600_000);

    // 取消控制：core.cancel 本身不是可取消的目标。
    if method == METHOD_CANCEL {
        let params = match params_record(&request.params) {
            Ok(params) => params,
            Err(error) => return Response::err(id, error),
        };
        let Some(target) = params.get("targetId").and_then(Value::as_str) else {
            return Response::err(
                id,
                CoreError::new(codes::CORE_INVALID_REQUEST, "缺少 targetId", false),
            );
        };
        let cancelled = state.cancel_request(target);
        return Response::ok(id, json!({"cancelled": cancelled, "targetId": target}));
    }

    // 认证：配置令牌时，除 hello 外都必须先完成握手。
    if !context.is_authed() && method != METHOD_HELLO {
        return Response::err(
            id,
            CoreError::new(
                codes::CORE_UNAUTHORIZED,
                "需要先完成 core.hello 握手并提供令牌",
                false,
            ),
        );
    }

    if state.is_shutting_down() && method != METHOD_HEALTH && method != METHOD_HELLO {
        return Response::err(
            id,
            CoreError::new(codes::CORE_SHUTTING_DOWN, method.clone(), true),
        );
    }

    let active = state.active_requests.fetch_add(1, Ordering::SeqCst) + 1;
    if active as usize > state.config.max_in_flight {
        state.active_requests.fetch_sub(1, Ordering::SeqCst);
        return Response::err(
            id,
            CoreError::new(
                codes::CORE_BUSY,
                format!("并发请求超过上限 {}", state.config.max_in_flight),
                true,
            ),
        );
    }

    let token = state.register_cancel(&key);
    context.track(key.clone());

    let outcome: Result<Value, CoreError> = match method.as_str() {
        METHOD_HELLO => handle_hello(&state, &context, &request.params),
        METHOD_CONTRACT => Ok(serde_json::to_value(contract()).unwrap_or(Value::Null)),
        METHOD_PING => Ok(json!({"pong": true, "ts": now_ms()})),
        METHOD_HEALTH => Ok(state.health()),
        METHOD_DIAGNOSTICS => Ok(state.diagnostics()),
        METHOD_NODE_HOST => Ok(state.supervisor.status()),
        METHOD_SHUTDOWN => {
            let graceful = request
                .params
                .as_ref()
                .and_then(|p| p.get("gracefulMs"))
                .and_then(Value::as_u64)
                .unwrap_or(2000)
                .min(10_000);
            let shutdown_state = Arc::clone(&state);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(20)).await;
                shutdown_state.shutdown(graceful).await;
            });
            Ok(json!({"closing": true, "gracefulMs": graceful}))
        }
        other if is_proxy_method(other) => {
            handle_proxy(
                &state,
                other,
                request.params,
                Duration::from_millis(timeout_ms),
                token,
            )
            .await
        }
        other => Err(CoreError::new(
            codes::CORE_METHOD_NOT_FOUND,
            format!("未知方法 {other}"),
            false,
        )),
    };

    context.untrack(&key);
    state.unregister_cancel(&key);
    state.active_requests.fetch_sub(1, Ordering::SeqCst);

    match outcome {
        Ok(result) => Response::ok(id, result),
        Err(error) => Response::err(id, error),
    }
}

fn handle_hello(
    state: &Arc<CoreState>,
    context: &Arc<ConnectionContext>,
    params: &Option<Value>,
) -> Result<Value, CoreError> {
    let record = params_record(params)?;
    if let Some(expected) = &state.config.token {
        let provided = record.get("token").and_then(Value::as_str);
        if !token_matches(provided, expected) {
            return Err(CoreError::new(
                codes::CORE_UNAUTHORIZED,
                "握手令牌无效",
                false,
            ));
        }
    }
    if let Some(requested) = record.get("protocolVersion").and_then(Value::as_str) {
        // 主版本不同直接拒绝；次版本向后兼容。
        let requested_major = requested.split('.').next().unwrap_or("");
        let supported_major = PROTOCOL_VERSION.split('.').next().unwrap_or("");
        if !requested_major.is_empty() && requested_major != supported_major {
            return Err(CoreError::new(
                codes::CORE_VERSION_UNSUPPORTED,
                format!("请求协议版本 {requested}，当前支持 {PROTOCOL_VERSION}"),
                false,
            ));
        }
    }
    context.mark_authed();
    Ok(json!({
        "ok": true,
        "service": "nioma-core",
        "coreVersion": CORE_VERSION,
        "version": CORE_VERSION,
        "protocolVersion": PROTOCOL_VERSION,
        "minClientVersion": contract().min_client_version,
        "pid": std::process::id(),
        "startedAtMs": state.started_ms,
        "uptimeMs": state.uptime_ms(),
        "capabilities": contract().capabilities,
        "nativeMethods": contract().native_methods,
        "proxyPrefixes": contract().proxy_prefixes,
    }))
}

async fn handle_proxy(
    state: &Arc<CoreState>,
    method: &str,
    params: Option<Value>,
    timeout: Duration,
    token: CancelToken,
) -> Result<Value, CoreError> {
    state
        .supervisor
        .request(method, params, timeout, Some(token))
        .await
}

#[derive(Debug)]
pub enum ConnectionOutcome {
    Closed,
    ShutdownRequested,
}

/// 处理一条连接：读请求并发执行，响应与事件交错写出。
pub async fn handle_connection<R, W>(
    state: Arc<CoreState>,
    reader: R,
    writer: W,
    codec: CodecKind,
) -> ConnectionOutcome
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let context = Arc::new(ConnectionContext::new(state.config.token.is_some()));
    state.connection_opened();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();

    // 写任务：独占 writer，所有响应/事件串行写出。
    let mut writer = writer;
    let write_task = tokio::spawn(async move {
        while let Some(message) = out_rx.recv().await {
            let result = match codec {
                CodecKind::Lines => write_line(&mut writer, &message).await,
                CodecKind::Frames => {
                    write_frame(&mut writer, &message)
                        .await
                        .map_err(|error| match error {
                            CodecError::Io(io) => io,
                            other => std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                other.to_string(),
                            ),
                        })
                }
            };
            if result.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });

    // 事件订阅任务：转发核心事件与节点宿主事件。
    let event_tx = out_tx.clone();
    let mut events = state.events.subscribe();
    let event_task = tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) => {
                    let envelope = EventEnvelope { event };
                    match serde_json::to_value(&envelope) {
                        Ok(value) => {
                            if event_tx.send(value).is_err() {
                                break;
                            }
                        }
                        Err(_) => continue,
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut shutdown_rx = state.shutdown_signal();
    let outcome = match codec {
        CodecKind::Lines => {
            let mut lines = LineReader::new(reader);
            loop {
                tokio::select! {
                    line = lines.next_line() => {
                        match line {
                            Ok(Some(text)) => dispatch_raw(&state, &context, &out_tx, &text),
                            Ok(None) => break ConnectionOutcome::Closed,
                            Err(error) => {
                                let _ = out_tx.send(serde_json::to_value(Response::err(
                                    Value::Null,
                                    CoreError::new(codes::CORE_INVALID_REQUEST, format!("读取请求失败：{error}"), false),
                                )).unwrap_or(Value::Null));
                                break ConnectionOutcome::Closed;
                            }
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break ConnectionOutcome::ShutdownRequested;
                        }
                    }
                }
            }
        }
        CodecKind::Frames => {
            let mut reader = reader;
            loop {
                tokio::select! {
                    frame = read_frame(&mut reader) => {
                        match frame {
                            Ok(Some(value)) => dispatch_raw(&state, &context, &out_tx, &value.to_string()),
                            Ok(None) => break ConnectionOutcome::Closed,
                            Err(error) => {
                                let _ = out_tx.send(serde_json::to_value(Response::err(
                                    Value::Null,
                                    CoreError::new(codes::CORE_INVALID_REQUEST, format!("读取请求失败：{error}"), false),
                                )).unwrap_or(Value::Null));
                                break ConnectionOutcome::Closed;
                            }
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break ConnectionOutcome::ShutdownRequested;
                        }
                    }
                }
            }
        }
    };

    // 连接断开：取消本连接上未完成的请求。
    for id in context.drain() {
        state.cancel_request(&id);
        state.unregister_cancel(&id);
    }
    event_task.abort();
    let _ = event_task.await;
    state.connection_closed();
    drop(out_tx);
    let _ = write_task.await;
    match outcome {
        ConnectionOutcome::ShutdownRequested => ConnectionOutcome::ShutdownRequested,
        ConnectionOutcome::Closed => ConnectionOutcome::Closed,
    }
}

fn dispatch_raw(
    state: &Arc<CoreState>,
    context: &Arc<ConnectionContext>,
    out_tx: &mpsc::UnboundedSender<Value>,
    raw: &str,
) {
    let value: Value = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(error) => {
            let response = Response::err(
                Value::Null,
                CoreError::new(
                    codes::CORE_INVALID_REQUEST,
                    format!("请求 JSON 无效：{error}"),
                    false,
                ),
            );
            if let Ok(encoded) = serde_json::to_value(response) {
                let _ = out_tx.send(encoded);
            }
            return;
        }
    };
    // 控制消息：{"type":"cancel", "id":..., "targetId":...}
    if value.get("type").and_then(Value::as_str) == Some("cancel") {
        let target = value.get("targetId").and_then(Value::as_str).unwrap_or("");
        let ok = state.cancel_request(target);
        let reply = Response::ok(
            value.get("id").cloned().unwrap_or(Value::Null),
            json!({"cancelled": ok, "targetId": target}),
        );
        if let Ok(encoded) = serde_json::to_value(reply) {
            let _ = out_tx.send(encoded);
        }
        return;
    }
    let request = match parse_request(&value) {
        Ok(request) => request,
        Err(response) => {
            if let Ok(encoded) = serde_json::to_value(*response) {
                let _ = out_tx.send(encoded);
            }
            return;
        }
    };
    let state_clone = Arc::clone(state);
    let context_clone = Arc::clone(context);
    let tx = out_tx.clone();
    tokio::spawn(async move {
        let response = handle_request(state_clone, request, context_clone).await;
        if let Ok(encoded) = serde_json::to_value(response) {
            let _ = tx.send(encoded);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, LogLevel, TransportKind};
    use std::path::PathBuf;

    fn test_state() -> Arc<CoreState> {
        CoreState::new(Config {
            transport: TransportKind::Stdio,
            socket_path: None,
            config_dir: PathBuf::from("/tmp/nioma-core-test"),
            token: None,
            node_entry: None,
            node_binary: "node".to_string(),
            agent_idle_ms: 1000,
            log_level: LogLevel::Error,
            request_timeout_ms: 5000,
            max_in_flight: 16,
        })
    }

    fn test_context() -> Arc<ConnectionContext> {
        Arc::new(ConnectionContext::new(false))
    }

    async fn call(state: &Arc<CoreState>, method: &str, params: Option<Value>) -> Response {
        let request = Request {
            id: Value::from("1"),
            method: method.to_string(),
            params,
            deadline_ms: None,
            idempotency_key: None,
            trace_id: None,
        };
        handle_request(Arc::clone(state), request, test_context()).await
    }

    #[tokio::test]
    async fn hello_reports_protocol_version_and_capabilities() {
        let state = test_state();
        let response = call(
            &state,
            METHOD_HELLO,
            Some(json!({"protocolVersion": "0.1"})),
        )
        .await;
        assert!(response.ok);
        let result = response.result.unwrap();
        assert_eq!(result["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(result["coreVersion"], CORE_VERSION);
        assert_eq!(result["service"], "nioma-core");
        assert!(result["capabilities"].as_array().unwrap().len() >= 4);
    }

    #[tokio::test]
    async fn hello_rejects_incompatible_major_protocol() {
        let state = test_state();
        let response = call(
            &state,
            METHOD_HELLO,
            Some(json!({"protocolVersion": "2.0"})),
        )
        .await;
        assert!(!response.ok);
        assert_eq!(
            response.error.unwrap().code,
            codes::CORE_VERSION_UNSUPPORTED
        );
    }

    #[tokio::test]
    async fn token_required_when_configured() {
        let config = Config {
            transport: TransportKind::Stdio,
            socket_path: None,
            config_dir: PathBuf::from("/tmp/nioma-core-test"),
            token: Some("secret-token".to_string()),
            node_entry: None,
            node_binary: "node".to_string(),
            agent_idle_ms: 1000,
            log_level: LogLevel::Error,
            request_timeout_ms: 5000,
            max_in_flight: 16,
        };
        let state = CoreState::new(config);
        let context = Arc::new(ConnectionContext::new(true));
        let request = Request {
            id: Value::from("1"),
            method: METHOD_HEALTH.to_string(),
            params: None,
            deadline_ms: None,
            idempotency_key: None,
            trace_id: None,
        };
        let denied = handle_request(Arc::clone(&state), request, Arc::clone(&context)).await;
        assert!(!denied.ok);
        assert_eq!(denied.error.unwrap().code, codes::CORE_UNAUTHORIZED);

        let hello_bad = Request {
            id: Value::from("2"),
            method: METHOD_HELLO.to_string(),
            params: Some(json!({"token": "wrong"})),
            deadline_ms: None,
            idempotency_key: None,
            trace_id: None,
        };
        let denied = handle_request(Arc::clone(&state), hello_bad, Arc::clone(&context)).await;
        assert!(!denied.ok);
        assert_eq!(denied.error.unwrap().code, codes::CORE_UNAUTHORIZED);

        let hello_ok = Request {
            id: Value::from("3"),
            method: METHOD_HELLO.to_string(),
            params: Some(json!({"token": "secret-token"})),
            deadline_ms: None,
            idempotency_key: None,
            trace_id: None,
        };
        let allowed = handle_request(Arc::clone(&state), hello_ok, Arc::clone(&context)).await;
        assert!(allowed.ok);
        let health = Request {
            id: Value::from("4"),
            method: METHOD_HEALTH.to_string(),
            params: None,
            deadline_ms: None,
            idempotency_key: None,
            trace_id: None,
        };
        let ok = handle_request(state, health, context).await;
        assert!(ok.ok);
        assert_eq!(ok.result.unwrap()["ok"], true);
    }

    #[tokio::test]
    async fn invalid_requests_have_structured_errors() {
        let state = test_state();
        let response = parse_request(&json!({"id": "1"})).unwrap_err();
        assert_eq!(response.error.unwrap().code, codes::CORE_INVALID_REQUEST);
        let response =
            parse_request(&json!({"id": "1", "method": "core.ping", "params": 5})).unwrap_err();
        assert_eq!(response.error.unwrap().code, codes::CORE_INVALID_REQUEST);
        let response = parse_request(&json!({"id": {}, "method": "core.ping"})).unwrap_err();
        assert_eq!(response.error.unwrap().code, codes::CORE_INVALID_REQUEST);
        let response = call(&state, "nope.unknown", None).await;
        assert_eq!(response.error.unwrap().code, codes::CORE_METHOD_NOT_FOUND);
    }

    #[tokio::test]
    async fn health_and_diagnostics_shapes() {
        let state = test_state();
        let health = call(&state, METHOD_HEALTH, None).await.result.unwrap();
        assert_eq!(health["ok"], true);
        assert_eq!(health["version"], CORE_VERSION);
        let diagnostics = call(&state, METHOD_DIAGNOSTICS, None).await.result.unwrap();
        assert_eq!(diagnostics["protocolVersion"], PROTOCOL_VERSION);
        assert!(diagnostics["rssBytes"].as_u64().unwrap_or(0) > 0);
        assert_eq!(diagnostics["nodeHost"]["state"], "stopped");
    }

    #[tokio::test]
    async fn cancel_returns_false_for_unknown_target() {
        let state = test_state();
        let response = call(&state, METHOD_CANCEL, Some(json!({"targetId": "missing"}))).await;
        assert!(response.ok);
        assert_eq!(response.result.unwrap()["cancelled"], false);
    }

    #[tokio::test]
    async fn contract_endpoint_matches_contract_file() {
        let state = test_state();
        let result = call(&state, METHOD_CONTRACT, None).await.result.unwrap();
        assert_eq!(result["protocolVersion"], contract().protocol_version);
        assert_eq!(
            result["errorCodes"].as_object().unwrap().len(),
            contract().error_codes.len()
        );
    }

    #[tokio::test]
    async fn proxy_without_node_entry_returns_unavailable() {
        let state = test_state();
        let response = call(&state, "sessions.list", Some(json!({}))).await;
        assert!(!response.ok);
        assert_eq!(
            response.error.unwrap().code,
            codes::CORE_NODE_HOST_UNAVAILABLE
        );
    }
}
