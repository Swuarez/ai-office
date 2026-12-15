use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, Runtime, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

struct SidecarState(Mutex<Option<(Child, u16, bool)>>);

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port()
}

fn health_active_tasks(port: u16) -> Option<i64> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_millis(800))).ok()?;
    stream
        .write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .ok()?;
    let mut buf = String::new();
    stream.read_to_string(&mut buf).ok()?;
    if !buf.contains("\"ok\":true") {
        return None;
    }
    let marker = "\"activeTasks\":";
    let start = buf.find(marker)? + marker.len();
    let digits: String = buf[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn find_dev_sidecar_app() -> Option<PathBuf> {
    // cargo/tauri dev: exe lives under src-tauri/target/<profile>/; walk up
    // ancestors looking for the workspace dist-sidecar/app tree.
    let exe = std::env::current_exe().ok()?;
    for anc in exe.ancestors() {
        let candidate = anc.join("dist-sidecar").join("app");
        if candidate.join("server.js").exists() {
            return Some(candidate);
        }
    }
    None
}

fn sidecar_path(app: &tauri::AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = find_dev_sidecar_app() {
            let p = dir.join("ai-office-server.exe");
            if p.exists() {
                let _ = app;
                return p;
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("ai-office-server.exe");
            if p.exists() {
                let _ = app;
                return p;
            }
        }
    }
    app.path()
        .resource_dir()
        .map(|d| d.join("ai-office-server.exe"))
        .unwrap_or_else(|_| PathBuf::from("ai-office-server.exe"))
}

fn resource_app_dir(app: &tauri::AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = find_dev_sidecar_app() {
            return dir;
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        let app_dir = res.join("app");
        if app_dir.exists() {
            return app_dir;
        }
        return res;
    }
    PathBuf::from("dist-sidecar").join("app")
}

fn node_dir(app: &tauri::AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = find_dev_sidecar_app() {
            // dist-sidecar/app -> dist-sidecar/resources/node
            let node = dir
                .parent()
                .map(|d| d.join("resources").join("node"))
                .unwrap_or_default();
            if node.exists() {
                return node;
            }
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        let node = res.join("node");
        if node.exists() {
            return node;
        }
    }
    PathBuf::from("dist-sidecar").join("resources").join("node")
}

fn sidecar_log_tail(app: &tauri::AppHandle) -> String {
    let Ok(data_dir) = app.path().app_data_dir() else {
        return String::new();
    };
    let path = data_dir.join("logs").join("sidecar.log");
    let Ok(content) = std::fs::read_to_string(&path) else {
        return String::new();
    };
    let tail_start = content.len().saturating_sub(900);
    let mut start = tail_start;
    while start < content.len() && !content.is_char_boundary(start) {
        start += 1;
    }
    format!("\n\n--- sidecar log (tail) ---\n{}", &content[start..])
}

fn spawn_sidecar(app: &tauri::AppHandle) -> Result<(Child, u16), String> {
    let port = free_port();
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;

    let node_path = node_dir(app);
    let old_path = std::env::var("PATH").unwrap_or_default();
    let path_env = format!("{};{}", node_path.display(), old_path);

    let log_dir = data_dir.join("logs");
    std::fs::create_dir_all(&log_dir).ok();
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("sidecar.log"))
        .ok();
    let mut cmd = Command::new(sidecar_path(app));
    cmd.current_dir(resource_app_dir(app))
        .env("PORT", port.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .env("AI_OFFICE_DATA_DIR", &data_dir)
        .env("AI_OFFICE_NODE_DIR", &node_path)
        .env("PATH", path_env);
    match log_file.as_ref().and_then(|f| f.try_clone().ok()) {
        Some(clone) => {
            cmd.stdout(Stdio::from(clone));
        }
        None => {
            cmd.stdout(Stdio::null());
        }
    }
    match log_file.as_ref().and_then(|f| f.try_clone().ok()) {
        Some(clone) => {
            cmd.stderr(Stdio::from(clone));
        }
        None => {
            cmd.stderr(Stdio::null());
        }
    }
    let child = cmd.spawn().map_err(|e| format!("spawn sidecar: {e}"))?;
    Ok((child, port))
}

fn kill_sidecar<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Some((mut child, _, _)) = state.0.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn check_for_updates_inner(app: &tauri::AppHandle) -> Result<String, String> {
    let update = tauri::async_runtime::block_on(async {
        app.updater()
            .map_err(|e| e.to_string())?
            .check()
            .await
            .map_err(|e| e.to_string())
    })?;
    let Some(update) = update else {
        return Ok("You're up to date.".to_string());
    };
    let version = update.version.clone();
    let confirmed = app
        .dialog()
        .message(format!("Version {version} is available. Install and restart now?"))
        .title("AI Office update")
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel)
        .blocking_show();
    if !confirmed {
        return Ok(format!(
            "Update {version} available — install it later from Customize → About."
        ));
    }
    // The running sidecar locks its exe in the install dir; stop it first
    // so the NSIS update can overwrite it cleanly.
    kill_sidecar(app);
    tauri::async_runtime::block_on(async {
        update.download_and_install(|_, _| {}, || {}).await
    })
    .map_err(|e| e.to_string())?;
    app.restart();
}

