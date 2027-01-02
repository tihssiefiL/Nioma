//! nioma-core 启动配置：命令行参数 + 环境变量（环境变量优先级低于显式命令行）。

use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportKind {
    Stdio,
    Uds,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub transport: TransportKind,
    pub socket_path: Option<PathBuf>,
    pub config_dir: PathBuf,
    pub token: Option<String>,
    pub node_entry: Option<PathBuf>,
    pub node_binary: String,
    pub agent_idle_ms: u64,
    pub log_level: LogLevel,
    /// 一次握手/请求的默认超时。
    pub request_timeout_ms: u64,
    /// 单连接最大并发请求数。
    pub max_in_flight: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Error,
    Warn,
    Info,
    Debug,
}

impl LogLevel {
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "error" => Self::Error,
            "warn" | "warning" => Self::Warn,
            "debug" | "trace" => Self::Debug,
            _ => Self::Info,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
}

pub enum ParsedCommand {
    Run(Config),
    /// 进程树资源测量（供跨模式性能对照脚本使用，不依赖外部 ps）。
    MeasureTree {
        pid: u32,
        samples: u32,
        interval_ms: u64,
    },
    Version,
    Contract,
    Help,
}

pub const HELP_TEXT: &str = "nioma-core 0.1.0 — Nioma 本地核心服务（Rust 原型）\n\n\
用法：\n\
  nioma-core --stdio [选项]            通过 stdin/stdout 行分隔 JSON-RPC 通信\n\
  nioma-core --socket <path> [选项]    Unix domain socket（长度前缀帧）\n\
\n\
选项：\n\
  --config-dir <dir>       数据目录（默认 $NIOMA_HOME 或 ~/.nioma）\n\
  --token <token>          连接握手令牌（默认 $NIOMA_CORE_TOKEN）\n\
  --node-entry <file>      Node Agent 宿主入口（headless.js，默认 $NIOMA_CORE_NODE_ENTRY）\n\
  --node-binary <file>     Node 可执行文件（默认 $NIOMA_CORE_NODE_BINARY）\n\
  --agent-idle-ms <ms>     Node Agent 宿主空闲回收阈值（默认 $NIOMA_CORE_AGENT_IDLE_MS 或 30000）\n\
  --log-level <level>      error|warn|info|debug（默认 $NIOMA_CORE_LOG_LEVEL 或 info）\n\
  --request-timeout-ms    请求默认超时（默认 30000）\n\
  --measure-tree <pid>     输出该 pid 的完整进程树资源 JSON（可配 --samples/--interval-ms）\n\
  --version                输出版本与协议版本\n\
  --print-contract         输出协议契约 JSON\n\
  --help                   显示帮助\n";

fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

pub fn default_config_dir() -> PathBuf {
    if let Some(home) = env_non_empty("NIOMA_HOME") {
        return PathBuf::from(home);
    }
    if let Some(home) = env_non_empty("HOME") {
        return PathBuf::from(home).join(".nioma");
    }
    PathBuf::from(".nioma")
}

