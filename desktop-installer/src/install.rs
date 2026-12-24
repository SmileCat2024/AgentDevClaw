//! 安装状态机：解压 payload → 系统集成 → 快捷方式，进度经事件推送到 UI。
//!
//! 布局约定（与 NSIS 时代完全一致，升级无缝）：
//! ```text
//! <安装目录>\agentdev-claw-desktop.exe   ← tar 根（构建脚本放入）
//! <安装目录>\app\...                     ← tar 中的 staging 树
//! <安装目录>\uninstall.exe               ← 集成阶段自拷
//! ```
//! 覆盖升级语义对齐原 NSIS 钩子：解压前清 `app\guide`（纯分发资产，
//! 旧版残留会被指南目录树实时扫描成新旧混合侧栏），并按新 payload 的
//! 工作空间清单清理旧版残留的官方预制工作空间目录（覆盖解压不移除缺席文件，
//! 否则已下线的工作空间会被服务重新发现而复活在侧栏）。

use crate::integrate;
use crate::payload;
use crate::procguard;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use tauri::Emitter;

/// 序列化契约：UI（begin_install invoke）发 camelCase 键（installDir 等），
/// 与 Tauri 顶层参数的自动转换规则无关——嵌套结构体严格按 serde 定义解析。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOptions {
    pub install_dir: String,
    pub desktop_shortcut: bool,
    pub context_menu: bool,
    pub start_menu_shortcut: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "phase")]
pub enum Progress {
    /// 等待用户确认结束运行中的进程
    ConfirmKill { processes: Vec<procguard::RunningProcess> },
    Extracting { detail: String, pct: u8 },
    Integrating,
    Shortcuts,
    Done,
    Error { message: String },
}

/// 进度出口：向导 UI（Tauri 事件）或控制台（--cli 模式）。
pub enum Sink {
    Ui(tauri::AppHandle),
    Console,
}

impl Sink {
    pub fn emit(&self, progress: &Progress) {
        match self {
            Sink::Ui(app) => {
                let _ = app.emit("install-progress", progress);
            }
            Sink::Console => {
                if let Progress::Extracting { detail, pct } = progress {
                    // 控制台节流：只打印整 5% 台阶，避免刷屏
                    if pct % 5 == 0 {
                        println!("[{pct:3}%] {detail}");
                    }
                }
            }
        }
    }
}

pub fn emit_progress(sink: &Sink, progress: Progress) {
    sink.emit(&progress);
}

/// 执行完整安装。`kill_confirm` 在检测到运行中进程时等待确认
/// （`true` = 结束进程并继续，`false` = 取消安装）。
pub fn run(sink: &Sink, opts: &InstallOptions, version: &str, kill_confirm: Receiver<bool>) -> Result<(), String> {
    let install_dir = PathBuf::from(&opts.install_dir);
    std::fs::create_dir_all(&install_dir)
        .map_err(|e| format!("创建安装目录失败 {install_dir:?}：{e}（若为系统保护区如 Program Files，请换用户目录；本安装器按免管理员设计）"))?;
    // 双路径形态：plain（C:\...）给注册表 / PowerShell / 快捷方式 —— 这些
    // 消费方期望普通路径；long（\\?\C:\...）给文件系统写入 —— node_modules
    // 深层嵌套超过 260 字符限制时，无前缀的 std::fs 调用会静默失败。
    // canonicalize 在 Windows 返回 verbatim 路径（\\?\C:\...），必须先剥离
    // 前缀，否则 ARP 的 InstallLocation / DisplayIcon 会写成带 \\?\ 的形式。
    let resolved = install_dir
        .canonicalize()
        .map_err(|e| format!("解析安装目录失败：{e}"))?;
    let plain_dir = integrate::shell_compatible_path(&resolved);
    let install_dir = long_path(&plain_dir);

    // 1. 进程守卫：检测 → 确认 → 结束（CIM 路径匹配需要普通路径）
    let running = procguard::detect(&plain_dir);
    if !running.is_empty() {
        emit_progress(sink, Progress::ConfirmKill { processes: running.clone() });
        match kill_confirm.recv() {
            Ok(true) => procguard::kill_all(&running),
            _ => return Err("已取消安装".into()),
        }
    }

    // 2. 校验完整帧与布局；损坏安装包不应先删除旧版资产。
    let mut payload = payload::Payload::open_self().map_err(|e| e.to_string())?;
    let content = payload.inspect().map_err(|e| format!("安装数据损坏：{e}"))?;
    let total_bytes = content.bytes;

    // 3. 覆盖升级清理（NSIS PREINSTALL 语义）
    let guide_dir = install_dir.join("app").join("guide");
    if guide_dir.exists() {
        let _ = std::fs::remove_dir_all(&guide_dir);
    }

    // 覆盖解压不会移除新版 payload 中缺席的文件。旧预制 Agent 会被服务重新扫描，
    // 旧前端脚本也仍能通过静态路由访问；仅清安装目录内的分发文件，不碰用户数据根。
    remove_retired_work_group(&install_dir.join("app"))?;
    prune_stale_official_workspaces(&install_dir.join("app"), &content.official_workspace_entries)?;

    // 4. 流式解压，进度按已落盘的内容字节计算。
    payload.extract(&install_dir, |path, done_bytes| {
        let pct = if total_bytes > 0 { ((done_bytes as u128 * 100) / total_bytes as u128) as u8 } else { 0 };
        emit_progress(sink, Progress::Extracting { detail: path.display().to_string(), pct });
    }).map_err(|e| format!("解压失败：{e}"))?;

    // 5. 先验证主程序并准备快捷方式（Shell Link COM 写入可能失败；
    // 在所有本地文件操作成功前不发布 ARP/右键菜单，避免半安装入口）。
    let main_exe = install_dir.join(integrate::MAIN_EXE);
    if !main_exe.exists() {
        return Err(format!("payload 缺少主程序 {}（构建链拼接错误）", integrate::MAIN_EXE));
    }
    emit_progress(sink, Progress::Shortcuts);
    let main_exe_plain = plain_dir.join(integrate::MAIN_EXE);
    if opts.start_menu_shortcut || opts.desktop_shortcut {
        for (lnk, _) in integrate::shortcut_paths(opts.desktop_shortcut) {
            integrate::create_shortcut(&lnk, &main_exe_plain)?;
        }
    }

    // 6. 系统集成：最后写 ARP/右键菜单作为提交点。
    // ARP 含卸载器自拷；右键菜单参数与 desktop-open 前端契约一致。
    emit_progress(sink, Progress::Integrating);
    let estimated_kb = dir_size_kb(&install_dir);
    integrate::register_arp(&plain_dir, version, estimated_kb)?;
    if opts.context_menu {
        integrate::context_menu(&plain_dir, true)?;
    }

    // 7. 通知 Shell 刷新图标缓存（桌面快捷方式 / 应用和功能图标在覆盖升级后
    //    可能沿用旧 exe 的缓存图标；放在提交点之后，通知失败也不影响安装结果）。
    integrate::notify_shell_icons_changed();

    emit_progress(sink, Progress::Done);
    Ok(())
}

