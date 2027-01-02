use nioma_core::config::{parse_args, LogLevel, ParsedCommand, TransportKind, HELP_TEXT};
use nioma_core::logging::{log_event, set_level};
use nioma_core::server::{handle_connection, CodecKind, CoreState};
use nioma_protocol::{contract, CORE_VERSION, PROTOCOL_VERSION};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let parsed = match parse_args(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("{message}\n\n{HELP_TEXT}");
            std::process::exit(2);
        }
    };
    match parsed {
        ParsedCommand::Version => {
            println!("nioma-core {CORE_VERSION} (protocol {PROTOCOL_VERSION})");
        }
        ParsedCommand::Contract => {
            println!(
                "{}",
                serde_json::to_string_pretty(contract()).expect("contract serializes")
            );
        }
        ParsedCommand::Help => print!("{HELP_TEXT}"),
        ParsedCommand::MeasureTree {
            pid,
            samples,
            interval_ms,
        } => {
            for index in 0..samples {
                let tree = nioma_core::tree::collect_tree(pid);
                println!("{}", tree.to_json());
                if index + 1 < samples {
                    std::thread::sleep(std::time::Duration::from_millis(interval_ms));
                }
            }
        }
        ParsedCommand::Run(config) => {
            set_level(config.log_level);
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    eprintln!("初始化 tokio 运行时失败：{error}");
                    std::process::exit(2);
                }
            };
            match runtime.block_on(run(config)) {
                Ok(()) => {
                    // stdio 模式下 stdin 的阻塞读取线程不会随连接关闭自行结束，
                    // 优雅收尾已完成，直接结束进程避免拖住退出。
                    std::process::exit(0);
                }
                Err(error) => {
                    log_event(
                        LogLevel::Error,
                        "core_fatal",
                        json!({"message": error.to_string()}),
                    );
                    eprintln!("nioma-core 退出：{error}");
                    std::process::exit(2);
                }
            }
        }
    }
}

fn spawn_signal_task(state: &Arc<CoreState>) {
    let task_state = Arc::clone(state);
    tokio::spawn(async move {
        wait_for_signal().await;
        log_event(
            LogLevel::Info,
            "core_signal_received",
            json!({"pid": std::process::id()}),
        );
        task_state.trigger_shutdown();
    });
}

#[cfg(unix)]
async fn wait_for_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = match signal(SignalKind::terminate()) {
        Ok(stream) => stream,
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    let mut int = match signal(SignalKind::interrupt()) {
        Ok(stream) => stream,
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
}

#[cfg(not(unix))]
async fn wait_for_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

async fn run(config: nioma_core::config::Config) -> Result<(), Box<dyn std::error::Error>> {
    let transport = config.transport;
    let socket_path = config.socket_path.clone();
    let state = CoreState::new(config);
    state.supervisor.spawn_idle_reaper();
    spawn_signal_task(&state);
    log_event(
        LogLevel::Info,
        "core_started",
        json!({
            "pid": std::process::id(),
            "protocolVersion": PROTOCOL_VERSION,
            "coreVersion": CORE_VERSION,
            "transport": match transport { TransportKind::Stdio => "stdio", TransportKind::Uds => "uds" },
            "configDir": state.config.config_dir.display().to_string(),
            "nodeEntry": state.config.node_entry.as_ref().map(|p| p.display().to_string()),
            "agentIdleMs": state.config.agent_idle_ms,
        }),
    );
    match transport {
        TransportKind::Stdio => {
            handle_connection(
                Arc::clone(&state),
                tokio::io::stdin(),
                tokio::io::stdout(),
                CodecKind::Lines,
            )
            .await;
        }
        TransportKind::Uds => {
            let path = socket_path.ok_or("UDS 模式缺少 socket 路径")?;
            run_uds(&state, path).await?;
        }
    }
    state.shutdown(2000).await;
    log_event(
        LogLevel::Info,
        "core_stopped",
        json!({"pid": std::process::id(), "uptimeMs": state.uptime_ms()}),
    );
    Ok(())
}

#[cfg(unix)]
async fn run_uds(state: &Arc<CoreState>, path: PathBuf) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_socket() {
                // 同一数据目录只允许一个实例：能连上说明已有 Core 在运行。
                if std::os::unix::net::UnixStream::connect(&path).is_ok() {
                    return Err(
                        format!("该 socket 已有 nioma-core 在运行：{}", path.display()).into(),
                    );
                }
                std::fs::remove_file(&path)?;
            } else {
                return Err(
                    format!("socket 路径已存在且不是 socket 文件：{}", path.display()).into(),
                );
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    let mut shutdown_rx = state.shutdown_signal();
    log_event(
        LogLevel::Info,
        "core_listening",
        json!({"socket": path.display().to_string(), "pid": std::process::id()}),
    );
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _addr)) => {
                        let connection_state = Arc::clone(state);
                        tokio::spawn(async move {
                            let (reader, writer) = stream.into_split();
                            handle_connection(connection_state, reader, writer, CodecKind::Frames).await;
                        });
                    }
                    Err(error) => {
                        log_event(LogLevel::Warn, "accept_failed", json!({"message": error.to_string()}));
                        break;
                    }
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
    // 给运行中的连接一点时间在 shutdown 信号下收尾。
    let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    while state.diagnostics()["connections"].as_u64().unwrap_or(0) > 0
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    drop(listener);
    let _ = std::fs::remove_file(&path);
    Ok(())
}

#[cfg(not(unix))]
async fn run_uds(
    _state: &Arc<CoreState>,
    _path: PathBuf,
) -> Result<(), Box<dyn std::error::Error>> {
    Err("当前平台不支持 Unix domain socket；Windows 命名管道适配预留在协议层".into())
}
