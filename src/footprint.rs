//! How much memory a process costs the machine.
//!
//! Resident size does not say: macOS compresses and swaps the pages of a process that sits idle, so a host that has
//! run for days can show a quarter of what it holds, and it counts pages other processes share.

/// The memory process `pid` holds, in bytes, whether it is resident, compressed or swapped out; `None` if it is gone or
/// is not ours to ask about. macOS: `phys_footprint`, as Activity Monitor shows. Linux: anonymous memory and swap, which
/// like it leaves out file pages the kernel can drop, and costs no walk of the page tables (`smaps_rollup` takes
/// milliseconds for a large process).
#[cfg(target_os = "macos")]
pub fn footprint(pid: u32) -> Option<u64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v0>::zeroed();
    let read = unsafe { libc::proc_pid_rusage(pid as libc::c_int, libc::RUSAGE_INFO_V0, usage.as_mut_ptr().cast()) };
    (read == 0).then(|| unsafe { usage.assume_init() }.ri_phys_footprint)
}

#[cfg(target_os = "linux")]
pub fn footprint(pid: u32) -> Option<u64> {
    anonymous(&std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn footprint(_pid: u32) -> Option<u64> {
    None
}

/// Anonymous memory and swap in a `/proc/<pid>/status`, in bytes.
#[cfg(any(target_os = "linux", test))]
fn anonymous(status: &str) -> Option<u64> {
    let kib = |key: &str| -> Option<u64> {
        let line = status.lines().find_map(|line| line.strip_prefix(key))?;
        line.trim().strip_suffix("kB")?.trim().parse().ok()
    };
    Some((kib("RssAnon:")? + kib("VmSwap:").unwrap_or(0)) * 1024)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn it_grows_with_what_a_process_holds_and_a_process_that_is_gone_has_none() {
        let before = footprint(std::process::id()).expect("our own footprint");
        let held = vec![1u8; 64 << 20];
        let after = footprint(std::process::id()).unwrap();
        // Other tests in this process free memory meanwhile.
        assert!(after > before + (32 << 20), "{before} then {after}");
        drop(std::hint::black_box(held));
        assert_eq!(footprint(u32::MAX >> 1), None);
    }

    #[test]
    fn linux_counts_anonymous_memory_and_swap_but_not_file_pages() {
        let status =
            "Name:\tnode\nVmRSS:\t  300000 kB\nRssAnon:\t  200000 kB\nRssFile:\t  100000 kB\nVmSwap:\t    5000 kB\n";
        assert_eq!(anonymous(status), Some(205_000 * 1024));
        // A kernel thread, or a zombie, has no memory lines.
        assert_eq!(anonymous("Name:\tnode\nState:\tZ (zombie)\n"), None);
    }
}
