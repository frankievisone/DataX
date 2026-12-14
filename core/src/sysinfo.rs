//! Host information used to pick normal or low-memory mode.
//! Linux is tested; macOS and Windows paths are written to the platform APIs but could not
//! be compiled in the first session (no cross targets). Verify them in Phase 5.

/// Total physical RAM in bytes, or 16 GiB if it can't be determined.
pub fn total_ram_bytes() -> u64 {
    platform_ram().unwrap_or(16 << 30)
}

/// Low-memory mode below 30 GiB (same threshold as the Python engine).
pub fn default_low_memory() -> bool {
    total_ram_bytes() < 30 * (1 << 30)
}

#[cfg(target_os = "linux")]
fn platform_ram() -> Option<u64> {
    let s = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = s.lines().find(|l| l.starts_with("MemTotal"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

#[cfg(target_os = "macos")]
fn platform_ram() -> Option<u64> {
    let mut size: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    let name = b"hw.memsize\0";
    // SAFETY: name is NUL-terminated; size/len point to a u64 and its size.
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr() as *const libc::c_char,
            &mut size as *mut u64 as *mut libc::c_void,
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    (rc == 0 && size > 0).then_some(size)
}

#[cfg(windows)]
fn platform_ram() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: MEMORYSTATUSEX is plain data; dwLength must be set before the call.
    unsafe {
        let mut st: MEMORYSTATUSEX = std::mem::zeroed();
        st.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        (GlobalMemoryStatusEx(&mut st) != 0).then_some(st.ullTotalPhys)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn platform_ram() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn ram_is_plausible() {
        let r = super::total_ram_bytes();
        assert!(r >= 1 << 30 && r < 1 << 50);
    }
}