fn is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// 清理旧版安装中仍留在 `app/prebuilt-agents/official/` 的目录：新版 payload
/// 没有携带的条目（已下线工作空间）在覆盖解压后依然存在，会被服务扫描发现。
/// payload 未携带任何官方工作空间条目时不做清理，避免坏包清空现有安装。
fn prune_stale_official_workspaces(
    app: &Path,
    present: &std::collections::HashSet<String>,
) -> Result<(), String> {
    if present.is_empty() {
        return Ok(());
    }
    let official = app.join("prebuilt-agents").join("official");
    let meta = match std::fs::symlink_metadata(&official) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("检查旧工作空间目录失败 {official:?}：{error}")),
    };
    if is_link(&meta) {
        return Err(format!("无法安全清理旧工作空间目录：{official:?} 是链接或重解析点"));
    }
    if !meta.is_dir() {
        return Ok(());
    }
    let entries = std::fs::read_dir(&official)
        .map_err(|e| format!("读取旧工作空间目录失败 {official:?}：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取旧工作空间条目失败：{e}"))?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if present.contains(name.as_ref()) {
            continue;
        }
        let dest = entry.path();
        let meta = std::fs::symlink_metadata(&dest)
            .map_err(|e| format!("检查旧工作空间条目失败 {dest:?}：{e}"))?;
        if is_link(&meta) {
            return Err(format!("无法安全清理旧工作空间条目：{dest:?} 是链接或重解析点"));
        }
        let result = if meta.is_dir() {
            std::fs::remove_dir_all(&dest)
        } else {
            std::fs::remove_file(&dest)
        };
        result.map_err(|e| format!("清理旧工作空间条目失败 {dest:?}：{e}"))?;
    }
    Ok(())
}

// 只删除旧版随包安装的目录与静态资源。逐级检查重解析点，避免覆盖升级沿
// junction 或符号链接走到安装目录之外。
fn remove_retired_work_group(app: &Path) -> Result<(), String> {
    const DIRS: &[&str] = &[
        "prebuilt-agents/official/work-group",
        "server/routes/group-chat",
        "local-features/group-admin",
        "local-features/dist/group-admin",
    ];
    const FILES: &[&str] = &[
        "server/routes/group-chat.js",
        "public/images/agent-icons/work-group.svg",
        "public/styles/work-group.css",
        "public/src/modules/resources-viewer.js",
        "public/src/modules/wg-annotations.js",
        "public/src/modules/wg-context-menu.js",
        "public/src/modules/wg-core.js",
        "public/src/modules/wg-popover.js",
        "public/src/modules/wg-settings-panel.js",
        "public/src/modules/wg-state.js",
        "public/src/modules/wg-threads-panel.js",
        "public/src/modules/wg-voice-input.js",
    ];

    'assets: for (relative, is_dir) in DIRS.iter().map(|p| (p, true)).chain(FILES.iter().map(|p| (p, false))) {
        let mut dest = app.to_path_buf();
        let mut components = Path::new(relative).components().peekable();
        loop {
            let meta = match std::fs::symlink_metadata(&dest) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue 'assets,
                Err(error) => return Err(format!("检查旧工作群文件失败 {dest:?}：{error}")),
            };
            if is_link(&meta) {
                return Err(format!("无法安全清理旧工作群文件：{dest:?} 是链接或重解析点"));
            }
            match components.next() {
                Some(component) => dest.push(component.as_os_str()),
                None => break,
            }
        }
        let result = if is_dir { std::fs::remove_dir_all(&dest) } else { std::fs::remove_file(&dest) };
        result.map_err(|e| format!("清理旧工作群文件失败 {dest:?}：{e}"))?;
    }
    Ok(())
}

