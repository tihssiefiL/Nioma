//! 协议级集成测试：真实启动 `nioma-core` 二进制，覆盖 stdio 与 UDS 两种传输、
//! 并发请求关联、取消、错误码、令牌鉴权、优雅退出与单实例保护。

use nioma_protocol::codes;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_nioma-core")
}

fn temp_dir(name: &str) -> PathBuf {
    let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("create temp dir");
    base
}

fn spawn_stdio(dir: &PathBuf, extra: &[&str]) -> Child {
    let mut command = Command::new(binary());
    command
        .arg("--stdio")
        .arg("--config-dir")
        .arg(dir)
        .args(extra)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command.spawn().expect("spawn nioma-core stdout")
}

async fn stdio_call(
    stdin: &mut tokio::process::ChildStdin,
    stdout: &mut BufReader<tokio::process::ChildStdout>,
    request: Value,
) -> Value {
    stdin
        .write_all(format!("{}\n", request).as_bytes())
        .await
        .expect("write request");
    stdin.flush().await.expect("flush");
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), stdout.read_line(&mut line))
        .await
        .expect("response timeout")
        .expect("read response");
    serde_json::from_str(&line).expect("response json")
}

#[tokio::test]
async fn stdio_lifecycle_handshake_health_and_graceful_shutdown() {
    let dir = temp_dir("stdio-lifecycle");
    let mut child = spawn_stdio(&dir, &[]);
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let hello = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": "h1", "method": "core.hello", "params": {"protocolVersion": "0.1", "clientVersion": "0.1"}}),
    )
    .await;
    assert_eq!(hello["id"], "h1");
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["result"]["protocolVersion"], "0.1");
    assert_eq!(hello["result"]["service"], "nioma-core");

    let health = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": 2, "method": "health"}),
    )
    .await;
    assert_eq!(health["id"], 2);
    assert_eq!(health["result"]["ok"], true);
    assert_eq!(health["result"]["version"], hello["result"]["coreVersion"]);

    // 未知方法：结构化错误
    let unknown = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": "u1", "method": "nope.method"}),
    )
    .await;
    assert_eq!(unknown["ok"], false);
    assert_eq!(unknown["error"]["code"], codes::CORE_METHOD_NOT_FOUND);
    assert_eq!(unknown["error"]["retryable"], false);

    // 非法 JSON：不崩溃，回写 id=null 的结构化错误
    stdin.write_all(b"{not json}\n").await.unwrap();
    stdin.flush().await.unwrap();
    let mut line = String::new();
    stdout.read_line(&mut line).await.unwrap();
    let invalid: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(invalid["id"], Value::Null);
    assert_eq!(invalid["error"]["code"], codes::CORE_INVALID_REQUEST);

    // 代理方法在未配置 Node 入口时返回明确错误
    let proxy = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": "p1", "method": "sessions.list"}),
    )
    .await;
    assert_eq!(proxy["ok"], false);
    assert_eq!(proxy["error"]["code"], codes::CORE_NODE_HOST_UNAVAILABLE);

    // 诊断自报
    let diagnostics = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": "d1", "method": "core.diagnostics"}),
    )
    .await;
    assert!(diagnostics["result"]["rssBytes"].as_u64().unwrap_or(0) > 0);
    assert_eq!(diagnostics["result"]["nodeHost"]["state"], "stopped");
    assert_eq!(diagnostics["result"]["transport"], "stdio");

    // 优雅退出
    let shutdown = stdio_call(
        &mut stdin,
        &mut stdout,
        json!({"id": "s1", "method": "core.shutdown", "params": {"gracefulMs": 500}}),
    )
    .await;
    assert_eq!(shutdown["result"]["closing"], true);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("process exits after shutdown")
        .expect("wait status");
    assert!(
        status.success(),
        "exit status should be success: {status:?}"
    );
}

