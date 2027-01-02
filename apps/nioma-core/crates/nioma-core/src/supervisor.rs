//! Node Agent 宿主进程管理：按需启动、就绪握手、请求多路复用、空闲回收、崩溃检测与孤儿清理。
//!
//! 复用现有 Node Headless 实现（`headless.js --stdio` + `NIOMA_HEADLESS_STDIO_EVENTS=1`），
//! 不重写 Pi SDK / Agent 业务逻辑：Rust Core 只负责进程生命周期、请求路由、事件转发与取消。
//! 子进程以独立进程组启动，回收时按进程组终止，避免遗留 Agent Runtime 孙进程。

use crate::cancel::CancelToken;
use crate::ipc::LineReader;
use nioma_protocol::{codes, is_read_only_method, CoreError, CoreEvent};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::{ChildStdin, Command};
use tokio::sync::{broadcast, mpsc, oneshot, Mutex};

#[cfg(unix)]
const SIGNAL_TERM: i32 = libc::SIGTERM;
#[cfg(unix)]
const SIGNAL_KILL: i32 = libc::SIGKILL;
#[cfg(not(unix))]
const SIGNAL_TERM: i32 = 15;
#[cfg(not(unix))]
const SIGNAL_KILL: i32 = 9;

#[derive(Debug, Clone)]
pub struct NodeHostConfig {
    pub node_binary: String,
    pub node_entry: Option<PathBuf>,
    pub config_dir: PathBuf,
    pub idle_ms: u64,
    pub handshake_timeout_ms: u64,
}

impl NodeHostConfig {
    pub fn new(
        node_binary: impl Into<String>,
        node_entry: Option<PathBuf>,
        config_dir: PathBuf,
    ) -> Self {
        Self {
            node_binary: node_binary.into(),
            node_entry,
            config_dir,
            idle_ms: 30_000,
            handshake_timeout_ms: 15_000,
        }
    }
}

#[derive(Debug, Default, Clone)]
struct HostMetrics {
    spawns: u64,
    idle_exits: u64,
    crashes: u64,
    requests: u64,
    last_error: Option<String>,
}

struct PendingEntry {
    sender: oneshot::Sender<Result<Value, CoreError>>,
    retryable: bool,
}

type PendingMap = Arc<StdMutex<HashMap<String, PendingEntry>>>;

pub struct HostConnection {
    pid: u32,
    tx: StdMutex<Option<mpsc::UnboundedSender<String>>>,
    pending: PendingMap,
    exited: Arc<AtomicBool>,
    stop_requested: Arc<AtomicBool>,
    active: Arc<AtomicU32>,
    last_activity_ms: Arc<AtomicU64>,
    next_seq: AtomicU64,
}

struct ActiveGuard(Arc<AtomicU32>, Arc<AtomicU64>);

impl ActiveGuard {
    fn enter(active: Arc<AtomicU32>, last_activity: Arc<AtomicU64>) -> Self {
        active.fetch_add(1, Ordering::SeqCst);
        Self(active, last_activity)
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
        self.1.store(crate::logging::now_ms(), Ordering::SeqCst);
    }
}

impl HostConnection {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn is_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    pub fn active_requests(&self) -> u32 {
        self.active.load(Ordering::SeqCst)
    }

    fn touch(&self) {
        self.last_activity_ms
            .store(crate::logging::now_ms(), Ordering::SeqCst);
    }

    fn idle_since_ms(&self) -> u64 {
        self.last_activity_ms.load(Ordering::SeqCst)
    }

    /// 关闭 stdin（Node 侧 `runHeadlessStdio` 读到 EOF 后 dispose 并退出）。
    fn close_input(&self) {
        self.stop_requested.store(true, Ordering::SeqCst);
        let mut guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        guard.take();
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
        cancel: Option<CancelToken>,
    ) -> Result<Value, CoreError> {
        if self.is_exited() {
            return Err(CoreError::new(
                codes::CORE_NODE_HOST_FAILED,
                "Node 宿主已退出",
                is_read_only_method(method),
            ));
        }
        let _active = ActiveGuard::enter(self.active.clone(), self.last_activity_ms.clone());
        self.touch();
        let id = format!("node-{}", self.next_seq.fetch_add(1, Ordering::SeqCst));
        let (reply_tx, reply_rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.insert(
                id.clone(),
                PendingEntry {
                    sender: reply_tx,
                    retryable: is_read_only_method(method),
                },
            );
        }
        let line = json!({
            "id": id,
            "method": method,
            "params": params.unwrap_or_else(|| json!({})),
        })
        .to_string();
        let sent = {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_ref() {
                Some(tx) => tx.send(line).is_ok(),
                None => false,
            }
        };
        if !sent {
            self.remove_pending(&id);
            return Err(CoreError::new(
                codes::CORE_NODE_HOST_FAILED,
                "Node 宿主输入已关闭",
                is_read_only_method(method),
            ));
        }
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        let result = tokio::select! {
            reply = reply_rx => match reply {
                Ok(inner) => inner,
                Err(_) => Err(CoreError::new(codes::CORE_NODE_HOST_FAILED, "Node 宿主未返回响应", is_read_only_method(method))),
            },
            _ = &mut deadline => {
                self.remove_pending(&id);
                Err(CoreError::new(codes::CORE_TIMEOUT, method.to_string(), is_read_only_method(method)))
            }
            _ = wait_cancel(cancel) => {
                self.remove_pending(&id);
                Err(CoreError::new(codes::CORE_CANCELLED, method.to_string(), false))
            }
        };
        result
    }

