//! Keep WebView2's DOM drag/drop handler (including existing upload zones).
//! The composer sends the actual File objects; only WebView2 can resolve their native paths.
use std::path::{Component, Path, Prefix};

use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs,
    ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{take_pwstr, CoTaskMemPWSTR, WebMessageReceivedEventHandler};
use windows_core::{Interface, PWSTR};

const MESSAGE_KIND: &str = "claw:file-reference-drop";

pub fn install(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        // with_webview runs on the COM-owning GUI thread. The webview owns the listener.
        let result = unsafe {
            webview.controller().CoreWebView2().and_then(|core| {
                core.add_WebMessageReceived(
                    &WebMessageReceivedEventHandler::create(Box::new(|core, args| {
                        if let (Some(core), Some(args)) = (core, args) {
                            if let Err(err) = reply(&core, &args) {
                                eprintln!(
                                    "[claw-desktop] file reference drop bridge failed: {err}"
                                );
                            }
                        }
                        Ok(())
                    })),
                    &mut 0,
                )
            })
        };
        if let Err(err) = result {
            eprintln!("[claw-desktop] failed to install file reference drop bridge: {err}");
        }
    })
}

fn reply(
    core: &ICoreWebView2,
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows_core::Result<()> {
    // SAFETY: invoked by WebView2 on its GUI thread with live COM objects;
    // each returned string is CoTaskMem-owned and freed by take_pwstr.
    unsafe {
        let mut message = PWSTR::null();
        if args.TryGetWebMessageAsString(&mut message).is_err() {
            return Ok(());
        }
        let message = take_pwstr(message);
        // Wry also receives this JSON string and rejects it as a non-invoke message.
        // Do not forge a Tauri IPC envelope just to suppress that diagnostic.
        let Ok(message) = serde_json::from_str::<serde_json::Value>(&message) else {
            return Ok(());
        };
        if message["kind"].as_str() != Some(MESSAGE_KIND) {
            return Ok(());
        }
        let Some(id) = message["id"].as_str() else {
            return Ok(());
        };
        if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        {
            return Ok(());
        }
        let mut source = PWSTR::null();
        args.Source(&mut source)?;
        let source = take_pwstr(source);
        let Ok(url) = tauri::Url::parse(&source) else {
            return Ok(());
        };
        if url.scheme() != "http" || !super::is_service_origin(&url) {
            return Ok(());
        }

        let references = dropped_references(args).unwrap_or_default();
        let mut current = PWSTR::null();
        core.Source(&mut current)?;
        if take_pwstr(current) != source {
            return Ok(());
        }
        let json = serde_json::json!({ "kind": MESSAGE_KIND, "id": id, "references": references })
            .to_string();
        let json = CoTaskMemPWSTR::from(json.as_str());
        core.PostWebMessageAsJson(*json.as_ref().as_pcwstr())
    }
}

fn dropped_references(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows_core::Result<Vec<serde_json::Value>> {
    // SAFETY: same COM thread and ownership rules as reply(). No file bytes are read.
    unsafe {
        let objects = args
            .cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?
            .AdditionalObjects()?;
        let mut count = 0;
        objects.Count(&mut count)?;
        let mut paths = Vec::new();
        for index in 0..count {
            let Ok(file) = objects
                .GetValueAtIndex(index)
                .and_then(|object| object.cast::<ICoreWebView2File>())
            else {
                continue;
            };
            let mut path = PWSTR::null();
            if file.Path(&mut path).is_err() {
                continue;
            }
            let raw = take_pwstr(path);
            let path = Path::new(&raw);
            // Classify the dropped item itself, without enumerating a directory.
            if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
                || !path.is_absolute()
            {
                continue;
            }
            let Ok(info) = path.symlink_metadata() else {
                continue;
            };
            if info.is_dir() {
                paths.push(serde_json::json!({ "path": raw, "kind": "directory" }));
            } else if info.is_file() {
                paths.push(serde_json::json!({ "path": raw }));
            }
        }
        Ok(paths)
    }
}
