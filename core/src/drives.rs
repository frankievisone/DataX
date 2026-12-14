//! Find AUDIENCE folders on mounted drives, on Windows, macOS and Linux.
//! Used by the app's `find_drives` command (docs/app-api.md, docs/cross-platform.md).
//!
//! Order: the folder the app runs from (normal case: the app lives on the drive at
//! AUDIENCE/app/<os>/), then every mounted volume's top level. A folder counts when it
//! holds data/audience.duckdb.

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct FoundDrive {
    /// The AUDIENCE folder.
    pub path: PathBuf,
    /// Volume name for display, e.g. "T7".
    pub label: String,
}

pub const FOLDER: &str = "AUDIENCE";

fn has_db(dir: &Path) -> bool {
    dir.join("data").join("audience.duckdb").is_file()
}

/// Walk up from `start` (e.g. the executable's folder) looking for an AUDIENCE folder.
/// Handles AUDIENCE/app/windows/x.exe, AUDIENCE/app/mac/X.app/Contents/MacOS/x and
/// AUDIENCE/app/linux/x.AppImage (AppImages report their real location in $APPIMAGE).
pub fn from_app_location(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    for _ in 0..8 {
        let dir = cur?;
        if has_db(dir) {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

/// Top-level folders where removable volumes appear on this OS.
pub fn mount_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    roots.push(PathBuf::from("/Volumes"));
    #[cfg(target_os = "linux")]
    {
        let user = std::env::var("USER").unwrap_or_default();
        if !user.is_empty() {
            roots.push(PathBuf::from("/media").join(&user)); // Ubuntu, Debian
            roots.push(PathBuf::from("/run/media").join(&user)); // Fedora, Arch, openSUSE
        }
        roots.push(PathBuf::from("/media"));
        roots.push(PathBuf::from("/mnt"));
    }
    #[cfg(windows)]
    {
        for letter in b'C'..=b'Z' {
            roots.push(PathBuf::from(format!("{}:\\", letter as char)));
        }
    }
    roots
}

/// Every volume directly under the given roots that has an AUDIENCE folder with a database.
/// On Windows the roots are the drives themselves, so AUDIENCE sits right under them.
pub fn scan(roots: &[PathBuf]) -> Vec<FoundDrive> {
    let mut out = Vec::new();
    let mut check = |vol: &Path, label: String| {
        let cand = vol.join(FOLDER);
        if has_db(&cand) && !out.iter().any(|d: &FoundDrive| d.path == cand) {
            out.push(FoundDrive { path: cand, label });
        }
    };
    for root in roots {
        if !usable_root(root) || !root.is_dir() {
            continue;
        }
        // The root itself may be a volume (Windows drive letters, /mnt used directly).
        let root_label = root.display().to_string();
        check(root, root_label);
        if is_drive_letter(root) {
            continue; // a Windows drive is the volume itself: only X:\AUDIENCE counts
        }
        if let Ok(entries) = std::fs::read_dir(root) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    let label = e.file_name().to_string_lossy().to_string();
                    check(&p, label);
                }
            }
        }
    }
    out
}

/// `C:\` style roots (Windows drive letters).
fn is_drive_letter(root: &Path) -> bool {
    let s = root.as_os_str().to_string_lossy();
    let b = s.as_bytes();
    b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Windows: skip drive letters with no volume and network drives, which can take seconds
/// to answer when disconnected. Elsewhere every root is usable.
#[cfg(windows)]
fn usable_root(root: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    if !is_drive_letter(root) {
        return true;
    }
    let wide: Vec<u16> = root.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 string that outlives the call.
    let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
    // 0 unknown, 1 no root directory (nothing mounted), 4 remote (network share).
    !matches!(kind, 0 | 1 | 4)
}

#[cfg(not(windows))]
fn usable_root(_root: &Path) -> bool {
    true
}

/// What the app's `find_drives` command returns: the app's own drive first, then others.
pub fn find_drives(app_dir: Option<&Path>) -> Vec<FoundDrive> {
    let mut out = Vec::new();
    // AppImage: the executable runs from a temporary mount; $APPIMAGE is the real file.
    let appimage = std::env::var_os("APPIMAGE").map(PathBuf::from);
    let start = appimage.as_deref().and_then(Path::parent).or(app_dir);
    if let Some(dir) = start.and_then(from_app_location) {
        let label = dir
            .parent()
            .and_then(|p| p.file_name())
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "This drive".into());
        out.push(FoundDrive { path: dir, label });
    }
    for d in scan(&mount_roots()) {
        if !out.iter().any(|x| x.path == d.path) {
            out.push(d);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fake_drive(root: &Path, vol: &str) -> PathBuf {
        let a = root.join(vol).join(FOLDER);
        fs::create_dir_all(a.join("data")).unwrap();
        fs::write(a.join("data").join("audience.duckdb"), b"x").unwrap();
        fs::create_dir_all(a.join("app").join("mac").join("AudienceSearch.app").join("Contents").join("MacOS")).unwrap();
        fs::create_dir_all(a.join("app").join("linux")).unwrap();
        a
    }

    #[test]
    fn finds_drives_under_mount_roots() {
        let root = std::env::temp_dir().join(format!("aud-drives-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let t7 = fake_drive(&root, "T7");
        fs::create_dir_all(root.join("OtherStick")).unwrap(); // no AUDIENCE folder
        let found = scan(&[root.clone(), root.join("does-not-exist")]);
        assert_eq!(found, vec![FoundDrive { path: t7.clone(), label: "T7".into() }]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn drive_letters_are_recognised() {
        assert!(is_drive_letter(Path::new("E:\\")));
        assert!(is_drive_letter(Path::new("e:/")));
        assert!(!is_drive_letter(Path::new("/media")));
        assert!(!is_drive_letter(Path::new("E:\\T7")));
    }

    #[test]
    fn finds_drive_from_app_location_on_each_os_layout() {
        let root = std::env::temp_dir().join(format!("aud-applocation-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let t7 = fake_drive(&root, "T7");
        let mac_exe_dir = t7.join("app").join("mac").join("AudienceSearch.app").join("Contents").join("MacOS");
        assert_eq!(from_app_location(&mac_exe_dir), Some(t7.clone()));
        assert_eq!(from_app_location(&t7.join("app").join("linux")), Some(t7.clone()));
        assert_eq!(from_app_location(&root), None);
        let _ = fs::remove_dir_all(&root);
    }
}
