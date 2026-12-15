use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ai_office_engine::config::EngineConfig;
use ai_office_engine::orchestrator::running_task_count;
use ai_office_engine::state::AppState;
use tauri::{Manager, Runtime, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

struct EngineHandle {
    #[cfg_attr(debug_assertions, allow(dead_code))]
    port: u16,
    state: Arc<AppState>,
}

#[derive(Default)]
struct EngineState(Mutex<Option<EngineHandle>>);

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

fn start_engine<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<EngineHandle, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app data dir: {e}"))?;
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let config = EngineConfig::resolve(Some(data_dir));

    #[cfg(debug_assertions)]
    let bound = {
        // `tauri dev` keeps the window on Vite (:1420); Vite proxies /api to the
        // fixed dev engine port (47821 by default, or PORT when overridden).
        let addr = format!("{}:{}", config.host, config.port);
        tauri::async_runtime::block_on(ai_office_engine::bind_addr(config, &addr))
            .map_err(|e| format!("start engine on {addr}: {}", e.message))?
    };
    #[cfg(not(debug_assertions))]
    let bound = tauri::async_runtime::block_on(ai_office_engine::bind_ephemeral(config))
        .map_err(|e| format!("start engine: {}", e.message))?;

    let (addr, state, listener) = bound;
    let serve_state = state.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = ai_office_engine::serve_listener(listener, serve_state).await {
            eprintln!("ai-office-server error: {}", e.message);
        }
    });

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if health_active_tasks(addr.port()).is_some() {
            return Ok(EngineHandle {
                port: addr.port(),
                state,
            });
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    Err("engine did not become healthy in time".to_string())
}

fn check_for_updates_inner<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<String, String> {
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
        .manage(EngineState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let engine = match start_engine(&handle) {
                    Ok(engine) => engine,
                    Err(e) => {
                        handle
                            .dialog()
                            .message(format!("Could not start the AI Office engine.\n\n{e}"))
                            .title("AI Office")
                            .blocking_show();
                        std::process::exit(1);
                    }
                };
                #[cfg(not(debug_assertions))]
                let port = engine.port;
                if let Some(state) = handle.try_state::<EngineState>() {
                    *state.0.lock().unwrap() = Some(engine);
                }

                // Production serves the embedded SPA from the engine itself.
                #[cfg(not(debug_assertions))]
                if let Some(window) = handle.get_webview_window("main") {
                    match format!("http://127.0.0.1:{port}/").parse::<tauri::Url>() {
                        Ok(url) => {
                            let _ = window.navigate(url);
                        }
                        Err(e) => eprintln!("invalid engine url: {e}"),
                    }
                }

                let update_handle = handle.clone();
                std::thread::spawn(move || {
                    let _ = check_for_updates_inner(&update_handle);
                });
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let active = app
                    .try_state::<EngineState>()
                    .and_then(|s| {
                        s.0.lock()
                            .ok()
                            .and_then(|guard| guard.as_ref().map(|e| running_task_count(&e.state)))
                    })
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
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("build tauri app")
        .run(|_app_handle, _event| {});
}