/// 目录占用估算（KB），写入 ARP EstimatedSize。
pub fn dir_size_kb(dir: &Path) -> u64 {
    fn walk(dir: &Path, acc: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                walk(&entry.path(), acc);
            } else {
                *acc += meta.len();
            }
        }
    }
    let mut bytes = 0u64;
    walk(dir, &mut bytes);
    bytes / 1024
}

/// 为本地绝对路径加 `\\?\` 长路径前缀。
///
/// 安装到 `%LOCALAPPDATA%` 后，`app\node_modules` 深层嵌套极易超过
/// Windows 260 字符路径限制，无前缀的 std::fs 调用会静默失败。本产品
/// 不支持 UNC 安装目录（`\\?\UNC\` 形态暂不处理）。
pub fn long_path(p: &Path) -> PathBuf {
    let s = p.display().to_string();
    if s.starts_with(r"\\?\") || s.starts_with(r"\\") {
        return PathBuf::from(s);
    }
    PathBuf::from(format!(r"\\?\{s}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_upgrade_removes_retired_assets_but_keeps_data() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::current_exe().unwrap().parent().unwrap()
            .join(format!("claw-install-test-{}-{nonce}", std::process::id()));
        let app = root.join("app");
        let retired = [
            app.join("prebuilt-agents/official/work-group/metadata.json"),
            app.join("local-features/dist/group-admin/src/bridge.js"),
            app.join("public/src/modules/wg-core.js"),
        ];
        let kept = [
            app.join("prebuilt-agents/official/programming-helper/metadata.json"),
            root.join("user-data/group-chats/chat.json"),
        ];
        for file in retired.iter().chain(&kept) {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "fixture").unwrap();
        }
        let first = remove_retired_work_group(&app);
        let second = remove_retired_work_group(&app);
        let retired_exists = retired.iter().any(|file| file.exists());
        let kept_intact = kept.iter().all(|file| std::fs::read(file).ok().as_deref() == Some(b"fixture"));
        std::fs::remove_dir_all(root).unwrap();
        first.unwrap();
        second.unwrap();
        assert!(!retired_exists);
        assert!(kept_intact);
    }

    #[test]
    fn prunes_retired_official_workspace_but_keeps_payload_ones() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::current_exe().unwrap().parent().unwrap()
            .join(format!("claw-prune-test-{}-{nonce}", std::process::id()));
        let app = root.join("app");
        let retired = app.join("prebuilt-agents/official/dispatch-console/metadata.json");
        let kept = [
            app.join("prebuilt-agents/official/programming-helper/metadata.json"),
            app.join("server.js"),
        ];
        for file in std::iter::once(&retired).chain(&kept) {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "fixture").unwrap();
        }
        let present: std::collections::HashSet<String> =
            ["programming-helper".to_string()].into_iter().collect();
        prune_stale_official_workspaces(&app, &present).unwrap();
        let retired_exists = retired.exists();
        let kept_intact = kept.iter().all(|file| std::fs::read(file).ok().as_deref() == Some(b"fixture"));
        // 空清单不做清理（坏包保护）。
        std::fs::create_dir_all(retired.parent().unwrap()).unwrap();
        std::fs::write(&retired, "fixture").unwrap();
        let empty = std::collections::HashSet::new();
        prune_stale_official_workspaces(&app, &empty).unwrap();
        let preserved_on_empty = retired.exists();
        std::fs::remove_dir_all(root).unwrap();
        assert!(!retired_exists);
        assert!(kept_intact);
        assert!(preserved_on_empty);
    }

    /// 锁定 UI invoke 的序列化契约：嵌套结构体字段按 serde 定义严格解析，
    /// 不享受 Tauri 顶层参数的 camelCase 自动转换。历史上 install_dir 漏了
    /// rename，直到真机点「安装」才以 "missing field install_dir" 暴露。
    #[test]
    fn install_options_deserializes_from_ui_camel_case() {
        let json = r#"{"installDir":"C:\\app","desktopShortcut":true,"contextMenu":false,"startMenuShortcut":true}"#;
        let opts: InstallOptions =
            serde_json::from_str(json).expect("UI camelCase 契约反序列化失败");
        assert_eq!(opts.install_dir, "C:\\app");
        assert!(opts.desktop_shortcut);
        assert!(!opts.context_menu);
        assert!(opts.start_menu_shortcut);
    }
}
