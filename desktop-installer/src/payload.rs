//! SFX 安装数据：定位安装器内的 Zstandard 帧，流式读取其中的 PAX tar。
//!
//! ```text
//! [安装器 exe] [payload.tar.zst] [u64 LE: 压缩长度] [8B 魔数 ACLAWZST]
//! ```
//! 旧 ZIP 安装器自带旧解码器，无需在新安装器里保留 ZIP 读取路径。

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

pub const MAGIC: &[u8; 8] = b"ACLAWZST";
/// 尾部元数据长度：u64 长度 + 魔数。
const TAIL_LEN: u64 = 16;

#[derive(Debug)]
pub enum PayloadError {
    Io(std::io::Error),
    /// 文件尾部没有 SFX 魔数（裸 exe 或损坏）。
    NoPayload,
    /// 魔数存在但声明的长度越界（截断或拼接错误）。
    Corrupt,
}

impl std::fmt::Display for PayloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PayloadError::Io(e) => write!(f, "读取安装器自身失败：{e}"),
            PayloadError::NoPayload => write!(f, "安装器缺少 payload（开发版 exe 或文件损坏）"),
            PayloadError::Corrupt => write!(f, "安装器 payload 元数据损坏（长度越界）"),
        }
    }
}

/// 定位到的 payload 元数据。
struct SelfPayload {
    offset: u64,
    len: u64,
}

/// 当前 exe 的路径。测试可经 `CLAW_SETUP_SELF_EXE` 指向拼接产物。
pub fn self_exe_path() -> Result<PathBuf, std::io::Error> {
    if let Ok(path) = std::env::var("CLAW_SETUP_SELF_EXE") {
        return Ok(PathBuf::from(path));
    }
    std::env::current_exe()
}

/// 从已打开的文件定位 payload，避免定位与解码之间重新打开文件。
fn locate(file: &mut File) -> Result<Option<SelfPayload>, PayloadError> {
    let file_len = file.metadata().map_err(PayloadError::Io)?.len();
    if file_len < TAIL_LEN {
        return Ok(None);
    }
    let mut tail = [0; TAIL_LEN as usize];
    file.seek(SeekFrom::Start(file_len - TAIL_LEN)).map_err(PayloadError::Io)?;
    file.read_exact(&mut tail).map_err(PayloadError::Io)?;
    let (len_bytes, magic) = tail.split_at(8);
    if magic != MAGIC {
        return Ok(None);
    }
    let len = u64::from_le_bytes(len_bytes.try_into().unwrap());
    if len == 0 || len >= file_len - TAIL_LEN {
        return Err(PayloadError::Corrupt);
    }
    let offset = file_len - TAIL_LEN - len;
    Ok(Some(SelfPayload { offset, len }))
}

pub struct Payload {
    file: File,
    meta: SelfPayload,
}

pub struct Content {
    pub entries: u64,
    pub bytes: u64,
    /// payload 在 `app/prebuilt-agents/official/` 下携带的顶层条目名。
    /// 安装器据此清理旧版残留的工作空间目录（覆盖解压不会移除缺席文件）。
    pub official_workspace_entries: HashSet<String>,
}

impl Payload {
    pub fn open_self() -> Result<Self, PayloadError> {
        Self::open(&self_exe_path().map_err(PayloadError::Io)?)
    }

    fn open(path: &Path) -> Result<Self, PayloadError> {
        let mut file = File::open(path).map_err(PayloadError::Io)?;
        let meta = locate(&mut file)?.ok_or(PayloadError::NoPayload)?;
        Ok(Self { file, meta })
    }

    pub fn compressed_len(&self) -> u64 {
        self.meta.len
    }

    // 在清理旧安装前读完整包，验证条目和帧尾，并取得进度分母。
    pub fn inspect(&mut self) -> io::Result<Content> {
        self.visit(None, |_, _| {})
    }

    pub fn extract(
        &mut self,
        destination: &Path,
        progress: impl FnMut(&Path, u64),
    ) -> io::Result<()> {
        self.visit(Some(destination), progress).map(|_| ())
    }