    fn remove_pending(&self, id: &str) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.remove(id);
    }
}

async fn wait_cancel(cancel: Option<CancelToken>) {
    match cancel {
        Some(token) => token.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

fn parse_core_error(value: &Value) -> CoreError {
    let code = value
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or(codes::CORE_UNAVAILABLE);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("Node 宿主返回错误");
    let retryable = value
        .get("retryable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    CoreError {
        code: code.to_string(),
        message: message.to_string(),
        retryable,
        details: value.get("details").cloned(),
    }
}

fn fail_pending(pending: &PendingMap, code: &str, message: &str) {
    let drained: Vec<PendingEntry> = {
        let mut guard = pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.drain().map(|(_, entry)| entry).collect()
    };
    for entry in drained {
        let _ = entry
            .sender
            .send(Err(CoreError::new(code, message, entry.retryable)));
    }
}

pub struct NodeHostSupervisor {
    config: NodeHostConfig,
    state: StdMutex<Option<Arc<HostConnection>>>,
    start_lock: Mutex<()>,
    metrics: Arc<StdMutex<HostMetrics>>,
    events: broadcast::Sender<CoreEvent>,
    shutting_down: AtomicBool,
}

impl NodeHostSupervisor {
    pub fn new(config: NodeHostConfig) -> Arc<Self> {
        let (events, _rx) = broadcast::channel(1024);
        Arc::new(Self {
            config,
            state: StdMutex::new(None),
            start_lock: Mutex::new(()),
            metrics: Arc::new(StdMutex::new(HostMetrics::default())),
            events,
            shutting_down: AtomicBool::new(false),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    pub fn idle_ms(&self) -> u64 {
        self.config.idle_ms
    }

    fn current(&self) -> Option<Arc<HostConnection>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set_state(&self, connection: Option<Arc<HostConnection>>) -> Option<Arc<HostConnection>> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(&mut *guard, connection)
    }

    fn metrics_snapshot(&self) -> HostMetrics {
        self.metrics
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn status(&self) -> Value {
        let metrics = self.metrics_snapshot();
        let conn = self.current().filter(|conn| !conn.is_exited());
        json!({
            "state": if conn.is_some() { "running" } else { "stopped" },
            "pid": conn.as_ref().map(|conn| conn.pid()),
            "activeRequests": conn.as_ref().map(|conn| conn.active_requests()).unwrap_or(0),
            "spawns": metrics.spawns,
            "idleExits": metrics.idle_exits,
            "crashes": metrics.crashes,
            "requests": metrics.requests,
            "lastError": metrics.last_error,
            "idleTimeoutMs": self.config.idle_ms,
            "entry": self.config.node_entry.as_ref().map(|p| p.display().to_string()),
            "nodeBinary": self.config.node_binary,
        })
    }

    pub async fn ensure_host(&self) -> Result<Arc<HostConnection>, CoreError> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(CoreError::new(
                codes::CORE_SHUTTING_DOWN,
                "核心服务正在关闭",
                true,
            ));
        }
        if let Some(conn) = self.current() {
            if !conn.is_exited() {
                conn.touch();
                return Ok(conn);
            }
            self.set_state(None);
        }
        let _guard = self.start_lock.lock().await;
        if let Some(conn) = self.current() {
            if !conn.is_exited() {
                conn.touch();
                return Ok(conn);
            }
            self.set_state(None);
        }
        let conn = self.spawn_host().await?;
        match conn
            .request(
                "health",
                Some(json!({})),
                Duration::from_millis(self.config.handshake_timeout_ms),
                None,
            )
            .await
        {
            Ok(value) => {
                let healthy = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
                if !healthy {
                    self.force_stop(&conn, "握手响应无效");
                    return Err(CoreError::new(
                        codes::CORE_NODE_HOST_UNAVAILABLE,
                        "Node 宿主握手响应无效",
                        true,
                    ));
                }
                self.set_state(Some(conn.clone()));
                {
                    let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
                    metrics.spawns += 1;
                }
                crate::logging::log_event(
                    crate::config::LogLevel::Info,
                    "node_host_started",
                    json!({"pid": conn.pid(), "nodeEntry": self.config.node_entry.as_ref().map(|p| p.display().to_string())}),
                );
                Ok(conn)
            }
            Err(error) => {
                self.force_stop(&conn, "握手失败");
                {
                    let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
                    metrics.last_error =
                        Some(format!("handshake: {} {}", error.code, error.message));
                }
                Err(CoreError::new(
                    codes::CORE_NODE_HOST_UNAVAILABLE,
                    format!("Node 宿主握手失败：{}", error.code),
                    true,
                ))
            }
        }
    }

    /// 代理请求到 Node 宿主：按需启动，请求期间保持宿主存活。
    pub async fn request(
        &self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
        cancel: Option<CancelToken>,
    ) -> Result<Value, CoreError> {
        let conn = self.ensure_host().await?;
        {
            let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
            metrics.requests += 1;
        }
        let result = conn.request(method, params, timeout, cancel).await;
        if let Err(error) = &result {
            if error.code == codes::CORE_NODE_HOST_FAILED {
                let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
                metrics.last_error = Some(format!("{}: {}", method, error.message));
            }
        }
        result
    }

    async fn spawn_host(&self) -> Result<Arc<HostConnection>, CoreError> {
        let entry = match &self.config.node_entry {
            Some(entry) => entry.clone(),
            None => {
                return Err(CoreError::new(
                    codes::CORE_NODE_HOST_UNAVAILABLE,
                    "未配置 --node-entry（headless.js）",
                    false,
                ))
            }
        };
        if !entry.exists() {
            return Err(CoreError::new(
                codes::CORE_NODE_HOST_UNAVAILABLE,
                format!("Node 宿主入口不存在：{}", entry.display()),
                false,
            ));
        }
        let mut command = Command::new(&self.config.node_binary);
        command
            .arg(&entry)
            .arg("--stdio")
            .env("NIOMA_HOME", &self.config.config_dir)
            // Pi SDK 凭据/会话目录跟随核心数据目录，避免写入宿主真实 ~/.nioma。
            .env("PI_CODING_AGENT_DIR", self.config.config_dir.join("pi"))
            .env("NIOMA_HEADLESS_STDIO_EVENTS", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|error| {
            let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
            metrics.last_error = Some(format!("spawn: {error}"));
            CoreError::new(
                codes::CORE_NODE_HOST_UNAVAILABLE,
                format!("启动 Node 宿主失败：{error}"),
                true,
            )
        })?;
        let pid = child.id().unwrap_or(0);
        let stdin: Option<ChildStdin> = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let exited = Arc::new(AtomicBool::new(false));
        let stop_requested = Arc::new(AtomicBool::new(false));
        let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
        let active = Arc::new(AtomicU32::new(0));
        let last_activity = Arc::new(AtomicU64::new(crate::logging::now_ms()));

        let (tx, rx) = mpsc::unbounded_channel::<String>();
        let connection = Arc::new(HostConnection {
            pid,
            tx: StdMutex::new(Some(tx)),
            pending: pending.clone(),
            exited: exited.clone(),
            stop_requested: stop_requested.clone(),
            active: active.clone(),
            last_activity_ms: last_activity.clone(),
            next_seq: AtomicU64::new(1),
        });

        // 写入任务：独占 stdin，通道关闭（或连接 close_input）时关闭管道。
        if let Some(mut stdin) = stdin {
            let mut rx = rx;
            tokio::spawn(async move {
                while let Some(line) = rx.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                    if stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
                let _ = stdin.shutdown().await;
            });
        }

        // stderr：debug 级别转日志，便于定位 Node 宿主异常（不进入 stdout 协议）。
        if let Some(stderr) = stderr {
            tokio::spawn(async move {
                let mut reader = LineReader::new(stderr);
                while let Ok(Some(line)) = reader.next_line().await {
                    crate::logging::log_event(
                        crate::config::LogLevel::Debug,
                        "node_host_stderr",
                        json!({"line": line.chars().take(500).collect::<String>()}),
                    );
                }
            });
        }

        let event_seq = Arc::new(AtomicU64::new(1));
        let events = self.events.clone();
        // 读取任务：解析响应与事件并转发。
        if let Some(stdout) = stdout {
            let pending_reader = pending.clone();
            let exited_reader = exited.clone();
            let events_reader = events.clone();
            let seq_counter = event_seq.clone();
            tokio::spawn(async move {
                let mut reader = LineReader::new(stdout);
                while let Ok(Some(value)) = reader.next_value().await {
                    if let Some(event_value) = value.get("event") {
                        let method = event_value
                            .get("method")
                            .and_then(Value::as_str)
                            .unwrap_or("core.event")
                            .to_string();
                        let params = event_value.get("params").cloned().unwrap_or(Value::Null);
                        let id = seq_counter.fetch_add(1, Ordering::SeqCst);
                        let _ = events_reader.send(CoreEvent {
                            id,
                            method,
                            params,
                            ts: crate::logging::now_ms(),
                        });
                        continue;
                    }
                    let id = value.get("id").and_then(|id| match id {
                        Value::String(text) => Some(text.clone()),
                        Value::Number(number) => Some(number.to_string()),
                        _ => None,
                    });
                    let Some(id) = id else { continue };
                    let sender = {
                        let mut guard = pending_reader.lock().unwrap_or_else(|e| e.into_inner());
                        guard.remove(&id)
                    };
                    if let Some(entry) = sender {
                        let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
                        let outcome = if ok {
                            Ok(value.get("result").cloned().unwrap_or(Value::Null))
                        } else {
                            Err(parse_core_error(value.get("error").unwrap_or(&Value::Null)))
                        };
                        let _ = entry.sender.send(outcome);
                    }
                }
                exited_reader.store(true, Ordering::SeqCst);
                fail_pending(
                    &pending_reader,
                    codes::CORE_NODE_HOST_FAILED,
                    "Node 宿主连接已关闭",
                );
            });
        }

        // 退出监看：任何路径（正常退出/崩溃/被杀）都在此收尾并记录崩溃计数。
        let pending_waiter = pending.clone();
        let exited_waiter = exited.clone();
        let stop_waiter = stop_requested.clone();
        let metrics = self.metrics.clone();
        let events_waiter = self.events.clone();
        tokio::spawn(async move {
            let status = child.wait().await;
            exited_waiter.store(true, Ordering::SeqCst);
            fail_pending(
                &pending_waiter,
                codes::CORE_NODE_HOST_FAILED,
                "Node 宿主进程已退出",
            );
            let stopped = stop_waiter.load(Ordering::SeqCst);
            let code = status.ok().and_then(|s| s.code());
            if !stopped {
                if let Ok(mut guard) = metrics.lock() {
                    guard.crashes += 1;
                    guard.last_error = Some(format!("node host exited unexpectedly code={code:?}"));
                }
                crate::logging::log_event(
                    crate::config::LogLevel::Warn,
                    "node_host_crashed",
                    json!({"pid": pid, "code": code}),
                );
            } else {
                crate::logging::log_event(
                    crate::config::LogLevel::Info,
                    "node_host_exited",
                    json!({"pid": pid, "code": code}),
                );
            }
            let _ = events_waiter.send(CoreEvent {
                id: 0,
                method: "core.nodeHostExited".to_string(),
                params: json!({"pid": pid, "code": code, "unexpected": !stopped}),
                ts: crate::logging::now_ms(),
            });
        });

        Ok(connection)
    }

    fn signal_group(pid: u32, signal: i32) {
        #[cfg(unix)]
        {
            if pid > 0 && pid <= i32::MAX as u32 {
                unsafe {
                    libc::kill(-(pid as i32), signal);
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (pid, signal);
        }
    }

    fn force_stop(&self, conn: &Arc<HostConnection>, reason: &str) {
        conn.close_input();
        Self::signal_group(conn.pid(), SIGNAL_TERM);
        crate::logging::log_event(
            crate::config::LogLevel::Warn,
            "node_host_force_stopped",
            json!({"pid": conn.pid(), "reason": reason}),
        );
    }

    /// 优雅停止：关闭 stdin → 等待进程退出 → 超时按进程组终止。
    pub async fn stop_host(&self, reason: &str, graceful_ms: u64) -> bool {
        let conn = self.set_state(None);
        let Some(conn) = conn else { return false };
        if conn.is_exited() {
            return true;
        }
        conn.close_input();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(graceful_ms);
        while !conn.is_exited() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if !conn.is_exited() {
            Self::signal_group(conn.pid(), SIGNAL_TERM);
            let kill_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
            while !conn.is_exited() && tokio::time::Instant::now() < kill_deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        if !conn.is_exited() {
            Self::signal_group(conn.pid(), SIGNAL_KILL);
            let final_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
            while !conn.is_exited() && tokio::time::Instant::now() < final_deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        if reason == "idle" {
            let mut metrics = self.metrics.lock().unwrap_or_else(|e| e.into_inner());
            metrics.idle_exits += 1;
        }
        crate::logging::log_event(
            crate::config::LogLevel::Info,
            "node_host_stopped",
            json!({"pid": conn.pid(), "reason": reason}),
        );
        conn.is_exited()
    }

    /// 启动空闲回收任务：无活跃请求超过 idle_ms 后回收 Node 宿主。
    pub fn spawn_idle_reaper(self: &Arc<Self>) {
        let supervisor = Arc::clone(self);
        tokio::spawn(async move {
            let interval = Duration::from_millis(100);
            loop {
                tokio::time::sleep(interval).await;
                if supervisor.shutting_down.load(Ordering::SeqCst) {
                    break;
                }
                let Some(conn) = supervisor.current() else {
                    continue;
                };
                if conn.is_exited() {
                    supervisor.set_state(None);
                    continue;
                }
                if conn.active_requests() > 0 {
                    continue;
                }
                let idle_ms = supervisor.config.idle_ms;
                if idle_ms == 0 {
                    continue;
                }
                let now = crate::logging::now_ms();
                let last = conn.idle_since_ms();
                if now.saturating_sub(last) < idle_ms {
                    continue;
                }
                // 代理请求本身很快返回（agent.send 立即返回 runId），空闲回收前必须确认
                // Node 侧没有仍在运行的 Agent 回合，否则会打断正在进行的对话。
                match conn
                    .request(
                        "agent.status",
                        Some(json!({})),
                        Duration::from_millis(2000),
                        None,
                    )
                    .await
                {
                    Ok(status) => {
                        let active_runs = status
                            .get("runs")
                            .and_then(Value::as_array)
                            .map(|runs| !runs.is_empty())
                            .unwrap_or(false);
                        if active_runs {
                            conn.touch();
                            continue;
                        }
                    }
                    Err(_) => {
                        // 宿主自身查询失败：按空闲回收处理，交由下次请求重新拉起。
                    }
                }
                supervisor.stop_host("idle", 2000).await;
            }
        });
    }

    pub async fn shutdown(&self, graceful_ms: u64) {
        self.shutting_down.store(true, Ordering::SeqCst);
        self.stop_host("shutdown", graceful_ms).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_reports_stopped_without_host() {
        let supervisor =
            NodeHostSupervisor::new(NodeHostConfig::new("node", None, PathBuf::from("/tmp/x")));
        let status = supervisor.status();
        assert_eq!(status["state"], "stopped");
        assert!(status["pid"].is_null());
        assert_eq!(status["spawns"], 0);
    }

    #[tokio::test]
    async fn ensure_host_without_entry_returns_structured_error() {
        let supervisor =
            NodeHostSupervisor::new(NodeHostConfig::new("node", None, PathBuf::from("/tmp/x")));
        let error = supervisor
            .ensure_host()
            .await
            .err()
            .expect("missing entry must fail");
        assert_eq!(error.code, codes::CORE_NODE_HOST_UNAVAILABLE);
        assert!(!error.retryable);
    }

    #[tokio::test]
    async fn ensure_host_missing_entry_file_returns_error() {
        let supervisor = NodeHostSupervisor::new(NodeHostConfig::new(
            "node",
            Some(PathBuf::from("/nonexistent/headless.js")),
            PathBuf::from("/tmp/x"),
        ));
        let error = supervisor.ensure_host().await.err().unwrap();
        assert_eq!(error.code, codes::CORE_NODE_HOST_UNAVAILABLE);
        assert!(error.message.contains("不存在"));
    }

    #[tokio::test]
    async fn ensure_host_spawn_failure_is_structured() {
        let supervisor = NodeHostSupervisor::new(NodeHostConfig::new(
            "/nonexistent/node-binary-xyz",
            Some(PathBuf::from("/bin/echo")),
            PathBuf::from("/tmp/x"),
        ));
        let error = supervisor.ensure_host().await.err().unwrap();
        assert_eq!(error.code, codes::CORE_NODE_HOST_UNAVAILABLE);
        assert!(error.retryable);
    }
}
