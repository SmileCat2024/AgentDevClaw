//! Best-effort desktop startup timing. Only named milestones and the service's
//! own timing record are persisted; never copy general child output or URLs.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Sender},
    Arc,
};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const SERVICE_PREFIXES: &[(&str, &str)] = &[
    ("[startup-entry] ", "service-entry"),
    ("[startup-phase] ", "service-phase"),
    ("[startup-timing] ", "service-phases"),
];
const MAX_LOG_BYTES: u64 = 1024 * 1024;

pub fn unix_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

#[derive(Clone)]
pub struct StartupTrace {
    since: Instant,
    sender: Sender<String>,
    health_seen: Arc<AtomicBool>,
}

impl StartupTrace {
    pub fn new(root: Option<&Path>, since: Instant) -> Self {
        let (sender, receiver) = mpsc::channel::<String>();
        if let Some(root) = root {
            let dir = root.join("logs");
            let _ = std::thread::Builder::new().name("startup-trace".into()).spawn(move || {
                let mut log = match open_log(&dir) {
                    Ok(log) => log,
                    Err(error) => {
                        eprintln!("[claw-desktop] startup trace unavailable: {error}");
                        return;
                    }
                };
                for line in receiver {
                    if let Err(error) = log.write_all(line.as_bytes()) {
                        eprintln!("[claw-desktop] startup trace write failed: {error}");
                        break;
                    }
                }
            });
        }
        Self { since, sender, health_seen: Arc::new(AtomicBool::new(false)) }
    }

    pub fn health_ready(&self, pid: u32) {
        if !self.health_seen.swap(true, Ordering::Relaxed) {
            self.number("health-ready", "servicePid", pid);
        }
    }

    pub fn mark(&self, event: &'static str) {
        self.record(event, "");
    }

    pub fn number(&self, event: &'static str, key: &'static str, value: impl std::fmt::Display) {
        self.record(event, &format!(" {key}={value}"));
    }

    pub fn service_line(&self, line: &str) {
        for &(prefix, event) in SERVICE_PREFIXES {
            if let Some(summary) = line.strip_prefix(prefix) {
                if summary.starts_with('{') && summary.ends_with('}') && summary.len() <= 4096 {
                    self.record(event, &format!(" {summary}"));
                }
                break;
            }
        }
    }

    fn record(&self, event: &'static str, details: &str) {
        let _ = self.sender.send(format!("{} desktopPid={} elapsedMs={} {event}{details}\n",
            unix_ms(), std::process::id(), self.since.elapsed().as_millis()));
    }
}

fn open_log(dir: &Path) -> io::Result<fs::File> {
    fs::create_dir_all(dir)?;
    let path = dir.join("desktop-startup.log");
    if fs::metadata(&path).is_ok_and(|meta| meta.len() >= MAX_LOG_BYTES) {
        let backup = dir.join("desktop-startup.log.1");
        match fs::remove_file(&backup) {
            Ok(()) => {},
            Err(error) if error.kind() == io::ErrorKind::NotFound => {},
            Err(error) => return Err(error),
        }
        fs::rename(&path, &backup)?;
    }
    OpenOptions::new().create(true).append(true).open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_startup_events_and_the_service_summary() {
        let (sender, receiver) = mpsc::channel();
        let trace = StartupTrace { sender, since: Instant::now(), health_seen: Arc::new(AtomicBool::new(false)) };
        trace.service_line("ordinary output with secrets");
        trace.service_line("[startup-timing] malformed");
        trace.service_line(&format!("[startup-timing] {{\"large\":\"{}\"}}", "x".repeat(4096)));
        trace.service_line("[startup-timing] {\"pid\":42,\"readyMs\":112}");
        trace.number("health-ready", "servicePid", 42);
        trace.mark("workbench-navigation-started");
        let lines: Vec<_> = receiver.try_iter().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].ends_with("service-phases {\"pid\":42,\"readyMs\":112}\n"));
        assert!(lines[1].ends_with("health-ready servicePid=42\n"));
        assert!(lines[2].ends_with("workbench-navigation-started\n"));
    }
}
