//! 平台相关资源诊断：当前进程 RSS 与 CPU 时间。

/// 当前进程常驻内存（字节）。
#[cfg(target_os = "linux")]
pub fn current_rss_bytes() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let resident = statm.split_whitespace().nth(1)?.parse::<u64>().ok()?;
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page_size <= 0 {
        return None;
    }
    Some(resident * page_size as u64)
}

#[cfg(target_os = "macos")]
#[allow(deprecated)]
pub fn current_rss_bytes() -> Option<u64> {
    use std::mem::size_of;
    let mut info: libc::mach_task_basic_info_data_t = unsafe { std::mem::zeroed() };
    let mut count = (size_of::<libc::mach_task_basic_info_data_t>() / size_of::<libc::natural_t>())
        as libc::mach_msg_type_number_t;
    let result = unsafe {
        libc::task_info(
            libc::mach_task_self(),
            libc::MACH_TASK_BASIC_INFO,
            &mut info as *mut _ as libc::task_info_t,
            &mut count,
        )
    };
    if result == libc::KERN_SUCCESS {
        Some(info.resident_size as u64)
    } else {
        None
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn current_rss_bytes() -> Option<u64> {
    None
}

/// 当前进程累计 CPU 时间（用户态 + 内核态，毫秒）。
pub fn cpu_time_ms() -> Option<u64> {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) };
    if result != 0 {
        return None;
    }
    let tv_sec = usage.ru_utime.tv_sec + usage.ru_stime.tv_sec;
    let tv_usec = usage.ru_utime.tv_usec + usage.ru_stime.tv_usec;
    Some((tv_sec as u64) * 1000 + (tv_usec as u64) / 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rss_and_cpu_are_plausible() {
        let rss = current_rss_bytes().expect("rss available on supported platforms");
        assert!(rss > 0);
        assert!(rss < 16 * 1024 * 1024 * 1024);
        assert!(cpu_time_ms().is_some());
    }
}
