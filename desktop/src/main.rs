// Claw 桌面壳（Tauri）。
//
// 桌面进程启动并观察服务（见 docs/protocols/service-lifecycle.md）：
//   启动：冷启动时主窗口直接加载壳内嵌的启动页，不依赖服务探测或进程创建；
//         后台连接已有 ready 服务，或启动 supervisor；服务就绪后导航到工作台。
//         重开（后台 watcher 的首次探测在有界等待内确认已有 ready 服务）时
//         主窗口首帧直接加载工作台，跳过启动页、健康等待与导航。
//   单实例：重复运行 exe 只激活已有实例（聚焦主窗口），第二实例随即退出；
//           第二实例携带右键唤起参数（--claw-open/--claw-new-chat）时同时
//           把请求转发给已运行实例的 webview（见 deliver_open_request）
//   右键唤起：desktop-installer/src/integrate.rs 安装时写入 HKCU
//           Directory\Background 菜单「在编程小助手中打开 / 创建会话」。
//           冷启动把参数拼进窗口 URL query，已运行则经 single-instance argv
//           转发；前端统一在 public/src/modules/desktop-open.js 消费
//   权限：WebView 权限对 Claw 服务源自动放行（通知等），不弹用户询问
//   就绪探测：直连本机 health，不读或发送内部令牌；只将返回 ready 的服务
//           视为可连接目标（就绪响应不是服务身份凭证）。
//   关窗：弹确认弹窗（壳内嵌 close-dialog 页面承载，不依赖服务就绪）：
//         「最小化到系统托盘」隐藏界面，服务和宿主继续运行，可从托盘恢复；
//         「退出程序」走退出路径；Esc / Alt+F4 取消
//   退出：用户在设置或托盘选择退出 → server 自主有序关闭；
//         宿主随服务退出，显式退出等待超时后只清理自己创建的服务子树
//
// 当前为开发切片形态：仓库根取编译期 CARGO_MANIFEST_DIR（CLAW_DESKTOP_ROOT
// 可指向 pack:desktop 产出的发布树）；Node 优先用发布树 runtime/ 内的随包
// 副本，缺失时回退 PATH。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod file_reference_drop;
mod local_file_picker;
mod startup_trace;

use startup_trace::StartupTrace;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PermissionResponse;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// 托管目标树：CLAW_DESKTOP_ROOT 显式指定（pack:desktop 产出的发布树）；
/// 打包布局取 exe 同级 app/（bundle.resources 映射，以 server.js 存在性
/// 识别）；缺省（开发态）取编译期仓库根。
fn repo_root() -> PathBuf {
    if let Ok(p) = std::env::var("CLAW_DESKTOP_ROOT") {
        return PathBuf::from(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join("app");
            if bundled.join("server.js").is_file() {
                return bundled;
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("desktop/ 的上级即仓库根")
        .to_path_buf()
}

/// Node 解释器：发布树 runtime/ 随包副本优先，开发态回退 PATH。
fn node_command() -> Command {
    let bundled = repo_root()
        .join("runtime")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    if bundled.exists() {
        return Command::new(bundled);
    }
    Command::new("node")
}

/// Claw 数据根：与 server/shared/constants.js 的 resolveUserDataDir 同语义
/// （AGENTDEV_DATA_DIR 覆盖，默认 ~/.agentdev/AgentDevClaw）。仅用于定位
/// .env；注意定位发生在 .env 注入之前，.env 里写 AGENTDEV_DATA_DIR 只会
/// 传给子进程，不改变 .env 自身的查找位置。
fn claw_data_root() -> Option<PathBuf> {
    if let Some(raw) = std::env::var_os("AGENTDEV_DATA_DIR") {
        let trimmed = raw.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(".agentdev").join("AgentDevClaw"))
}

/// .env 文件查找候选（取第一个存在者）：
///   1. CLAW_ENV_FILE 显式指定的路径
///   2. Claw 数据根目录下的 .env（见 claw_data_root；用户数据目录随升级
///      保留，不受安装目录覆盖影响）
fn env_file_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("CLAW_ENV_FILE") {
        let trimmed = path.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(root) = claw_data_root() {
        candidates.push(root.join(".env"));
    }
    candidates
}

/// 最小 .env 解析：每行 `KEY=VALUE`；空行与 `#` 开头的整行注释跳过
/// （不支持行内注释，`#` 属于值的一部分）；支持 `export ` 前缀；值两侧
/// 的空白剥除，成对的双引号或单引号包裹剥除；key 为空或含
/// [A-Za-z0-9_] 之外字符的行忽略。
fn parse_env_file(text: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim().strip_prefix("export ").unwrap_or(raw_line.trim());
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let mut value = value.trim();
        let bytes = value.as_bytes();
        if bytes.len() >= 2 {
            let first = bytes[0];
            let last = bytes[value.len() - 1];
            if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
                value = &value[1..value.len() - 1];
            }
        }
        pairs.push((key.to_string(), value.to_string()));
    }
    pairs
}

/// 桌面壳进程启动最早期加载一次 .env：把文件中尚未存在于真实环境的
/// 变量注入本进程（真实环境变量优先，.env 永不覆盖），使 service_port()
/// 与随后 spawn 的 supervisor/server 子进程（环境继承）读到同一份配置。
/// 典型用途：PORT / AGENTDEV_VIEWER_PORT 随文件持久生效，无需系统级
/// 环境变量。改动 .env 后需完全退出旧实例再启动（单实例插件会把再次
/// 启动转交给已运行实例，配置不会重读）。
fn load_env_file() {
    let Some(path) = env_file_candidates().into_iter().find(|p| p.is_file()) else {
        return;
    };
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            let mut applied = 0usize;
            for (key, value) in parse_env_file(&text) {
                if std::env::var_os(&key).is_some() {
                    continue; // 真实环境变量优先，保持一次性覆盖能力
                }
                std::env::set_var(&key, &value);
                applied += 1;
            }
            eprintln!(
                "[claw-desktop] loaded {applied} env var(s) from {}",
                path.display()
            );
        }
        Err(err) => {
            eprintln!("[claw-desktop] failed to read {}: {err}", path.display());
        }
    }
}

fn service_port() -> u16 {
    std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(14200)
}

/// 读取与 run-supervised.js 相同的环境变量保证优雅窗口同步，+2s 留给 supervisor 自身收尾。
fn supervisor_grace() -> Duration {
    let ms = std::env::var("CLAW_SUPERVISOR_GRACE_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(10_000);
    Duration::from_millis(ms + 2_000)
}

fn json_field<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    body.split_once(&format!("\"{key}\""))?
        .1
        .trim_start()
        .strip_prefix(':')
        .map(str::trim_start)
}

fn json_string_field<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    let value = json_field(body, key)?.strip_prefix('"')?;
    Some(&value[..value.find('"')?])
}