    fn visit(
        &mut self,
        destination: Option<&Path>,
        mut progress: impl FnMut(&Path, u64),
    ) -> io::Result<Content> {
        self.file.seek(SeekFrom::Start(self.meta.offset))?;
        let mut decoder = zstd::stream::read::Decoder::new((&mut self.file).take(self.meta.len))?;
        // 与打包端的窗口上限匹配，避免安装器为异常帧分配过大的内存。
        decoder.window_log_max(23)?;
        let mut archive = tar::Archive::new(decoder);
        archive.set_preserve_mtime(false);
        let mut content = Content { entries: 0, bytes: 0, official_workspace_entries: HashSet::new() };
        let mut desktop = false;
        let mut server = false;
        for entry in archive.entries()? {
            let mut entry = entry?;
            let kind = entry.header().entry_type();
            if !kind.is_file() && !kind.is_dir() {
                return Err(invalid("安装数据只支持普通文件和目录"));
            }
            let path = entry.path()?.into_owned();
            let relative = validate_path(&path)?;
            if relative.as_os_str().is_empty() && kind.is_dir() {
                continue;
            }
            let is_desktop = relative == Path::new("agentdev-claw-desktop.exe") && kind.is_file();
            if !is_desktop && !relative.starts_with("app") {
                return Err(invalid("安装数据条目不在 app/ 或桌面主程序路径内"));
            }
            if let Some(name) = official_workspace_entry(&relative) {
                content.official_workspace_entries.insert(name.to_owned());
            }
            desktop |= is_desktop;
            server |= relative == Path::new("app/server.js") && kind.is_file();
            if let Some(destination) = destination {
                if !entry.unpack_in(destination)? {
                    return Err(invalid("安装数据包含无效目标路径"));
                }
            } else if io::copy(&mut entry, &mut io::sink())? != entry.size() {
                return Err(invalid("安装数据条目不完整"));
            }
            content.entries += 1;
            content.bytes = content.bytes.checked_add(entry.size())
                .ok_or_else(|| invalid("安装数据总长度超出范围"))?;
            if kind.is_file() {
                progress(&relative, content.bytes);
            }
        }
        // tar 到结束标记会停止，仍须继续消费 Zstandard 帧以验证校验和。
        io::copy(&mut archive.into_inner(), &mut io::sink())?;
        if !desktop || !server {
            return Err(invalid("安装数据缺少桌面主程序或服务入口"));
        }
        Ok(content)
    }
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// 从 `app/prebuilt-agents/official/<name>/...` 取出工作空间目录名。
fn official_workspace_entry(relative: &Path) -> Option<&str> {
    let rest = relative
        .strip_prefix("app/prebuilt-agents/official")
        .ok()?;
    match rest.components().next()? {
        Component::Normal(name) => name.to_str(),
        _ => None,
    }
}

fn validate_path(path: &Path) -> io::Result<PathBuf> {
    let mut relative = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => (),
            Component::Normal(name) => {
                let name_str = name.to_str().ok_or_else(|| invalid("安装数据路径不是 UTF-8"))?;
                if name_str.contains([':', '\\']) || name_str.ends_with(['.', ' ']) {
                    return Err(invalid("安装数据包含无效 Windows 路径"));
                }
                relative.push(name);
            }
            _ => return Err(invalid("安装数据路径超出安装目录")),
        }
    }
    Ok(relative)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试目录锚定 cargo target（而非 std::env::temp_dir）：开发环境
    /// 常在 Git bash 下跑 `cargo test`，其 `TEMP=/tmp` 会被 Windows 进程
    /// 解析到当前盘根（如 D:\tmp），可能因 ACL 拒绝写入导致测试误报。
    fn test_dir() -> std::path::PathBuf {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("test-tmp")
            .join("payload");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sfx(path: &Path, compressed: &[u8], len: u64) {
        let mut bytes = b"MZ-TEST-HEADER".to_vec();
        bytes.extend_from_slice(compressed);
        bytes.extend_from_slice(&len.to_le_bytes());
        bytes.extend_from_slice(b"ACLAWZST");
        std::fs::write(path, bytes).unwrap();
    }

    fn fixture(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        for &(name, content) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o644);
            header.set_size(content.len() as u64);
            header.set_cksum();
            tar.append_data(&mut header, name, content).unwrap();
        }
        let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3).unwrap();
        encoder.include_checksum(true).unwrap();
        io::copy(&mut tar.into_inner().unwrap().as_slice(), &mut encoder).unwrap();
        encoder.finish().unwrap()
    }

    const FILES: &[(&str, &[u8])] = &[
        ("agentdev-claw-desktop.exe", b"MZ-sample"),
        ("app/server.js", b"export {};"),
        ("app/guide/中文.txt", b"guide"),
    ];

    #[test]
    fn reads_and_overlays_payload_preserving_unrelated_files() {
        let root = test_dir().join("extract");
        let p = test_dir().join("sfx.exe");
        let compressed = fixture(FILES);
        sfx(&p, &compressed, compressed.len() as u64);
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/server.js"), b"old").unwrap();
        std::fs::write(root.join("kept.txt"), b"keep").unwrap();
        let mut payload = Payload::open(&p).unwrap();
        let content = payload.inspect().unwrap();
        assert_eq!(content.entries, 3);
        assert_eq!(content.bytes, 24);
        let mut progress = Vec::new();
        payload.extract(&root, |_, bytes| progress.push(bytes)).unwrap();
        for &(name, content) in FILES {
            assert_eq!(std::fs::read(root.join(name)).unwrap(), content);
        }
        assert_eq!(std::fs::read(root.join("kept.txt")).unwrap(), b"keep");
        assert_eq!(progress, [9, 19, 24]);
        drop(payload);
        std::fs::remove_file(p).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn collects_official_workspace_names_from_payload_paths() {
        let root = test_dir().join("official-entries");
        let p = test_dir().join("official-sfx.exe");
        let files = [
            ("agentdev-claw-desktop.exe", b"MZ-sample".as_slice()),
            ("app/server.js", b"export {};".as_slice()),
            ("app/prebuilt-agents/official/memo/metadata.json", b"{}".as_slice()),
            ("app/prebuilt-agents/official/programming-helper/metadata.json", b"{}".as_slice()),
            ("app/prebuilt-agents/other/ignored/metadata.json", b"{}".as_slice()),
            ("app/public/index.html", b"<html></html>".as_slice()),
        ];
        let compressed = fixture(&files);
        sfx(&p, &compressed, compressed.len() as u64);
        let mut payload = Payload::open(&p).unwrap();
        let content = payload.inspect().unwrap();
        let mut names: Vec<&str> = content
            .official_workspace_entries
            .iter()
            .map(String::as_str)
            .collect();
        names.sort();
        drop(payload);
        std::fs::remove_file(p).unwrap();
        let _ = std::fs::remove_dir_all(root);
        assert_eq!(names, ["memo", "programming-helper"]);
    }

    /// 本地大包验收：用实际安装器解包路径，不写注册表或快捷方式。
    /// CLAW_SETUP_TEST_EXE=... CLAW_SETUP_TEST_DEST=... cargo test actual_sfx -- --ignored --nocapture
    #[test]
    #[ignore = "需要真实 SFX 与独立的空解包目录"]
    fn actual_sfx() {
        let exe = std::env::var_os("CLAW_SETUP_TEST_EXE").expect("CLAW_SETUP_TEST_EXE");
        let dest = std::env::var_os("CLAW_SETUP_TEST_DEST").expect("CLAW_SETUP_TEST_DEST");
        let dest = PathBuf::from(dest);
        assert!(!dest.exists());
        let mut payload = Payload::open(Path::new(&exe)).unwrap();
        let start = std::time::Instant::now();
        let content = payload.inspect().unwrap();
        eprintln!("{} entries, {} bytes; scan {:?}", content.entries, content.bytes, start.elapsed());
        std::fs::create_dir_all(&dest).unwrap();
        let start = std::time::Instant::now();
        let mut written = 0;
        payload.extract(&dest, |_, bytes| written = bytes).unwrap();
        assert_eq!(written, content.bytes);
        eprintln!("extract {:?}", start.elapsed());
    }

    #[test]
    fn rejects_bare_exe_and_invalid_footer() {
        let p = test_dir().join("invalid.exe");
        std::fs::write(&p, b"MZ...short").unwrap();
        assert!(matches!(Payload::open(&p), Err(PayloadError::NoPayload)));
        for len in [0, 9999] {
            sfx(&p, b"content", len);
            assert!(matches!(Payload::open(&p), Err(PayloadError::Corrupt)));
        }
        std::fs::remove_file(p).unwrap();
    }

    #[test]
    fn rejects_damaged_frame_or_missing_required_file_before_extraction() {
        let p = test_dir().join("broken.exe");
        let mut compressed = fixture(FILES);
        *compressed.last_mut().unwrap() ^= 1;
        sfx(&p, &compressed, compressed.len() as u64);
        assert!(Payload::open(&p).unwrap().inspect().is_err());
        let complete = fixture(FILES);
        let truncated = &complete[..complete.len() - 1];
        sfx(&p, truncated, truncated.len() as u64);
        assert!(Payload::open(&p).unwrap().inspect().is_err());
        let compressed = fixture(&FILES[1..]);
        sfx(&p, &compressed, compressed.len() as u64);
        assert!(Payload::open(&p).unwrap().inspect().is_err());
        std::fs::remove_file(p).unwrap();
    }
}
