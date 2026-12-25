//! 页面发起的本地文件选择（壳进程弹自己的系统文件对话框）。
//!
//! 为什么不让 WebView2 自己弹 `<input type=file>` 的选择器：在部分 Windows
//! 机器上它打不开且没有任何报错——宿主进程以管理员身份运行时 WebView2 的
//! 文件选择器起不来（WebView2Feedback #802 / #3096），系统侧也可能偶发。
//! 改由壳进程开原生对话框，再把文件内容交给页面（前端
//! public/src/modules/file-picker.js）。
//!
//! 两个命令（权限声明见 build.rs 的 app_manifest 与
//! capabilities/main-window.json）：
//!   pick_local_file(extensions) -> { token, name, size } | null
//!     打开原生文件对话框；用户取消返回 null。选中后路径只留在壳内，交给
//!     页面的是一次性 token——页面拿不到路径，也传不了任意路径来读。
//!   read_local_file(token) -> ArrayBuffer
//!     凭 token 读取文件内容（一次性，10 分钟过期），页面据此构造 File。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri_plugin_dialog::DialogExt;

/// 待读取条目的存活上限：用户可能在对话框里停留一会儿，再选完立即拉取。
const TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
/// 与 server/routes/feature-repository.js 的 CHUNK_UPLOAD_MAX_TOTAL_BYTES 对齐。
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTENSIONS: usize = 8;

#[derive(Default)]
pub struct PickedFiles(Mutex<HashMap<String, PendingFile>>);

struct PendingFile {
    path: PathBuf,
    expires_at: Instant,
}

#[derive(serde::Serialize)]
pub struct PickedFileInfo {
    token: String,
    name: String,
    size: u64,
}

fn make_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:x}-{:x}-{:x}", nanos, seq, std::process::id())
}

fn prune_expired(map: &mut HashMap<String, PendingFile>) {
    let now = Instant::now();
    map.retain(|_, pending| pending.expires_at > now);
}

/// 白名单化前端传来的扩展名（仅字母数字，至多 8 个），过滤值不可用于任意路径。
fn sanitize_extensions(extensions: Option<Vec<String>>) -> Vec<String> {
    extensions
        .unwrap_or_default()
        .into_iter()
        .map(|ext| ext.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|ext| !ext.is_empty() && ext.len() <= 16 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
        .take(MAX_EXTENSIONS)
        .collect()
}

#[tauri::command]
pub async fn pick_local_file(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, PickedFiles>,
    extensions: Option<Vec<String>>,
) -> Result<Option<PickedFileInfo>, String> {
    let extensions = sanitize_extensions(extensions);
    let mut builder = app.dialog().file();
    // 与本插件自身的 open 命令一致：Windows / macOS 把对话框挂在主窗口上
    // （出现在窗口前面、模态跟随窗口）；其余平台无法设置父窗口。
    #[cfg(any(windows, target_os = "macos"))]
    {
        builder = builder.set_parent(&window);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = &window;
    if !extensions.is_empty() {
        let filters: Vec<&str> = extensions.iter().map(String::as_str).collect();
        builder = builder.add_filter("Files", &filters);
    }
    let Some(file_path) = builder.blocking_pick_file() else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|err| err.to_string())?;
    let metadata = std::fs::metadata(&path).map_err(|err| format!("{}: {err}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(format!(
            "文件超过 {} MB 上限",
            MAX_FILE_BYTES / (1024 * 1024)
        ));
    }
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "selected".to_string());
    let token = make_token();
    {
        let mut map = state.0.lock().map_err(|err| err.to_string())?;
        prune_expired(&mut map);
        map.insert(
            token.clone(),
            PendingFile {
                path,
                expires_at: Instant::now() + TOKEN_TTL,
            },
        );
    }
    Ok(Some(PickedFileInfo {
        token,
        name,
        size: metadata.len(),
    }))
}

#[tauri::command]
pub fn read_local_file(
    state: tauri::State<'_, PickedFiles>,
    token: String,
) -> Result<tauri::ipc::Response, String> {
    let pending = {
        let mut map = state.0.lock().map_err(|err| err.to_string())?;
        prune_expired(&mut map);
        map.remove(&token)
    };
    let Some(pending) = pending else {
        return Err("文件选择已过期，请重新选择".to_string());
    };
    let bytes = std::fs::read(&pending.path)
        .map_err(|err| format!("{}: {err}", pending.path.display()))?;
    Ok(tauri::ipc::Response::new(bytes))
}