fn json_u32_field(body: &str, key: &str) -> Option<u32> {
    let value = json_field(body, key)?;
    let digits: String = value.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// 标记只用于让真实 Claw 识别本机只读探测，不携带任何凭证。
fn health_request(port: u16) -> String {
    format!(
        "GET /protoclaw/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
         X-Claw-Desktop-Probe: 1\r\nConnection: close\r\n\r\n"
    )
}

/// 响应首行的状态码（`HTTP/1.1 200 OK` → 200），首行不是 HTTP/1.x 时为 None。
fn http_status(line: &str) -> Option<u16> {
    let mut parts = line.split_whitespace();
    if !parts.next()?.starts_with("HTTP/1.") {
        return None;
    }
    parts.next()?.parse().ok()
}

/// 常规调用点（watcher 周期探测、退出前的身份确认）的连接超时。
const HEALTH_CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
/// 响应读超时：与连接超时分开，服务已接受连接但应答偏慢时仍要拿到结果。
const HEALTH_READ_TIMEOUT: Duration = Duration::from_millis(700);
/// 启动等待期间的单轮探测连接超时：端口尚未监听时一次探测可能一直耗到
/// 连接超时，把实际轮询周期拉长（实测「服务就绪 → 桌面确认」空隙上界
/// 约 750ms，远大于轮询间隔能解释的范围）。启动路径单独用短超时。
const STARTUP_PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(100);
/// 启动等待期间的轮询间隔：短超时下重试代价低，间隔同步收紧。
const STARTUP_PROBE_INTERVAL: Duration = Duration::from_millis(50);

/// 发一次健康探测，返回 (状态码, 响应体)。连不上或应答不是 HTTP 时为 None。
fn health_get(port: u16, connect_timeout: Duration) -> Option<(u16, String)> {
    let address = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect_timeout(
        &address.parse().expect("loopback addr"),
        connect_timeout,
    ) else {
        return None;
    };
    let _ = stream.set_read_timeout(Some(HEALTH_READ_TIMEOUT));
    if stream.write_all(health_request(port).as_bytes()).is_err() {
        return None;
    }

    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    let (headers, body) = response.split_once("\r\n\r\n")?;
    let status = http_status(headers.lines().next()?)?;
    Some((status, body.to_string()))
}

/// 就绪服务的 PID：只认 Claw ready 健康响应——200 + ok:true + state:"ready"，
/// 且自报 appPort 等于所探测端口（防被转发到别的实例）。
fn ready_pid(port: u16, status: u16, body: &str) -> Option<u32> {
    if status != 200
        || !json_field(body, "ok").is_some_and(|value| value.starts_with("true"))
        || json_string_field(body, "state") != Some("ready")
        || json_u32_field(body, "appPort") != Some(u32::from(port))
    {
        return None;
    }
    json_u32_field(body, "pid").filter(|pid| *pid > 0)
}

/// 只把返回 Claw ready 健康响应的本地服务视为可连接目标。
/// PID 用于后续比较，不是经认证的进程身份。401 不触发凭证重试。
/// connect_timeout 供启动等待用短超时（见 STARTUP_PROBE_CONNECT_TIMEOUT），
/// 其余调用点沿用 HEALTH_CONNECT_TIMEOUT。
fn service_ready_pid(port: u16, connect_timeout: Duration) -> Option<u32> {
    let (status, body) = health_get(port, connect_timeout)?;
    ready_pid(port, status, &body)
}

fn spawn_supervisor(trace: &StartupTrace) -> std::io::Result<Child> {
    let repo_root = repo_root();
    let node_path = repo_root
        .join("runtime")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let mut cmd = node_command();
    cmd.args(["scripts/run-supervised.js"])
        .current_dir(&repo_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if node_path.is_file() {
        cmd.env("AGENTDEV_STUDIO_NODE_PATH", &node_path)
            .env("AGENTDEV_STUDIO_NPM_PATH", repo_root.join("runtime").join("npm").join("bin").join("npm-cli.js"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn()?;
    trace.number("supervisor-spawned", "supervisorPid", child.id());
    // 管道必须持续排空，否则缓冲写满会阻塞 supervisor。
    if let Some(stdout) = child.stdout.take() {
        drain_logs(stdout, Some(trace.clone()));
    }
    if let Some(stderr) = child.stderr.take() {
        drain_logs(stderr, None);
    }
    Ok(child)
}

fn drain_logs<R: Read + Send + 'static>(stream: R, trace: Option<StartupTrace>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            if let Some(trace) = &trace {
                trace.service_line(&line);
            }
            eprintln!("[claw] {line}");
        }
    });
}

/// 启动路径专用的就绪探测：短连接超时 + 短间隔轮询（见
/// STARTUP_PROBE_CONNECT_TIMEOUT / STARTUP_PROBE_INTERVAL），把「服务已
/// 就绪 → 桌面确认」的空隙压到轮询间隔量级。
fn startup_ready_pid(port: u16) -> Option<u32> {
    service_ready_pid(port, STARTUP_PROBE_CONNECT_TIMEOUT)
}

fn wait_service_ready(port: u16, timeout: Duration) -> Option<u32> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(pid) = startup_ready_pid(port) {
            return Some(pid);
        }
        std::thread::sleep(STARTUP_PROBE_INTERVAL);
    }
    None
}

/// 建窗时首次服务探测的结论。TimedOut 与 NotReady 同样走启动页，分开只为
/// 让测试区分「服务确实不在」和「来不及确认」。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeOutcome {
    Ready,
    NotReady,
    TimedOut,
}

/// watcher 首次探测的发布口径：只有拿到 ready PID 才算确认就绪。
fn probe_outcome(existing_pid: Option<u32>) -> ProbeOutcome {
    if existing_pid.is_some() {
        ProbeOutcome::Ready
    } else {
        ProbeOutcome::NotReady
    }
}

/// 首屏选择：只有建窗时已确认存在就绪服务才直达工作台。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FirstScreen {
    Workbench,
    StartupPage,
}

impl FirstScreen {
    /// trace 只记枚举值，不记 URL。
    fn trace_value(self) -> &'static str {
        match self {
            FirstScreen::Workbench => "workbench",
            FirstScreen::StartupPage => "startup-page",
        }
    }
}

fn first_screen(outcome: ProbeOutcome) -> FirstScreen {
    match outcome {
        ProbeOutcome::Ready => FirstScreen::Workbench,
        ProbeOutcome::NotReady | ProbeOutcome::TimedOut => FirstScreen::StartupPage,
    }
}

/// 建窗线程等待 watcher 首次探测结果的上界。探测通常几毫秒返回；上界只
/// 防止探测卡住时拖长建窗——超时按未确认就绪处理（走启动页）。
const INITIAL_PROBE_WAIT: Duration = Duration::from_millis(150);

/// 在有界等待内取 watcher 首次探测结论；到点未发布或通道已断开都视为
/// 未确认就绪（回退启动页）。watcher 只发布一次，之后照旧进入周期探测，
/// 建窗侧回退与否都不影响它。
fn await_initial_probe(results: &mpsc::Receiver<ProbeOutcome>, timeout: Duration) -> ProbeOutcome {
    results.recv_timeout(timeout).unwrap_or(ProbeOutcome::TimedOut)
}

fn service_listener_is_open(port: u16) -> bool {
    let address = format!("127.0.0.1:{port}");
    TcpStream::connect_timeout(
        &address.parse().expect("loopback addr"),
        Duration::from_millis(250),
    )
    .is_ok()
}

struct DesktopService {
    supervisor: Option<Child>,
    supervisor_exited: bool,
    exiting: bool,
    attached_to_running_service: bool,
    service_ready_seen: bool,
    service_pid: Option<u32>,
    window_created: bool,
    unavailable_since: Option<Instant>,
}