#[tauri::command]
async fn check_for_updates(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || check_for_updates_inner(&app))
        .await
        .map_err(|e| e.to_string())?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![check_for_updates])
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut last_error = String::new();
                let mut started = false;
                for _attempt in 0..3 {
                    let (mut child, port) = match spawn_sidecar(&handle) {
                        Ok(v) => v,
                        Err(e) => {
                            last_error = e;
                            continue;
                        }
                    };
                    let deadline = Instant::now() + Duration::from_secs(15);
                    let mut ok = false;
                    while Instant::now() < deadline {
                        match child.try_wait() {
                            Ok(Some(_status)) => {
                                last_error = "sidecar exited during startup".to_string();
                                break;
                            }
                            Ok(None) => {}
                            Err(e) => {
                                last_error = format!("wait sidecar: {e}");
                                break;
                            }
                        }
                        if health_active_tasks(port).is_some() {
                            ok = true;
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(300));
                    }
                    if ok {
                        if let Some(state) = handle.try_state::<SidecarState>() {
                            *state.0.lock().unwrap() = Some((child, port, true));
                        } else {
                            let _ = child.kill();
                        }
                        if let Some(window) = handle.get_webview_window("main") {
                            let url: tauri::Url =
                                format!("http://127.0.0.1:{port}/").parse().expect("url");
                            let _ = window.navigate(url);
                        }
                        let h2 = handle.clone();
                        std::thread::spawn(move || {
                            let _ = check_for_updates_inner(&h2);
                        });
                        started = true;
                        break;
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    if last_error.is_empty() {
                        last_error = "sidecar did not become healthy in time".to_string();
                    }
                }
                if !started {
                    let tail = sidecar_log_tail(&handle);
                    handle
                        .dialog()
                        .message(format!(
                            "Could not start the AI Office server.\n\n{last_error}{tail}"
                        ))
                        .title("AI Office")
                        .blocking_show();
                    std::process::exit(1);
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let (port_opt, started_ok) = app
                    .try_state::<SidecarState>()
                    .and_then(|s| {
                        let guard = s.0.lock().unwrap();
                        guard.as_ref().map(|(_, p, started)| (*p, *started))
                    })
                    .unwrap_or((0, false));
                let active = if port_opt == 0 {
                    0
                } else {
                    health_active_tasks(port_opt)
                        // Health unreachable after a successful start: warn anyway
                        // (the sidecar may be mid-crash; quitting is still safest prompted).
                        .unwrap_or(if started_ok { 1 } else { 0 })
                };
                if active > 0 {
                    let proceed = app
                        .dialog()
                        .message(format!(
                            "{active} task(s) are still running. Quit anyway? They will resume on next launch."
                        ))
                        .title("AI Office")
                        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancel)
                        .blocking_show();
                    if !proceed {
                        api.prevent_close();
                        return;
                    }
                }
                kill_sidecar(app);
            }
        })
        .build(tauri::generate_context!())
        .expect("build tauri app")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                kill_sidecar(app_handle);
            }
        });
}
