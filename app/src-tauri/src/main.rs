// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Windows, evergreen: if the drive carries its own frozen WebView2 runtime
    // (app/windows/webview2/), use it instead of the host's auto-updating copy.
    // That way the app opens the same way years from now, even on an offline PC
    // or one where the system WebView2 is missing or broken. docs/evergreen.md.
    #[cfg(windows)]
    if std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER").is_none() {
        if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("webview2"))) {
            if dir.join("msedgewebview2.exe").is_file() {
                #[allow(unused_unsafe)] // set_var is unsafe from Rust edition 2024 on
                // SAFETY: single-threaded at this point, before any window or thread exists.
                unsafe { std::env::set_var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", &dir) };
            }
        }
    }
    keep_webview_data_off_the_host();
    audience_search_app::run()
}

/// SPEC.md: "Nothing left on the host." The web view's own files go to the drive (see
/// `api::webview_data_dir`). Linux: the Mesa graphics driver would also cache compiled
/// shaders in ~/.cache; turn that off.
fn keep_webview_data_off_the_host() {
    #[cfg(target_os = "linux")]
    for var in ["MESA_SHADER_CACHE_DISABLE", "MESA_GLSL_CACHE_DISABLE"] {
        if std::env::var_os(var).is_none() {
            #[allow(unused_unsafe)]
            // SAFETY: single-threaded at this point, before any window or thread exists.
            unsafe { std::env::set_var(var, "true") };
        }
    }
}