fn wait_service_stopped(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !service_listener_is_open(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

/// 请求 server 自主有序关闭（SSE 通知、runtime 停机、端口释放在 server 侧完成）。
/// 仅在用户明确退出且已确认 Claw 服务就绪时调用；请求失败不阻塞。
fn request_server_shutdown(port: u16, expected_pid: u32) {
    if service_ready_pid(port, HEALTH_CONNECT_TIMEOUT) != Some(expected_pid) {
        eprintln!("[claw-desktop] Claw service identity changed; skipping shutdown request");
        return;
    }
    let Ok(mut stream) = TcpStream::connect(format!("127.0.0.1:{port}")) else {
        return;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!(
        "POST /protoclaw/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\n\
         Content-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_ok() {
        let mut sink = [0u8; 64];
        let _ = stream.read(&mut sink); // 收到响应首包即返回
    }
}

fn show_main_window(handle: &tauri::AppHandle) {
    if let Some(window) = handle.get_webview_window("main") {
        // Windows 前台锁定策略会拒绝后台进程的 set_focus（只闪任务栏图标），
        // 最小化窗口 show() 也不会还原。托盘隐藏 / 最小化 / 可见但失焦三种
        // 状态都要能带到前台：先 unminimize + show，再用置顶翻转
        // （topmost → focus → 取消 topmost）绕过前台锁定。
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
        let _ = window.set_always_on_top(false);
    }
}

/// 右键菜单唤起请求（installer-hooks.nsh 注册的注册表命令携带，%V 展开为
/// 右键时所在目录）。action 与前端 modules/desktop-open.js 的约定保持一致。
#[derive(Clone, Debug)]
struct OpenRequest {
    /// "open"（切工作空间并定位目录）| "new-chat"（切工作空间并新建对话）
    action: &'static str,
    dir: String,
}

impl OpenRequest {
    /// 冷启动传递路径的窗口 URL query 键。
    fn query_key(&self) -> &'static str {
        match self.action {
            "new-chat" => "claw-new-chat",
            _ => "claw-open",
        }
    }
}

/// 解析命令行参数中的右键唤起请求：--claw-open=<dir> / --claw-new-chat=<dir>。
/// 多次出现以最后一次为准；空目录值忽略（视为无请求）。
fn parse_open_request<I, S>(args: I) -> Option<OpenRequest>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut request = None;
    for arg in args {
        let arg = arg.as_ref();
        if let Some(dir) = arg.strip_prefix("--claw-new-chat=") {
            if !dir.is_empty() {
                request = Some(OpenRequest { action: "new-chat", dir: dir.to_string() });
            }
        } else if let Some(dir) = arg.strip_prefix("--claw-open=") {
            if !dir.is_empty() {
                request = Some(OpenRequest { action: "open", dir: dir.to_string() });
            }
        }
    }
    request
}

/// 最小 percent-encoding：非 unreserved（A-Za-z0-9-_.~）字节全部 %XX。
/// 仅用于把目录路径嵌入窗口 URL query，前端 URLSearchParams 自动解码。
fn percent_encode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    out
}

/// 转义为 JS 字符串字面量内容（不含外层引号），webview eval 传参用。
/// 覆盖 Windows 路径的 `\`、`"` 与控制字符，其余字符按原样（UTF-8）。
fn js_string_literal(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// 已运行实例收到第二实例的右键唤起参数：经 webview eval 交给前端
/// modules/desktop-open.js 的统一消费入口。窗口尚未创建、或主窗口仍在
/// 启动页 / 工作台页面尚未加载出该入口时忽略本次请求（eval 里的存在性
/// 判断兜底）——与既有激活语义一致；冷启动场景本就不依赖该转发
/// （参数由首实例自己的 argv 走窗口 URL query）。
fn deliver_open_request(handle: &tauri::AppHandle, request: &OpenRequest) {
    let Some(window) = handle.get_webview_window("main") else {
        return;
    };
    let script = format!(
        "window.__clawConsumeOpenRequest && window.__clawConsumeOpenRequest({{ action: '{}', cwd: \"{}\" }})",
        request.action,
        js_string_literal(&request.dir)
    );
    if let Err(err) = window.eval(&script) {
        eprintln!("[claw-desktop] failed to deliver open request: {err}");
    }
}

/// WebView 权限只对本壳托管的 Claw 服务源自动放行；窗口内一旦导航到
/// 外部站点，回落 WebView2 默认行为，不替外部源背书权限。
fn is_service_origin(url: &tauri::Url) -> bool {
    url.host_str() == Some("127.0.0.1") && url.port() == Some(service_port())
}

/// 壳内 toast 通知（Windows 原生）。persistent=true（默认）走
/// Scenario::Reminder：常驻屏幕直到用户处理——WebView2 的 Web
/// Notification 不兑现 requireInteraction（toast 默认 5 秒收进通知
/// 中心），持久类通知经此 command 转系统通知。persistent=false 为
/// 普通 toast：约 5 秒自动收进通知中心（前端按页面焦点判定——用户
/// 在前台看别的会话时只需轻提示），与 Web API 语义对齐。
/// AUMID 与通知插件一致（app identifier），toast 归属与点击激活指向
/// 本应用。
///
/// 点击行为（点本体 / 点「查看」按钮统一，两种模式一致）：拉窗口到
/// 前台 + 经 webview eval 把 nav_payload（前端组装的会话定位 JSON，
/// 壳不解释语义）交回前端导航入口（modules/desktop-notify.js 的
/// __clawConsumeNotificationActivation，与右键唤起
/// __clawConsumeOpenRequest 同模式）；点 X 关闭是纯 dismiss，
/// 不唤起不导航。nav_payload 为空时只拉前台不导航。
#[tauri::command]
fn persistent_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    persistent: Option<bool>,
    nav_payload: Option<String>,
) -> Result<(), String> {
    let persistent = persistent.unwrap_or(true);
    let handle = app.clone();
    let eval_payload = nav_payload.as_deref().map(js_string_literal).unwrap_or_default();
    // 按钮两种模式都保留：Windows 对 scenario=Reminder 的硬性要求是
    // toast 必须至少带一个按钮，否则系统静默降级为普通 toast（约 5 秒
    // 收进通知中心，show 仍返回 Ok）；普通 toast 带按钮无副作用，且点
    // 击语义统一（切回应用并定位会话，不是「知道了」）。
    let mut toast = tauri_winrt_notification::Toast::new(&app.config().identifier)
        .title(&title)
        .text2(&body)
        .add_button("查看", "view");
    if persistent {
        toast = toast.scenario(tauri_winrt_notification::Scenario::Reminder);
    }
    let result = toast
        .on_activated(move |action| {
            // COM 回调线程，AppHandle/WebviewWindow 跨线程可用
            println!("[claw-desktop] notification activated: {:?}", action);
            show_main_window(&handle);
            if !eval_payload.is_empty() {
                if let Some(window) = handle.get_webview_window("main") {
                    let script = format!(
                        "window.__clawConsumeNotificationActivation && \
                         window.__clawConsumeNotificationActivation(\"{}\")",
                        eval_payload
                    );
                    if let Err(err) = window.eval(&script) {
                        eprintln!("[claw-desktop] failed to deliver notification activation: {err}");
                    }
                }
            }
            Ok(())
        })
        .show();
    match &result {
        Ok(()) => println!("[claw-desktop] persistent notification shown"),
        Err(err) => eprintln!("[claw-desktop] persistent notification failed: {err}"),
    }
    result.map_err(|e| e.to_string())
}

/// 启动页：Claw 服务尚未就绪时主窗口的首屏。壳内嵌（startup custom
/// protocol），零外部依赖，页面加载完成即显示窗口——用户双击图标后立刻
/// 有界面，而不是等服务启动；服务 ready 后窗口导航到工作台。
///
/// 底色固定为暗色，与主窗口预填底色 MAIN_WINDOW_BG 相同：窗口显示、启动页
/// 加载、跳转工作台三步之间不出现色跳（主题偏好存于 WebView 的
/// localStorage，启动页读不到，只能对齐默认暗色）。
const STARTUP_HTML: &str = r##"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>AgentDevClaw</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    display: flex; align-items: center; justify-content: center;
    background: #050505; color: #e9e9ec;
    font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    user-select: none; cursor: default;
  }
  .splash { display: flex; flex-direction: column; align-items: center; gap: 18px; }
  .splash img { width: 80px; height: 80px; }
  .name { font-size: 22px; font-weight: 600; letter-spacing: .02em; }
  .status { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #a6a6ad; }
  .spinner {
    width: 16px; height: 16px; border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, .14); border-top-color: #6391ff;
    animation: spin .8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.4s; } }
</style>
</head>
<body>
<main class="splash">
  <img src="logo.png" alt="">
  <div class="name">AgentDevClaw</div>
  <div class="status"><span class="spinner" aria-hidden="true"></span><span>正在启动…</span></div>
</main>
</body>
</html>
"##;

/// 启动页 logo（与安装器界面 desktop-installer/ui/logo.png 同一图案）。
const STARTUP_LOGO: &[u8] = include_bytes!("../icons/logo.png");

