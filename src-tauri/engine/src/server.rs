use std::net::SocketAddr;
use std::sync::Arc;

use axum::http::{header, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Router;
use rust_embed::RustEmbed;
use tokio::net::TcpListener;

use crate::api::router;
use crate::brain::{ensure_vault, run_vault_watcher};
use crate::config::EngineConfig;
use crate::error::{AppError, AppResult};
use crate::orchestrator::kick_all_rooms;
use crate::state::AppState;

#[derive(RustEmbed)]
#[folder = "$CARGO_MANIFEST_DIR/../../dist/"]
struct Assets;

/// Serve the embedded Vite build, falling back to index.html for SPA routes.
pub async fn static_asset(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    if raw_path.starts_with("api/") || raw_path == "api" {
        return (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"not found"}"#,
        )
            .into_response();
    }
    let path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };
    let decoded = percent_decode(path);
    if let Some(file) = Assets::get(&decoded) {
        let mime = mime_guess::from_path(&decoded)
            .first_or_octet_stream()
            .to_string();
        let cache = if decoded.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        let mut resp = Response::new(axum::body::Body::from(file.data.into_owned()));
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
        );
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
        return resp;
    }
    // SPA fallback for extension-less paths (client-side views/routes).
    let last_seg = decoded.rsplit('/').next().unwrap_or("");
    if !last_seg.contains('.') {
        if let Some(file) = Assets::get("index.html") {
            let mut resp = Response::new(axum::body::Body::from(file.data.into_owned()));
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            return resp;
        }
    }
    (StatusCode::NOT_FOUND, "not found").into_response()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn asset_fallback(uri: Uri) -> Response {
    static_asset(uri).await
}

/// Build state, initialize the vault index, and bind a listener on a specific address.
pub async fn bind_addr(
    config: EngineConfig,
    addr: &str,
) -> AppResult<(SocketAddr, Arc<AppState>, TcpListener)> {
    let state = prepare_state(config)?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| AppError::internal(format!("bind {addr} failed: {e}")))?;
    let local = listener
        .local_addr()
        .map_err(|e| AppError::internal(format!("local_addr failed: {e}")))?;
    Ok((local, state, listener))
}

/// Build state, initialize the vault index, and bind a listener on an ephemeral loopback port.
pub async fn bind_ephemeral(config: EngineConfig) -> AppResult<(SocketAddr, Arc<AppState>, TcpListener)> {
    bind_addr(config, "127.0.0.1:0").await
}

pub fn prepare_state(config: EngineConfig) -> AppResult<Arc<AppState>> {
    let state = AppState::new(config)?;
    {
        let conn = state
            .db
            .lock()
            .map_err(|_| AppError::internal("db unavailable"))?;
        ensure_vault(&conn, &state.config)?;
    }
    Ok(state)
}

pub fn app(state: Arc<AppState>) -> Router {
    router(state).fallback(asset_fallback)
}

/// Spawn background services (vault watcher + crash requeue) and serve forever.
pub async fn serve_listener(listener: TcpListener, state: Arc<AppState>) -> AppResult<()> {
    tokio::spawn(run_vault_watcher(state.clone()));
    kick_all_rooms(state.clone());
    let app = app(state);
    axum::serve(listener, app)
        .await
        .map_err(|e| AppError::internal(format!("server error: {e}")))
}

/// Spawn the server on a background task (used by the Tauri host).
pub fn spawn_server(listener: TcpListener, state: Arc<AppState>) {
    tokio::spawn(async move {
        if let Err(e) = serve_listener(listener, state).await {
            eprintln!("ai-office-server error: {e}");
        }
    });
}

/// Serve using the host/port from `EngineConfig` (used by the standalone binary).
pub async fn serve_config(config: EngineConfig) -> AppResult<()> {
    let state = prepare_state(config.clone())?;
    let addr = format!("{}:{}", config.host, config.port);
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| AppError::internal(format!("bind {addr} failed: {e}")))?;
    let local = listener
        .local_addr()
        .map_err(|e| AppError::internal(format!("local_addr failed: {e}")))?;
    println!(
        "AI Office engine listening on http://{local} (db: {})",
        config.db_path.display()
    );
    serve_listener(listener, state).await
}

