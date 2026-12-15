use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use tokio_util::sync::CancellationToken;

use crate::config::EngineConfig;
use crate::db::open_db;
use crate::error::AppResult;
use crate::events::EventBus;
use crate::mcp::McpManager;

#[derive(Default)]
pub struct RunRegistry {
    running: Mutex<HashSet<String>>,
    controllers: Mutex<HashMap<String, CancellationToken>>,
}

impl RunRegistry {
    pub fn is_running(&self, task_id: &str) -> bool {
        self.running.lock().map(|s| s.contains(task_id)).unwrap_or(false)
    }
    pub fn try_start(&self, task_id: &str) -> bool {
        let Ok(mut s) = self.running.lock() else { return false };
        s.insert(task_id.to_string())
    }
    pub fn finish(&self, task_id: &str) {
        if let Ok(mut s) = self.running.lock() {
            s.remove(task_id);
        }
        if let Ok(mut c) = self.controllers.lock() {
            c.remove(task_id);
        }
    }
    pub fn set_controller(&self, task_id: &str, token: CancellationToken) {
        if let Ok(mut c) = self.controllers.lock() {
            c.insert(task_id.to_string(), token);
        }
    }
    pub fn cancel(&self, task_id: &str) -> bool {
        if let Ok(c) = self.controllers.lock() {
            if let Some(token) = c.get(task_id) {
                token.cancel();
                return true;
            }
        }
        false
    }
    pub fn live_ids(&self) -> HashSet<String> {
        self.running.lock().map(|s| s.clone()).unwrap_or_default()
    }
    pub fn count(&self) -> usize {
        self.running.lock().map(|s| s.len()).unwrap_or(0)
    }
}

pub struct AppState {
    pub db: Mutex<Connection>,
    pub events: EventBus,
    pub config: EngineConfig,
    pub http: reqwest::Client,
    pub runs: RunRegistry,
    pub mcp: McpManager,
    pub curator_running: AtomicBool,
}

impl AppState {
    pub fn new(config: EngineConfig) -> AppResult<Arc<Self>> {
        if !config.desktop {
            let _ = std::fs::create_dir_all(config.data_dir.join("data"));
        } else {
            std::fs::create_dir_all(&config.data_dir)?;
        }
        let conn = open_db(&config.db_path)?;
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .user_agent("AI-Office/1.2")
            .build()
            .map_err(|e| crate::error::AppError::internal(format!("http client: {e}")))?;
        Ok(Arc::new(Self {
            db: Mutex::new(conn),
            events: EventBus::new(),
            config,
            http,
            runs: RunRegistry::default(),
            mcp: McpManager::new(),
            curator_running: AtomicBool::new(false),
        }))
    }
}