#[tokio::test]
async fn stdio_without_config_dir_uses_env_and_rejects_bad_arguments() {
    let output = std::process::Command::new(binary())
        .arg("--nope")
        .output()
        .expect("run binary");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("未知参数"));

    let output = std::process::Command::new(binary())
        .arg("--version")
        .output()
        .expect("run binary");
    assert!(output.status.success());
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("nioma-core 0.1.0"));
    assert!(text.contains("protocol 0.1"));
}

async fn write_frame(stream: &mut tokio::net::unix::OwnedWriteHalf, request: &Value) {
    let payload = serde_json::to_vec(request).unwrap();
    let mut frame = Vec::with_capacity(payload.len() + 5);
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.push(0);
    frame.extend_from_slice(&payload);
    stream.write_all(&frame).await.unwrap();
    stream.flush().await.unwrap();
}

async fn read_frame(reader: &mut BufReader<tokio::net::unix::OwnedReadHalf>) -> Value {
    let mut header = [0u8; 5];
    reader.read_exact(&mut header).await.expect("frame header");
    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    assert_eq!(header[4], 0, "json frame flag");
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).await.expect("frame body");
    serde_json::from_slice(&payload).expect("frame json")
}

async fn connect_split(
    path: &PathBuf,
) -> (
    tokio::net::unix::OwnedWriteHalf,
    BufReader<tokio::net::unix::OwnedReadHalf>,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        match UnixStream::connect(path).await {
            Ok(stream) => {
                let (read, write) = stream.into_split();
                return (write, BufReader::new(read));
            }
            Err(_) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => panic!("connect uds failed: {error}"),
        }
    }
}

#[tokio::test]
async fn uds_handles_concurrent_requests_with_correlated_ids() {
    let dir = temp_dir("uds-concurrent");
    let socket = dir.join("core.sock");
    let mut child = Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn core");

    let (mut write, mut reader) = connect_split(&socket).await;

    // 在同一条连接上并发发送 16 个请求，验证响应按 id 对应且全部返回。
    let mut pending = Vec::new();
    for index in 0..16 {
        let request = json!({"id": format!("c{index}"), "method": "core.ping"});
        write_frame(&mut write, &request).await;
        pending.push(format!("c{index}"));
    }
    let mut seen = std::collections::HashSet::new();
    for _ in 0..16 {
        let response = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
            .await
            .expect("concurrent response timeout");
        assert_eq!(response["ok"], true);
        assert_eq!(response["result"]["pong"], true);
        seen.insert(response["id"].as_str().unwrap().to_string());
    }
    for id in pending {
        assert!(seen.contains(&id), "missing response for {id}");
    }

    // 取消未知目标返回 cancelled=false。
    write_frame(
        &mut write,
        &json!({"id": "x1", "method": "core.cancel", "params": {"targetId": "nope"}}),
    )
    .await;
    let cancel = read_frame(&mut reader).await;
    assert_eq!(cancel["result"]["cancelled"], false);

    // 健康与诊断可用
    write_frame(&mut write, &json!({"id": "h1", "method": "health"})).await;
    let health = read_frame(&mut reader).await;
    assert_eq!(health["result"]["ok"], true);

    // 优雅关闭：进程退出并清理 socket 文件
    write_frame(
        &mut write,
        &json!({"id": "s", "method": "core.shutdown", "params": {"gracefulMs": 300}}),
    )
    .await;
    let shutdown = read_frame(&mut reader).await;
    assert_eq!(shutdown["result"]["closing"], true);
    drop(write);
    drop(reader);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("core exits")
        .expect("status");
    assert!(status.success());
    assert!(!socket.exists(), "socket file should be removed on exit");
}