/// 关窗确认弹窗页面（仿 QQ / Telegram / Discord 的关窗确认交互）。
/// 经 close-dialog custom protocol 由壳内嵌提供：零外部资源、不依赖 Claw
/// 服务就绪。选择经 invoke 上报 resolve_close_choice；Esc / Alt+F4（弹窗
/// 自身的 CloseRequested 不被拦截）等效取消。
const CLOSE_DIALOG_HTML: &str = r##"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>关闭 AgentDevClaw</title>
<style>
  :root { color-scheme: light dark; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { height: 100%; background: transparent; }
  body {
    display: flex; align-items: center; justify-content: center;
    font-family: "Segoe UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
    user-select: none; cursor: default;
  }
  .card {
    position: relative;
    width: 400px; padding: 24px 28px 20px; border-radius: 10px;
    background: #ffffff; color: #1f2329;
    box-shadow: 0 16px 48px rgba(0, 0, 0, .35), 0 0 0 1px rgba(0, 0, 0, .05);
  }
  .title { font-size: 16px; font-weight: 600; margin-bottom: 10px; padding-right: 24px; }
  .close-button {
    position: absolute; top: 12px; right: 12px;
    width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px;
    background: transparent; color: #6b7280; font-size: 20px; line-height: 1;
  }
  .close-button:hover { background: rgba(127, 127, 127, .12); color: inherit; }
  .desc { font-size: 13px; line-height: 1.7; color: #6b7280; margin-bottom: 24px; }
  .actions { display: flex; gap: 10px; justify-content: flex-end; }
  button {
    font: inherit; font-size: 13px; padding: 8px 18px; border-radius: 6px;
    cursor: pointer;
  }
  .quit {
    background: transparent; color: #e5484d;
    border: 1px solid rgba(229, 72, 77, .45);
  }
  .quit:hover { background: rgba(229, 72, 77, .08); }
  .minimize {
    background: #3372ea; color: #ffffff; border: none;
  }
  .minimize:hover { background: #2b62c8; }
  button:focus-visible { outline: 2px solid rgba(51, 114, 234, .55); outline-offset: 1px; }
  @media (prefers-color-scheme: dark) {
    .card {
      background: #26262a; color: #e9e9ec;
      box-shadow: 0 16px 48px rgba(0, 0, 0, .55), 0 0 0 1px rgba(255, 255, 255, .08);
    }
    .close-button { color: #a6a6ad; }
    .desc { color: #a6a6ad; }
    .minimize { background: #3b76e0; }
    .minimize:hover { background: #4c84e6; }
  }
</style>
</head>
<body>
<main class="card" role="dialog" aria-modal="true" aria-labelledby="close-confirm-title">
  <button class="close-button" type="button" aria-label="取消并关闭此对话框" title="取消">×</button>
  <h1 class="title" id="close-confirm-title">您要退出 AgentDevClaw 吗？</h1>
  <p class="desc">选择「最小化到系统托盘」，AgentDevClaw 将继续在后台运行，会话与任务不会中断。</p>
  <div class="actions">
    <button class="quit" data-choice="quit">退出程序</button>
    <button class="minimize" data-choice="minimize" autofocus>最小化到系统托盘</button>
  </div>
</main>
<script>
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const choose = (choice) => {
    invoke('resolve_close_choice', { choice }).catch((err) => {
      console.error('close dialog invoke failed:', err);
    });
  };
  for (const button of document.querySelectorAll('button[data-choice]')) {
    button.addEventListener('click', () => choose(button.dataset.choice));
  }
  document.querySelector('.close-button').addEventListener('click', () => choose('cancel'));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') choose('cancel');
  });
</script>
</body>
</html>
"##;

/// 壳内嵌页面的访问 URL（close-dialog / startup 两个 custom protocol）：
/// Windows/Android 平台是 http://<scheme>.localhost，其余平台是
/// <scheme>://localhost。桌面壳当前只发布 Windows，两形态都给出以防本地
/// 跨平台调试。
fn shell_page_url(scheme: &str, file: &str) -> tauri::Url {
    let url = if cfg!(windows) {
        format!("http://{scheme}.localhost/{file}")
    } else {
        format!("{scheme}://localhost/{file}")
    };
    url.parse().expect("valid shell page url")
}

fn close_dialog_url() -> tauri::Url {
    shell_page_url("close-dialog", "index.html")
}

fn startup_page_url() -> tauri::Url {
    shell_page_url("startup", "index.html")
}

/// 把 inner 尺寸的矩形居中到（origin, outer）外矩形内；外矩形放不下时
/// 贴 origin 左上角，不产生负坐标。
fn center_in_rect(origin: (i32, i32), outer: (i32, i32), inner: (i32, i32)) -> (i32, i32) {
    let x = origin.0 + ((outer.0 - inner.0) / 2).max(0);
    let y = origin.1 + ((outer.1 - inner.1) / 2).max(0);
    (x, y)
}

/// 把确认弹窗定位到主窗口中心（主窗此刻可见——用户刚点它的关闭按钮）。
/// 任一几何信息拿不到就不动（保持默认居中）。
fn position_over_main_window(handle: &tauri::AppHandle, dialog: &tauri::WebviewWindow) {
    let Some(main) = handle.get_webview_window("main") else { return };
    let (Ok(origin), Ok(size), Ok(dialog_size)) =
        (main.outer_position(), main.outer_size(), dialog.outer_size())
    else {
        return;
    };
    let (x, y) = center_in_rect(
        (origin.x, origin.y),
        (size.width as i32, size.height as i32),
        (dialog_size.width as i32, dialog_size.height as i32),
    );
    let _ = dialog.set_position(tauri::PhysicalPosition::new(x, y));
}

/// 主窗口关闭请求 → 确认弹窗。已存在时复用（重定位 + 置前），不叠窗；
/// 创建失败回退旧行为（直接隐藏主窗），不让用户被弹窗卡住。
fn ensure_close_confirm_window(handle: tauri::AppHandle) {
    if let Some(dialog) = handle.get_webview_window("close-confirm") {
        position_over_main_window(&handle, &dialog);
        let _ = dialog.show();
        let _ = dialog.set_focus();
        return;
    }
    // 与主窗口相同：窗口创建必须经事件循环（AppHandle 代理）投递。
    // visible(false) 先建、定好位再 show，避免闪现在默认位置。
    std::thread::spawn(move || {
        let result = WebviewWindowBuilder::new(
            &handle,
            "close-confirm",
            WebviewUrl::External(close_dialog_url()),
        )
        .title("关闭 AgentDevClaw")
        .inner_size(440.0, 240.0)
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .disable_drag_drop_handler()
        .build();
        match result {
            Ok(dialog) => {
                position_over_main_window(&handle, &dialog);
                let _ = dialog.show();
                let _ = dialog.set_focus();
            }
            Err(err) => {
                eprintln!("[claw-desktop] failed to create close-confirm dialog: {err}");
                if let Some(main) = handle.get_webview_window("main") {
                    let _ = main.hide();
                }
            }
        }
    });
}

/// 关窗确认弹窗的选择结果：
///   "minimize" → 隐藏主窗（托盘驻留，服务与会话继续运行）
///   "quit"     → 托盘「退出程序」同款路径：exit(0) 触发 RunEvent::Exit
///                的优雅关闭链路（请求 server 有序停机，超时才收子树）
///   "cancel"   → 仅关弹窗，主窗保持原状
#[tauri::command]
fn resolve_close_choice(app: tauri::AppHandle, window: tauri::WebviewWindow, choice: String) {
    let _ = window.close();
    match choice.as_str() {
        "minimize" => {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.hide();
            }
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

/// 主窗口最小内尺寸（逻辑像素）。builder 的 min_inner_size 与默认尺寸
/// 钳制共用同一常量，避免两处漂移。
const MAIN_MIN_INNER: (f64, f64) = (1100.0, 700.0);

/// 主窗口默认普通态尺寸上限（逻辑像素）。
const MAIN_DEFAULT_INNER: (f64, f64) = (1600.0, 1000.0);

/// 主窗口预填底色：前端默认暗色主题的页面基色（public/styles/base.css
/// 的 --bg-color: #050505）。页面 CSS 生效前 WebView2 以它作默认背景，
/// 消除「窗口已显示、内容未渲染」阶段的原生黑底。壳层无法预知用户的
/// 亮色偏好（主题存于 WebView 的 localStorage），只能对齐默认暗色；
/// 亮色用户会在加载瞬间看到一次暗→亮过渡，仍优于黑底。
const MAIN_WINDOW_BG: tauri::window::Color = tauri::window::Color(5, 5, 5, 255);

/// 页面加载完成显示的兜底超时：正常与导航失败（WebView2 的
/// NavigationCompleted 无论成败都会触发 on_page_load(Finished)）都由
/// 页面加载回调显示窗口；此兜底只覆盖「导航永不完成」的极端挂起
/// （如连接一直悬挂），超时强制显示，保证窗口不会永远不出现。
const MAIN_WINDOW_SHOW_FALLBACK: Duration = Duration::from_secs(10);

/// 主窗口默认普通态（即最大化后「向下还原」的目标）尺寸：取默认上限与
/// 主显示器逻辑工作区 70% 的较小值，且不低于最小内尺寸。
///
/// 为什么必须显著小于最大化状态：窗口以 maximized 创建时，Windows 把
/// 创建期尺寸记录为还原目标；若该尺寸达到整屏（历史缺陷：默认
/// 1600x1000 恰等于逻辑屏幕尺寸），首次点「向下还原」后窗口几何与最大
/// 化状态视觉无差，按钮看起来无效，直到用户手动缩放一次刷新还原目标。
/// 工作区不可知（拿不到显示器信息）时回退默认上限。
fn default_inner_size(work_logical: Option<(f64, f64)>) -> (f64, f64) {
    let (work_w, work_h) = work_logical.unwrap_or((f64::INFINITY, f64::INFINITY));
    (
        (work_w * 0.7)
            .min(MAIN_DEFAULT_INNER.0)
            .max(MAIN_MIN_INNER.0),
        (work_h * 0.7)
            .min(MAIN_DEFAULT_INNER.1)
            .max(MAIN_MIN_INNER.1),
    )
}

/// 把窗口左上角定位到工作区内居中（逻辑坐标）；放不下时贴工作区左上角，
/// 不产生负坐标。与 close 弹窗的 center_in_rect 同语义。
fn centered_position(
    origin_logical: (f64, f64),
    work_logical: (f64, f64),
    size: (f64, f64),
) -> (f64, f64) {
    let x = origin_logical.0 + ((work_logical.0 - size.0) / 2.0).max(0.0);
    let y = origin_logical.1 + ((work_logical.1 - size.1) / 2.0).max(0.0);
    (x, y)
}

fn main() {
    let startup_started = Instant::now();
    // .env 注入必须在任何 Tauri 初始化与线程创建之前完成：此刻进程仍是
    // 单线程，set_var 无并发风险；service_port() 的读取与 supervisor 子
    // 进程的环境继承都以注入后的状态为准。
    load_env_file();
    // 右键唤起参数（首实例冷启动路径）：随窗口 URL query 交给前端。
    let open_request = parse_open_request(std::env::args());
    let app = tauri::Builder::default()
        // 单实例：须最先注册。第二实例把激活转交给已运行实例后自行退出，
        // 不进入 setup（不重复探测服务 / spawn supervisor）。携带右键唤起
        // 参数时，激活同时把请求转发给已运行实例的 webview。
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(request) = parse_open_request(argv) {
                deliver_open_request(app, &request);
            }
            show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        // 原生文件对话框（页面选择本地文件时由壳进程弹，见 local_file_picker）：
        // 不向页面开放 dialog 插件自己的命令，只由本壳的 pick_local_file 内部调用。
        .plugin(tauri_plugin_dialog::init())
        .manage(local_file_picker::PickedFiles::default())
        // 关窗确认弹窗页面：壳内嵌 HTML（零外部资源，不依赖 Claw 服务）。
        // custom protocol 的访问形态平台不同，见 close_dialog_url。
        .register_uri_scheme_protocol("close-dialog", |_ctx, _request| {
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .body(CLOSE_DIALOG_HTML.as_bytes().to_vec())
                .expect("static close-dialog page")
        })
        // 启动页：同为壳内嵌页面，服务未就绪时作主窗口首屏。
        .register_uri_scheme_protocol("startup", |_ctx, request| {
            let (content_type, body): (&str, &[u8]) = if request.uri().path() == "/logo.png" {
                ("image/png", STARTUP_LOGO)
            } else {
                ("text/html; charset=utf-8", STARTUP_HTML.as_bytes())
            };
            tauri::http::Response::builder()
                .header("Content-Type", content_type)
                .body(body.to_vec())
                .expect("static startup page")
        })
        .invoke_handler(tauri::generate_handler![
            persistent_notification,
            resolve_close_choice,
            local_file_picker::pick_local_file,
            local_file_picker::read_local_file
        ])
        // 服务源内的全部 WebView 权限（通知 / 麦克风 / 剪贴板等）自动授予，
        // 不向用户弹询问；前端 Notification.requestPermission 因此直接得 granted。
        .on_permission_request(|webview, _kind| {
            let on_service_origin = webview
                .url()
                .map(|url| is_service_origin(&url))
                .unwrap_or(false);
            if on_service_origin {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Default
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    ensure_close_confirm_window(window.app_handle().clone());
                }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let open = MenuItem::with_id(app, "open", "打开工作台", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let icon = app.default_window_icon().expect("desktop icon").clone();
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("Agent 工作台")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|handle, event| match event.id().as_ref() {
                    "open" => show_main_window(handle),
                    "quit" => handle.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            let port = service_port();
            let trace = StartupTrace::new(claw_data_root().as_deref(), startup_started);
            trace.number("desktop-setup", "port", port);
            trace.number("desktop-version", "version", app.package_info().version.to_string());
            app.manage(Mutex::new(DesktopService {
                supervisor_exited: false,
                exiting: false,
                attached_to_running_service: false,
                service_ready_seen: false,
                service_pid: None,
                supervisor: None,
                window_created: false,
                unavailable_since: None,
            }));
            // 首次服务探测结论交给建窗线程：重开时据此直接加载工作台。
            let (probe_tx, probe_rx) = mpsc::channel::<ProbeOutcome>();
            let watcher = app.handle().clone();
            let watcher_trace = trace.clone();
            std::thread::spawn(move || {
                // 服务探测和子进程创建不占用 Tauri 事件循环，也不阻塞建窗。
                let existing_pid = service_ready_pid(port, HEALTH_CONNECT_TIMEOUT);
                if let Some(pid) = existing_pid {
                    watcher_trace.health_ready(pid);
                }
                // 结论先于 supervisor 创建发布：建窗线程的等待上界只花在探测上。
                let _ = probe_tx.send(probe_outcome(existing_pid));
                {
                    let state = watcher.state::<Mutex<DesktopService>>();
                    let mut guard = state.lock().unwrap();
                    // 与 Exit 共享这把锁，免得退出期间再创建一个无人管理的服务。
                    if guard.exiting {
                        return;
                    }
                    if let Some(pid) = existing_pid {
                        eprintln!("[claw-desktop] attaching to ready service on port {port}");
                        guard.attached_to_running_service = true;
                        guard.service_ready_seen = true;
                        guard.service_pid = Some(pid);
                    } else {
                        watcher_trace.mark("supervisor-spawn-started");
                        match spawn_supervisor(&watcher_trace) {
                            Ok(child) => guard.supervisor = Some(child),
                            Err(err) => {
                                watcher_trace.mark("supervisor-spawn-failed");
                                eprintln!("[claw-desktop] spawn supervisor failed: {err}");
                            }
                        }
                    }
                    guard.supervisor_exited = guard.supervisor.is_none();
                }
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let ready_pid = service_ready_pid(port, HEALTH_CONNECT_TIMEOUT);
                    if let Some(pid) = ready_pid {
                        watcher_trace.health_ready(pid);
                    }
                    let ready = ready_pid.is_some();
                    let listener_open = service_listener_is_open(port);
                    let state = watcher.state::<Mutex<DesktopService>>();
                    let should_exit = {
                        let mut guard = state.lock().unwrap();
                        if guard.exiting {
                            break;
                        }
                        if ready || listener_open {
                            guard.unavailable_since = None;
                        }
                        if ready {
                            guard.service_ready_seen = true;
                            if guard.service_pid.is_none() {
                                guard.service_pid = ready_pid;
                            }
                            if guard.supervisor_exited {
                                guard.attached_to_running_service = true;
                            }
                        }

                        let supervisor_finished = match guard.supervisor.as_mut() {
                            Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                            None => false,
                        };
                        if supervisor_finished {
                            guard.supervisor = None;
                            guard.supervisor_exited = true;
                            if ready {
                                guard.attached_to_running_service = true;
                            }
                        }

                        if !ready && supervisor_finished && guard.service_ready_seen {
                            true // 服务曾就绪后退出，桌面宿主跟随退出
                        } else if guard.attached_to_running_service
                            && guard.window_created
                            && !listener_open
                        {
                            let since = guard.unavailable_since.get_or_insert_with(Instant::now);
                            since.elapsed() >= Duration::from_secs(3)
                        } else {
                            false
                        }
                    };
                    if should_exit {
                        watcher.exit(0);
                        break;
                    }
                }
            });

            // 窗口创建必须经事件循环（AppHandle 代理）投递；在 run() 启动前的
            // 主线程上直接 build 会因 WebView2 初始化等不到循环分发而挂死（实测）。
            let open_request = open_request.clone();
            std::thread::spawn(move || {
                // 首屏选择：在有界等待内拿到 watcher 首次探测结论，确认已有就绪
                // 服务时直接以工作台建窗；超时 / 未就绪 / 探测失败都回退启动页，
                // 不改变冷启动行为。
                let probe = await_initial_probe(&probe_rx, INITIAL_PROBE_WAIT);
                let first = first_screen(probe);
                trace.number("first-screen-chosen", "screen", first.trace_value());
                let direct_workbench = first == FirstScreen::Workbench;
                // 工作台地址。冷启动右键唤起：参数拼进 URL query，前端 boot 序列消费。
                let mut url_string = format!("http://127.0.0.1:{port}/");
                if let Some(request) = &open_request {
                    url_string.push('?');
                    url_string.push_str(request.query_key());
                    url_string.push('=');
                    url_string.push_str(&percent_encode(&request.dir));
                }
                let service_url: tauri::Url = url_string.parse().expect("service url");
                // 首屏默认用本地资源；端口未响应也不耽误用户看到窗口。
                // 默认普通态尺寸按主显示器工作区钳制（见 default_inner_size），
                // 并直接定位在工作区居中——这个位置与尺寸就是「向下还原」的
                // 目标状态。位置用逻辑坐标传入（builder 语义），与 work_area
                // 的物理坐标按 primary scale_factor 换算，tao 创建期换算往返一致。
                let primary = handle.primary_monitor().ok().flatten();
                let work_logical = primary.as_ref().map(|monitor| {
                    let scale = monitor.scale_factor();
                    let area = monitor.work_area();
                    (
                        area.position.x as f64 / scale,
                        area.position.y as f64 / scale,
                        area.size.width as f64 / scale,
                        area.size.height as f64 / scale,
                    )
                });
                let (width, height) =
                    default_inner_size(work_logical.map(|(_, _, w, h)| (w, h)));
                // 首帧策略：visible(false) 创建 + 整页加载完成后才显示，
                // 消除「全黑窗口逐渐扩展」的中间过程。两个来源一并解决：
                //   黑屏：窗口原先 build 即可见，WebView2 尚未渲染时是原生
                //   黑底，现在以 MAIN_WINDOW_BG 预填且延后显示；
                //   扩展：tao 的最大化在 CreateWindowEx 之后才应用（tao
                //   window.rs "Need to set FULLSCREEN or MAXIMIZED after
                //   CreateWindowEx"），窗口先按 inner_size 出现再动画扩展
                //   到最大化；不可见期间完成这一步，show 时窗口已处于最
                //   大化状态（tao 对 MAXIMIZED 且不可见的组合有跳过
                //   ShowWindow 的防闪烁守卫，见 window_state.rs apply_diff）。
                let shown = Arc::new(AtomicBool::new(false));
                let shown_on_load = Arc::clone(&shown);
                let page_trace = trace.clone();
                let startup_url = startup_page_url();
                // 直达工作台时首屏 URL 就是服务地址（query 原样保留）；否则启动页。
                let initial_url =
                    if direct_workbench { service_url.clone() } else { startup_url.clone() };
                let workbench_started = AtomicBool::new(false);
                let workbench_finished = AtomicBool::new(false);
                let mut builder = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::External(initial_url))
                    .title("Agent 工作台")
                    .inner_size(width, height)
                    .min_inner_size(MAIN_MIN_INNER.0, MAIN_MIN_INNER.1)
                    .maximized(true)
                    .visible(false)
                    .background_color(MAIN_WINDOW_BG)
                    .disable_drag_drop_handler()
                    .on_page_load(move |window, payload| {
                        use tauri::webview::PageLoadEvent;
                        if payload.url() == &startup_url && matches!(payload.event(), PageLoadEvent::Finished) {
                            page_trace.mark("startup-page-loaded");
                        } else if is_service_origin(payload.url()) {
                            match payload.event() {
                                PageLoadEvent::Started if !workbench_started.swap(true, Ordering::Relaxed) => {
                                    page_trace.mark("workbench-load-started");
                                }
                                PageLoadEvent::Finished if !workbench_finished.swap(true, Ordering::Relaxed) => {
                                    page_trace.mark("workbench-load-finished");
                                }
                                _ => {}
                            }
                        }
                        // 只在首次整页加载完成时显示并聚焦；后续整页导航
                        // （如用户刷新）不再抢焦点。show 幂等，但 set_focus
                        // 会打断用户在其他窗口的输入，必须只做一次。
                        if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                            return;
                        }
                        if shown_on_load.swap(true, Ordering::SeqCst) {
                            return;
                        }
                        let _ = window.show();
                        let _ = window.set_focus();
                    });
                if let Some((origin_x, origin_y, work_w, work_h)) = work_logical {
                    let (x, y) = centered_position((origin_x, origin_y), (work_w, work_h), (width, height));
                    builder = builder.position(x, y);
                }
                trace.mark("webview-build-started");
                let result = builder.build();
                match result {
                    Ok(window) => {
                        #[cfg(windows)]
                        if let Err(err) = file_reference_drop::install(&window) {
                            eprintln!("[claw-desktop] could not access WebView2 for file references: {err}");
                        }
                        // 兜底显示：页面导航永不完成时（见
                        // MAIN_WINDOW_SHOW_FALLBACK 注释）超时强制显示，
                        // 不与页面加载回调抢——shown 已置位则说明首帧
                        // 已正常显示。
                        let fallback_shown = Arc::clone(&shown);
                        let fallback_handle = handle.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(MAIN_WINDOW_SHOW_FALLBACK);
                            if !fallback_shown.load(Ordering::SeqCst) {
                                if let Some(window) = fallback_handle.get_webview_window("main") {
                                    let _ = window.show();
                                }
                            }
                        });
                        let state = handle.state::<Mutex<DesktopService>>();
                        state.lock().unwrap().window_created = true;
                        // 直达工作台时首屏已在加载工作台：跳过健康等待与导航
                        // （health-ready 由 watcher 在发布探测结论前记录）。
                        if !direct_workbench {
                            // 此处已在建窗线程中，等待不会占用 Tauri 事件循环。
                            // 超时仍导航，让启动故障留在窗口里可见。
                            trace.mark("health-wait-started");
                            if let Some(pid) = wait_service_ready(port, Duration::from_secs(15)) {
                                trace.health_ready(pid);
                                trace.number("health-wait-succeeded", "servicePid", pid);
                            } else {
                                trace.mark("health-wait-timed-out");
                                eprintln!(
                                    "[claw-desktop] Claw service not ready on port {port} after 15s; opening the workbench so the startup problem remains visible"
                                );
                            }
                            if let Some(window) = handle.get_webview_window("main") {
                                trace.mark("workbench-navigation-requested");
                                match window.navigate(service_url) {
                                    Ok(()) => trace.mark("workbench-navigation-dispatched"),
                                    Err(err) => {
                                        trace.mark("workbench-navigation-failed");
                                        eprintln!("[claw-desktop] failed to open the workbench: {err}");
                                    }
                                }
                            }
                        }
                    }
                    Err(err) => {
                        trace.mark("webview-build-failed");
                        eprintln!("[claw-desktop] failed to create main window: {err}");
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    let port = service_port();
    app.run(move |app_handle, event| {
        if let RunEvent::Exit = event {
            let (supervisor, expected_pid) = {
                let state = app_handle.state::<Mutex<DesktopService>>();
                let mut guard = state.lock().unwrap();
                guard.exiting = true;
                (
                    guard.supervisor.take(),
                    guard.service_pid,
                )
            };

            let Some(mut child) = supervisor else {
                if let Some(expected_pid) = expected_pid {
                    request_server_shutdown(port, expected_pid);
                    if !wait_service_stopped(port, supervisor_grace()) {
                        eprintln!("[claw-desktop] attached Claw service is still listening after the shutdown grace; leaving it untouched");
                    }
                }
                return;
            };

            if matches!(child.try_wait(), Ok(Some(_))) {
                if let Some(expected_pid) = expected_pid {
                    request_server_shutdown(port, expected_pid);
                    if !wait_service_stopped(port, supervisor_grace()) {
                        eprintln!("[claw-desktop] Claw service is still listening after the shutdown grace; leaving it untouched");
                    }
                }
                return;
            }

            if let Some(expected_pid) = expected_pid {
                request_server_shutdown(port, expected_pid);
            }
            let deadline = Instant::now() + supervisor_grace();
            if expected_pid.is_some() {
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = child.try_wait() {
                        return; // supervisor 已善后退出
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
            }
            eprintln!("[claw-desktop] supervisor still alive after grace, killing process tree");
            #[cfg(windows)]
            let _ = Command::new("taskkill")
                .args(["/PID", &child.id().to_string(), "/T", "/F"])
                .status();
            #[cfg(not(windows))]
            let _ = child.kill();
            let _ = child.wait();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_window_bg_matches_frontend_default_theme() {
        // 锁定壳层预填底色与前端默认暗色主题基色的对应关系：后者在
        // public/styles/base.css 的 --bg-color: #050505。壳层取不到用户
        // 主题偏好（存于 WebView localStorage），只能对齐默认值；若前端
        // 改了默认基色而此处未同步，加载首帧会多一次色跳，测试在此拦截。
        assert_eq!(MAIN_WINDOW_BG, tauri::window::Color(5, 5, 5, 255));
    }

    #[test]
    fn parses_open_and_new_chat_requests() {
        let request = parse_open_request([
            "C:\\Apps\\AgentDevClaw.exe",
            "--claw-open=D:\\code\\my project",
        ]);
        assert_eq!(request.as_ref().map(|r| r.action), Some("open"));
        assert_eq!(request.map(|r| r.dir), Some("D:\\code\\my project".to_string()));

        let request = parse_open_request(["--claw-new-chat=D:\\dev"]);
        assert_eq!(request.as_ref().map(|r| r.action), Some("new-chat"));
        assert_eq!(request.map(|r| r.dir), Some("D:\\dev".to_string()));
    }

    #[test]
    fn last_occurrence_wins_and_empty_values_ignored() {
        let none = parse_open_request(["AgentDevClaw.exe", "--claw-open="]);
        assert!(none.is_none());
        let request = parse_open_request(["--claw-open=D:\\a", "--claw-new-chat=D:\\b"]);
        assert_eq!(request.as_ref().map(|r| (r.action, r.dir.as_str())), Some(("new-chat", "D:\\b")));
    }

    #[test]
    fn query_key_matches_frontend_contract() {
        let open = OpenRequest { action: "open", dir: String::new() };
        let new_chat = OpenRequest { action: "new-chat", dir: String::new() };
        assert_eq!(open.query_key(), "claw-open");
        assert_eq!(new_chat.query_key(), "claw-new-chat");
    }

    #[test]
    fn percent_encode_keeps_unreserved_and_encodes_path_bytes() {
        assert_eq!(percent_encode("D:\\code my-project_1.~z"), "D%3A%5Ccode%20my-project_1.~z");
        assert_eq!(percent_encode("中文"), "%E4%B8%AD%E6%96%87");
    }

    #[test]
    fn js_literal_escapes_backslash_quote_and_controls() {
        assert_eq!(js_string_literal("D:\\a\"b"), "D:\\\\a\\\"b");
        assert_eq!(js_string_literal("a\nb\u{1}"), "a\\nb\\u0001");
    }

    #[test]
    fn center_in_rect_places_inner_inside_outer() {
        assert_eq!(center_in_rect((100, 200), (800, 600), (400, 200)), (300, 400));
        // 外矩形放不下时贴左上角，不产生负坐标
        assert_eq!(center_in_rect((10, 20), (300, 100), (400, 200)), (10, 20));
        // 奇数差整数除法向下取整
        assert_eq!(center_in_rect((0, 0), (401, 203), (400, 200)), (0, 1));
    }

    #[test]
    fn parse_env_file_reads_key_value_pairs() {
        let text = "\
# 端口配置
PORT=1520
AGENTDEV_VIEWER_PORT=2526
";
        assert_eq!(
            parse_env_file(text),
            vec![
                ("PORT".to_string(), "1520".to_string()),
                ("AGENTDEV_VIEWER_PORT".to_string(), "2526".to_string()),
            ]
        );
    }

    #[test]
    fn parse_env_file_skips_blank_and_invalid_lines() {
        // key 校验是字符集语义（[A-Za-z0-9_]），数字开头不额外排除
        let text = "\n\n#comment\nno-equals-sign\n=missing-key\nBAD-KEY=1\nBAD KEY=2\n";
        assert!(parse_env_file(text).is_empty());
    }

    #[test]
    fn parse_env_file_strips_export_prefix_and_quotes() {
        let text = "\
export PORT=1520
QUOTED=\"1520 \"
SINGLE='keep  spaces'
";
        assert_eq!(
            parse_env_file(text),
            vec![
                ("PORT".to_string(), "1520".to_string()),
                ("QUOTED".to_string(), "1520 ".to_string()),
                ("SINGLE".to_string(), "keep  spaces".to_string()),
            ]
        );
    }

    #[test]
    fn parse_env_file_keeps_value_intact() {
        // split_once 只切第一个 =；# 属于值，不做行内注释
        assert_eq!(
            parse_env_file("TOKEN=a=b=c#not-a-comment"),
            vec![("TOKEN".to_string(), "a=b=c#not-a-comment".to_string())]
        );
        // 不成对包裹的引号原样保留
        assert_eq!(
            parse_env_file("EDGE=\"unbalanced"),
            vec![("EDGE".to_string(), "\"unbalanced".to_string())]
        );
    }

    #[test]
    fn shell_page_urls_match_platform_scheme_form() {
        for (url, scheme) in [(close_dialog_url(), "close-dialog"), (startup_page_url(), "startup")] {
            if cfg!(windows) {
                let expected_host = format!("{scheme}.localhost");
                assert_eq!(url.scheme(), "http");
                assert_eq!(url.host_str(), Some(expected_host.as_str()));
            } else {
                assert_eq!(url.scheme(), scheme);
            }
            assert_eq!(url.path(), "/index.html");
        }
    }

    #[test]
    fn desktop_health_request_is_credential_free() {
        let request = health_request(24200);
        assert!(request.starts_with("GET /protoclaw/health HTTP/1.1\r\n"));
        assert!(request.contains("Host: 127.0.0.1:24200\r\n"));
        assert!(request.contains("X-Claw-Desktop-Probe: 1\r\n"));
        let lower = request.to_ascii_lowercase();
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("cookie:"));
        assert!(request.ends_with("\r\n\r\n"));
    }

    #[test]
    fn http_status_parses_status_line() {
        assert_eq!(http_status("HTTP/1.1 200 OK"), Some(200));
        assert_eq!(http_status("HTTP/1.0 401 Unauthorized"), Some(401));
        assert_eq!(http_status("garbage"), None);
    }

    #[test]
    fn ready_pid_requires_ready_response_on_probed_port() {
        let ready = r#"{"ok":true,"state":"ready","pid":1234,"appPort":24200,"viewerPort":25260}"#;
        assert_eq!(ready_pid(24200, 200, ready), Some(1234));
        // 访问保护开启时的无凭证应答（401）不算就绪
        assert_eq!(ready_pid(24200, 401, r#"{"ok":false,"error":"Authentication required"}"#), None);
        // 状态非 ready / 自报端口不符 / 缺 pid 都不算就绪
        assert_eq!(ready_pid(24200, 503, r#"{"ok":false,"state":"starting","pid":1234,"appPort":24200}"#), None);
        assert_eq!(ready_pid(24200, 200, r#"{"ok":true,"state":"ready","pid":1234,"appPort":14200}"#), None);
        assert_eq!(ready_pid(24200, 200, r#"{"ok":true,"state":"ready","appPort":24200}"#), None);
    }

    #[test]
    fn first_screen_only_reaches_workbench_on_confirmed_ready_service() {
        assert_eq!(first_screen(ProbeOutcome::Ready), FirstScreen::Workbench);
        // 未就绪与「来不及确认」同样走启动页，冷启动行为不变
        assert_eq!(first_screen(ProbeOutcome::NotReady), FirstScreen::StartupPage);
        assert_eq!(first_screen(ProbeOutcome::TimedOut), FirstScreen::StartupPage);
        // trace 只落枚举值，不落 URL
        assert_eq!(FirstScreen::Workbench.trace_value(), "workbench");
        assert_eq!(FirstScreen::StartupPage.trace_value(), "startup-page");
    }

    #[test]
    fn probe_outcome_only_treats_a_ready_pid_as_confirmed() {
        assert_eq!(probe_outcome(Some(1234)), ProbeOutcome::Ready);
        assert_eq!(probe_outcome(None), ProbeOutcome::NotReady);
    }

    #[test]
    fn await_initial_probe_takes_the_published_outcome() {
        // 已发布（先于建窗线程发布）：立即取到结论
        let (tx, rx) = mpsc::channel();
        tx.send(ProbeOutcome::Ready).unwrap();
        assert_eq!(await_initial_probe(&rx, Duration::from_millis(50)), ProbeOutcome::Ready);
        // 等待期间发布：不等满上界就返回
        let (tx, rx) = mpsc::channel();
        let started = Instant::now();
        let publisher = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            let _ = tx.send(ProbeOutcome::NotReady);
        });
        assert_eq!(await_initial_probe(&rx, Duration::from_secs(5)), ProbeOutcome::NotReady);
        assert!(started.elapsed() < Duration::from_secs(1));
        publisher.join().unwrap();
    }

    #[test]
    fn await_initial_probe_is_bounded_when_nothing_is_published() {
        // 探测卡住 / 通道提前断开：建窗线程最多等满上界，然后按未确认就绪
        // 回退启动页——建窗不会被无限期推迟。
        let (tx, rx) = mpsc::channel();
        let started = Instant::now();
        assert_eq!(await_initial_probe(&rx, Duration::from_millis(30)), ProbeOutcome::TimedOut);
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(30), "elapsed = {elapsed:?}");
        assert!(elapsed < Duration::from_millis(500), "elapsed = {elapsed:?}");
        drop(tx);
        assert_eq!(await_initial_probe(&rx, Duration::from_millis(30)), ProbeOutcome::TimedOut);
    }

    /// 取一个当前无人监听的回环端口：绑定后立刻释放。
    fn unused_loopback_port() -> u16 {
        let listener =
            std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        listener.local_addr().expect("local addr").port()
    }

    #[test]
    fn startup_probe_returns_within_short_timeout_when_port_is_closed() {
        // 启动等待期间的探测用短连接超时：端口未监听时单轮探测必须在
        // 「短超时 + 少量调度余量」内返回，而不是耗到常规 500ms 连接超时。
        let port = unused_loopback_port();
        let started = Instant::now();
        assert_eq!(startup_ready_pid(port), None);
        let elapsed = started.elapsed();
        assert!(
            elapsed < STARTUP_PROBE_CONNECT_TIMEOUT + Duration::from_millis(200),
            "未监听端口的单轮启动探测应在新超时内返回，实际 {elapsed:?}"
        );
    }

    #[test]
    fn startup_wait_respects_deadline_without_ready_service() {
        // 短间隔轮询不改变总预算：无就绪服务时按给定超时返回 None。
        let port = unused_loopback_port();
        let started = Instant::now();
        assert_eq!(wait_service_ready(port, Duration::from_millis(250)), None);
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(250), "elapsed = {elapsed:?}");
        assert!(elapsed < Duration::from_secs(1), "elapsed = {elapsed:?}");
    }

    #[test]
    fn startup_page_shares_window_prefill_color() {
        // 启动页底色与主窗口预填底色（MAIN_WINDOW_BG → #050505）一致：
        // 窗口显示、启动页加载、跳转工作台之间不出现色跳。
        assert!(STARTUP_HTML.contains("background: #050505;"));
    }

    #[test]
    fn default_inner_size_clamps_to_work_area_fraction() {
        // 历史缺陷场景：逻辑工作区与默认上限同尺寸（1600x1000 整屏），
        // 还原目标必须被钳到 70%，显著小于最大化状态；高度 70%（666.4）
        // 低于最小内尺寸，被钳到 MAIN_MIN_INNER.1
        let (w, h) = default_inner_size(Some((1600.0, 952.0)));
        assert!((w - 1120.0).abs() < 1e-9, "w = {w}");
        assert_eq!(h, MAIN_MIN_INNER.1, "h = {h}");
        // 常见 1080p 工作区：宽高 70% 均落在 [min, default] 区间，比例直接生效
        let (w, h) = default_inner_size(Some((1920.0, 1040.0)));
        assert!((w - 1344.0).abs() < 1e-9, "w = {w}");
        assert!((h - 728.0).abs() < 1e-9, "h = {h}");
    }

    #[test]
    fn default_inner_size_keeps_default_and_min_bounds() {
        // 大屏：保持既有默认 1600x1000 不放大
        assert_eq!(default_inner_size(Some((2560.0, 1440.0))), (1600.0, 1000.0));
        // 超小屏：不低于最小内尺寸
        assert_eq!(default_inner_size(Some((1024.0, 600.0))), MAIN_MIN_INNER);
        // 显示器信息不可知：回退默认上限
        assert_eq!(default_inner_size(None), (1600.0, 1000.0));
    }

    #[test]
    fn centered_position_centers_or_clamps_to_work_area() {
        // 常规：工作区内居中（浮点容差比较）
        let (x, y) = centered_position((0.0, 0.0), (1600.0, 952.0), (1440.0, 856.8));
        assert!((x - 80.0).abs() < 1e-9, "x = {x}");
        assert!((y - 47.6).abs() < 1e-9, "y = {y}");
        // 非零原点（副屏 / 任务栏在上方）：相对工作区原点居中
        assert_eq!(
            centered_position((-1920.0, 40.0), (1920.0, 1040.0), (1600.0, 1000.0)),
            (-1920.0 + 160.0, 40.0 + 20.0)
        );
        // 窗口大于工作区：贴左上角，不产生负偏移
        assert_eq!(
            centered_position((0.0, 0.0), (1024.0, 600.0), (1100.0, 700.0)),
            (0.0, 0.0)
        );
    }
}