pub fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<ParsedCommand, String> {
    let mut transport: Option<TransportKind> = None;
    let mut socket_path: Option<PathBuf> = None;
    let mut config_dir = default_config_dir();
    let mut token = env_non_empty("NIOMA_CORE_TOKEN");
    let mut node_entry = env_non_empty("NIOMA_CORE_NODE_ENTRY").map(PathBuf::from);
    let mut node_binary =
        env_non_empty("NIOMA_CORE_NODE_BINARY").unwrap_or_else(|| "node".to_string());
    let mut agent_idle_ms: u64 = env_non_empty("NIOMA_CORE_AGENT_IDLE_MS")
        .and_then(|value| value.parse().ok())
        .unwrap_or(30_000);
    let mut log_level = env_non_empty("NIOMA_CORE_LOG_LEVEL")
        .map(|value| LogLevel::parse(&value))
        .unwrap_or(LogLevel::Info);
    let mut request_timeout_ms: u64 = 30_000;
    let mut max_in_flight: usize = 64;
    let mut measure_pid: Option<u32> = None;
    let mut measure_samples: u32 = 1;
    let mut measure_interval_ms: u64 = 100;

    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let mut take_value = |name: &str| -> Result<String, String> {
            iter.next().ok_or_else(|| format!("参数 {name} 缺少取值"))
        };
        match arg.as_str() {
            "--stdio" => transport = Some(TransportKind::Stdio),
            "--socket" => {
                let value = take_value("--socket")?;
                socket_path = Some(PathBuf::from(value));
                transport = Some(TransportKind::Uds);
            }
            "--config-dir" => config_dir = PathBuf::from(take_value("--config-dir")?),
            "--token" => token = Some(take_value("--token")?),
            "--node-entry" => node_entry = Some(PathBuf::from(take_value("--node-entry")?)),
            "--node-binary" => node_binary = take_value("--node-binary")?,
            "--agent-idle-ms" => {
                agent_idle_ms = take_value("--agent-idle-ms")?
                    .parse()
                    .map_err(|_| "参数 --agent-idle-ms 必须是数字".to_string())?;
            }
            "--log-level" => log_level = LogLevel::parse(&take_value("--log-level")?),
            "--request-timeout-ms" => {
                request_timeout_ms = take_value("--request-timeout-ms")?
                    .parse()
                    .map_err(|_| "参数 --request-timeout-ms 必须是数字".to_string())?;
            }
            "--max-in-flight" => {
                max_in_flight = take_value("--max-in-flight")?
                    .parse()
                    .map_err(|_| "参数 --max-in-flight 必须是数字".to_string())?;
            }
            "--measure-tree" => {
                measure_pid = Some(
                    take_value("--measure-tree")?
                        .parse()
                        .map_err(|_| "参数 --measure-tree 必须是 pid".to_string())?,
                );
            }
            "--samples" => {
                measure_samples = take_value("--samples")?
                    .parse()
                    .map_err(|_| "参数 --samples 必须是数字".to_string())?;
            }
            "--interval-ms" => {
                measure_interval_ms = take_value("--interval-ms")?
                    .parse()
                    .map_err(|_| "参数 --interval-ms 必须是数字".to_string())?;
            }
            "--version" | "-V" => return Ok(ParsedCommand::Version),
            "--print-contract" => return Ok(ParsedCommand::Contract),
            "--help" | "-h" => return Ok(ParsedCommand::Help),
            other => return Err(format!("未知参数：{other}")),
        }
    }

    if let Some(pid) = measure_pid {
        return Ok(ParsedCommand::MeasureTree {
            pid,
            samples: measure_samples.max(1),
            interval_ms: measure_interval_ms.max(10),
        });
    }
    let transport = transport.ok_or_else(|| "必须指定 --stdio 或 --socket <path>".to_string())?;
    if transport == TransportKind::Uds && socket_path.is_none() {
        return Err("--socket 需要路径".to_string());
    }
    if transport == TransportKind::Uds
        && socket_path
            .as_ref()
            .map(|p| p.as_os_str().is_empty())
            .unwrap_or(true)
    {
        return Err("--socket 路径不能为空".to_string());
    }
    if let Some(path) = &node_entry {
        if !path.exists() {
            return Err(format!("--node-entry 不存在：{}", path.display()));
        }
    }
    if agent_idle_ms < 100 {
        agent_idle_ms = 100;
    }
    if max_in_flight == 0 {
        max_in_flight = 1;
    }
    Ok(ParsedCommand::Run(Config {
        transport,
        socket_path,
        config_dir,
        token,
        node_entry,
        node_binary,
        agent_idle_ms,
        log_level,
        request_timeout_ms,
        max_in_flight,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn defaults_for_stdio() {
        let parsed = parse_args(args(&["--stdio", "--config-dir", "/tmp/x"])).unwrap();
        match parsed {
            ParsedCommand::Run(config) => {
                assert_eq!(config.transport, TransportKind::Stdio);
                assert_eq!(config.config_dir, PathBuf::from("/tmp/x"));
                assert_eq!(
                    config.agent_idle_ms,
                    env_non_empty("NIOMA_CORE_AGENT_IDLE_MS")
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(30_000)
                );
            }
            _ => panic!("expected run"),
        }
    }

    #[test]
    fn rejects_unknown_argument() {
        assert!(parse_args(args(&["--stdio", "--nope"])).is_err());
    }

    #[test]
    fn requires_transport() {
        assert!(parse_args(args(&[])).is_err());
    }

    #[test]
    fn socket_sets_uds_transport() {
        match parse_args(args(&["--socket", "/tmp/core.sock"])).unwrap() {
            ParsedCommand::Run(config) => {
                assert_eq!(config.transport, TransportKind::Uds);
                assert_eq!(config.socket_path.unwrap(), PathBuf::from("/tmp/core.sock"));
            }
            _ => panic!("expected run"),
        }
    }

    #[test]
    fn version_and_contract_commands() {
        assert!(matches!(
            parse_args(args(&["--version"])).unwrap(),
            ParsedCommand::Version
        ));
        assert!(matches!(
            parse_args(args(&["--print-contract"])).unwrap(),
            ParsedCommand::Contract
        ));
        assert!(matches!(
            parse_args(args(&["--help"])).unwrap(),
            ParsedCommand::Help
        ));
    }
}
