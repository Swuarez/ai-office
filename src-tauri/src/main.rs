use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, Runtime, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

struct SidecarState(Mutex<Option<(Child, u16)>>);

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

fn sidecar_path(app: &tauri::AppHandle) -> PathBuf {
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
    if let Ok(res) = app.path().resource_dir() {
        let node = res.join("node");
        if node.exists() {
            return node;
        }
    }
    PathBuf::from("dist-sidecar").join("resources").join("node")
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

    let child = Command::new(sidecar_path(app))
        .current_dir(resource_app_dir(app))
        .env("PORT", port.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .env("AI_OFFICE_DATA_DIR", &data_dir)
        .env("PATH", path_env)
        .spawn()
        .map_err(|e| format!("spawn sidecar: {e}"))?;
    Ok((child, port))
}

fn kill_sidecar<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Some((mut child, _)) = state.0.lock().unwrap().take() {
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
                let (mut child, port) = match spawn_sidecar(&handle) {
                    Ok(v) => v,
                    Err(e) => {
                        handle
                            .dialog()
                            .message(format!("Could not start the AI Office server.\n\n{e}"))
                            .title("AI Office")
                            .blocking_show();
                        std::process::exit(1);
                    }
                };
                if let Some(state) = handle.try_state::<SidecarState>() {
                    *state.0.lock().unwrap() = Some((child, port));
                } else {
                    let _ = child.kill();
                }
                let deadline = Instant::now() + Duration::from_secs(30);
                loop {
                    if health_active_tasks(port).is_some() {
                        if let Some(window) = handle.get_webview_window("main") {
                            let url: tauri::Url =
                                format!("http://127.0.0.1:{port}/").parse().expect("url");
                            let _ = window.navigate(url);
                        }
                        let h2 = handle.clone();
                        std::thread::spawn(move || {
                            let _ = check_for_updates_inner(&h2);
                        });
                        break;
                    }
                    if Instant::now() > deadline {
                        handle
                            .dialog()
                            .message("The AI Office server did not start within 30 seconds. Please retry.")
                            .title("AI Office")
                            .blocking_show();
                        kill_sidecar(&handle);
                        std::process::exit(1);
                    }
                    std::thread::sleep(Duration::from_millis(300));
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let active = app
                    .try_state::<SidecarState>()
                    .and_then(|s| s.0.lock().unwrap().as_ref().map(|(_, p)| *p))
                    .and_then(health_active_tasks)
                    .unwrap_or(0);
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
