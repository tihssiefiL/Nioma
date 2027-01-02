//! Nioma Rust Core 原型：本地常驻核心服务（R0–R2）。
//!
//! 模块：
//! - `config`：参数与环境解析
//! - `logging`：JSON 结构化日志（stderr）
//! - `platform`：RSS / CPU 诊断
//! - `ipc`：stdio 行分隔 JSON 与 UDS 长度前缀帧编解码
//! - `cancel`：请求取消令牌
//! - `supervisor`：Node Agent 宿主进程生命周期（按需启动/握手/空闲回收/崩溃检测）
//! - `server`：RPC 分发、连接并发、事件广播、优雅退出

pub mod cancel;
pub mod config;
pub mod ipc;
pub mod logging;
pub mod platform;
pub mod server;
pub mod supervisor;
pub mod tree;
