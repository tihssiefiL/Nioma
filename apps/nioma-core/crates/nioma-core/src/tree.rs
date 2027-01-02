//! 进程树资源统计：按父子关系递归汇总 RSS 与 CPU 时间。
//!
//! macOS 使用 libproc（`proc_listchildpids` / `proc_pid_rusage`），Linux 读取 `/proc`；
//! 不依赖外部 `ps` 命令，可在受限环境中统计完整进程树（Core + Node 宿主 + Agent Runtime）。

use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub struct ProcStat {
    pub pid: u32,
    /// 父进程 pid（根节点为 0）。
    pub ppid: u32,
    pub rss_bytes: u64,
    pub cpu_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TreeStat {
    pub processes: Vec<ProcStat>,
    pub rss_bytes: u64,
    pub cpu_ms: u64,
}

impl TreeStat {
    pub fn to_json(&self) -> Value {
        json!({
            "ts": crate::logging::now_ms(),
            "rssBytes": self.rss_bytes,
            "cpuMs": self.cpu_ms,
            "processes": self.processes.iter().map(|item| json!({
                "pid": item.pid,
                "ppid": item.ppid,
                "rssBytes": item.rss_bytes,
                "cpuMs": item.cpu_ms,
            })).collect::<Vec<_>>(),
        })
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::ProcStat;

    #[link(name = "proc")]
    extern "C" {
        fn proc_listchildpids(ppid: i32, buffer: *mut libc::c_void, buffersize: i32) -> i32;
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut libc::c_void) -> i32;
    }

    const RUSAGE_INFO_V4: i32 = 4;

    pub fn children(pid: u32) -> Vec<u32> {
        // 预留足够大的缓冲区（每项 4 字节）；返回字节数。
        let mut buffer = vec![0i32; 4096];
        let bytes = unsafe {
            proc_listchildpids(
                pid as i32,
                buffer.as_mut_ptr() as *mut libc::c_void,
                (buffer.len() * 4) as i32,
            )
        };
        if bytes <= 0 {
            return Vec::new();
        }
        // libproc 返回写入的 pid 数量（不是字节数）。
        let count = bytes as usize;
        buffer[..count]
            .iter()
            .map(|value| *value as u32)
            .filter(|value| *value > 0)
            .collect()
    }

    pub fn stat(pid: u32) -> Option<ProcStat> {
        // rusage_info_v4 布局：uuid[16] + 8 字节字段序列；
        // ri_user_time @16 / ri_system_time @24 / ri_resident_size @64。
        let mut buffer = [0u8; 256];
        let result = unsafe {
            proc_pid_rusage(
                pid as i32,
                RUSAGE_INFO_V4,
                buffer.as_mut_ptr() as *mut libc::c_void,
            )
        };
        if result != 0 {
            return None;
        }
        let read_u64 = |offset: usize| -> u64 {
            let mut bytes = [0u8; 8];
            bytes.copy_from_slice(&buffer[offset..offset + 8]);
            u64::from_ne_bytes(bytes)
        };
        let user_ns = read_u64(16);
        let system_ns = read_u64(24);
        let resident = read_u64(64);
        Some(ProcStat {
            pid,
            ppid: 0,
            rss_bytes: resident,
            cpu_ms: (user_ns + system_ns) / 1_000_000,
        })
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::ProcStat;

    pub fn children(pid: u32) -> Vec<u32> {
        let mut result = Vec::new();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return result;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Ok(candidate) = name.parse::<u32>() else {
                continue;
            };
            if let Some(parent) = ppid(candidate) {
                if parent == pid {
                    result.push(candidate);
                }
            }
        }
        result
    }

    fn ppid(pid: u32) -> Option<u32> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let close = text.rfind(')')?;
        let rest: Vec<&str> = text[close + 1..].split_whitespace().collect();
        // rest[0]=state, rest[1]=ppid
        rest.get(1)?.parse().ok()
    }

    pub fn stat(pid: u32) -> Option<ProcStat> {
        let statm = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
        let resident_pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page_size <= 0 {
            return None;
        }
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let close = stat.rfind(')')?;
        let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
        // rest[11]=utime, rest[12]=stime（以 USER_HZ 计）
        let ticks_per_sec = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
        let utime: u64 = rest.get(11).and_then(|v| v.parse().ok()).unwrap_or(0);
        let stime: u64 = rest.get(12).and_then(|v| v.parse().ok()).unwrap_or(0);
        Some(ProcStat {
            pid,
            ppid: 0,
            rss_bytes: resident_pages * page_size as u64,
            cpu_ms: ((utime + stime) * 1000) / ticks_per_sec,
        })
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod imp {
    use super::ProcStat;

    pub fn children(_pid: u32) -> Vec<u32> {
        Vec::new()
    }

    pub fn stat(_pid: u32) -> Option<ProcStat> {
        None
    }
}

/// 递归采集以 `root` 为根的完整进程树（含所有子孙进程）。
pub fn collect_tree(root: u32) -> TreeStat {
    let mut processes = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![(root, 0u32)];
    while let Some((pid, parent)) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(mut stat) = imp::stat(pid) {
            stat.ppid = parent;
            processes.push(stat);
        }
        for child in imp::children(pid) {
            stack.push((child, pid));
        }
    }
    let rss_bytes = processes.iter().map(|item| item.rss_bytes).sum();
    let cpu_ms = processes.iter().map(|item| item.cpu_ms).sum();
    TreeStat {
        processes,
        rss_bytes,
        cpu_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_includes_self_and_has_plausible_rss() {
        let tree = collect_tree(std::process::id());
        assert!(tree
            .processes
            .iter()
            .any(|item| item.pid == std::process::id()));
        assert!(tree.rss_bytes > 0);
        // cpu_ms 允许为 0（刚启动），但不应溢出为巨大值
        assert!(tree.cpu_ms < 1000 * 60 * 60 * 24);
    }

    #[cfg(unix)]
    #[test]
    fn tree_includes_child_process() {
        use std::process::{Command, Stdio};
        let mut child = Command::new("sleep")
            .arg("5")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let child_pid = child.id();
        // 给进程表一点时间（macOS 立即生效，Linux /proc 同步创建）
        let mut found = false;
        for _ in 0..20 {
            let tree = collect_tree(std::process::id());
            if tree.processes.iter().any(|item| item.pid == child_pid) {
                found = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(found, "进程树应包含子进程 {child_pid}");
    }

    #[test]
    fn tree_json_shape() {
        let tree = collect_tree(std::process::id());
        let value = tree.to_json();
        assert!(value["rssBytes"].as_u64().unwrap_or(0) > 0);
        assert!(value["processes"].is_array());
    }
}