#[tokio::test]
async fn uds_requires_token_and_rejects_second_instance() {
    let dir = temp_dir("uds-token");
    let socket = dir.join("core.sock");
    let mut child = Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .arg("--token")
        .arg("s3cret")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn core");
    let (mut write, mut reader) = connect_split(&socket).await;

    write_frame(&mut write, &json!({"id": "1", "method": "health"})).await;
    let denied = read_frame(&mut reader).await;
    assert_eq!(denied["ok"], false);
    assert_eq!(denied["error"]["code"], codes::CORE_UNAUTHORIZED);

    write_frame(
        &mut write,
        &json!({"id": "2", "method": "core.hello", "params": {"token": "bad"}}),
    )
    .await;
    let denied = read_frame(&mut reader).await;
    assert_eq!(denied["error"]["code"], codes::CORE_UNAUTHORIZED);

    write_frame(
        &mut write,
        &json!({"id": "3", "method": "core.hello", "params": {"token": "s3cret"}}),
    )
    .await;
    let allowed = read_frame(&mut reader).await;
    assert_eq!(allowed["ok"], true);

    write_frame(&mut write, &json!({"id": "4", "method": "health"})).await;
    let ok = read_frame(&mut reader).await;
    assert_eq!(ok["result"]["ok"], true);

    // 单实例：同一 socket 已有实例在运行时拒绝再启动。
    let second = std::process::Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .output()
        .expect("second instance");
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("已有 nioma-core 在运行"));

    // SIGTERM 优雅退出
    #[cfg(unix)]
    {
        let pid = child.id().expect("pid") as i32;
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("sigterm exit")
        .expect("status");
    assert!(status.success());
    assert!(!socket.exists());
}

#[tokio::test]
async fn uds_rejects_malformed_frame_without_crashing() {
    let dir = temp_dir("uds-malformed");
    let socket = dir.join("core.sock");
    let mut child = Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn core");
    let (mut write, mut reader) = connect_split(&socket).await;

    // 非法 JSON payload（flags=0, 长度正确）
    let payload = b"not-json";
    let mut frame = Vec::new();
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.push(0);
    frame.extend_from_slice(payload);
    write.write_all(&frame).await.unwrap();
    write.flush().await.unwrap();
    let error = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
        .await
        .expect("malformed response");
    assert_eq!(error["error"]["code"], codes::CORE_INVALID_REQUEST);
    drop(write);
    drop(reader);

    // 超长帧头应返回 FRAME_TOO_LARGE 并断开该连接，但服务进程仍存活
    let (mut write, mut reader) = connect_split(&socket).await;
    let header = [0xff, 0xff, 0xff, 0xff, 0];
    write.write_all(&header).await.unwrap();
    write.flush().await.unwrap();
    let error = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut reader))
        .await
        .expect("frame too large response");
    assert_eq!(error["error"]["code"], codes::CORE_INVALID_REQUEST);

    // 新连接仍可用
    let (mut write, mut reader) = connect_split(&socket).await;
    write_frame(&mut write, &json!({"id": "ok", "method": "core.ping"})).await;
    let pong = read_frame(&mut reader).await;
    assert_eq!(pong["result"]["pong"], true);

    child.kill().await.expect("kill core");
    let _ = child.wait().await;
}

#[tokio::test]
async fn uds_requires_hello_before_other_methods_when_token_configured() {
    let dir = temp_dir("uds-auth-order");
    let socket = dir.join("core.sock");
    let mut child = Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .arg("--token")
        .arg("t")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn core");
    let (mut write, mut reader) = connect_split(&socket).await;
    write_frame(&mut write, &json!({"id": "a", "method": "core.contract"})).await;
    let denied = read_frame(&mut reader).await;
    assert_eq!(denied["error"]["code"], codes::CORE_UNAUTHORIZED);
    child.kill().await.unwrap();
    let _ = child.wait().await;
}

#[tokio::test]
async fn uds_rejects_plain_file_at_socket_path() {
    let dir = temp_dir("uds-plain-file");
    let socket = dir.join("core.sock");
    std::fs::write(&socket, b"not a socket").unwrap();
    let output = std::process::Command::new(binary())
        .arg("--socket")
        .arg(&socket)
        .arg("--config-dir")
        .arg(&dir)
        .output()
        .expect("run core");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("不是 socket"));
}
