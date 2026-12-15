use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::EngineConfig;
use crate::error::{AppError, AppResult};

fn default_true() -> bool {
    true
}
fn default_threshold() -> i64 {
    10
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSettings {
    pub vault_path: String,
    pub workspace_path: String,
    pub max_steps_per_task: i64,
    pub max_tokens_per_task: i64,
    #[serde(default = "default_true")]
    pub curator_enabled: bool,
    #[serde(default = "default_threshold")]
    pub curator_threshold: i64,
    #[serde(default)]
    pub curator_provider_id: Option<String>,
    #[serde(default)]
    pub curator_model: Option<String>,
    #[serde(default)]
    pub input_cost_per_million: f64,
    #[serde(default)]
    pub output_cost_per_million: f64,
}

impl PublicSettings {
    pub fn defaults(cfg: &EngineConfig) -> Self {
        Self {
            vault_path: cfg.default_vault_path().to_string_lossy().to_string(),
            workspace_path: cfg.default_workspace_path().to_string_lossy().to_string(),
            max_steps_per_task: 12,
            max_tokens_per_task: 250_000,
            curator_enabled: true,
            curator_threshold: 10,
            curator_provider_id: None,
            curator_model: None,
            input_cost_per_million: 0.0,
            output_cost_per_million: 0.0,
        }
    }
}

pub fn get_settings(conn: &Connection, cfg: &EngineConfig) -> PublicSettings {
    let mut out = PublicSettings::defaults(cfg);
    let Ok(mut stmt) = conn.prepare("SELECT key, value FROM settings") else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) else {
        return out;
    };
    for row in rows.flatten() {
        let (k, v) = row;
        match k.as_str() {
            "vaultPath" => out.vault_path = v,
            "workspacePath" => out.workspace_path = v,
            "maxStepsPerTask" => {
                if let Ok(n) = v.parse::<i64>() {
                    out.max_steps_per_task = n;
                }
            }
            "maxTokensPerTask" => {
                if let Ok(n) = v.parse::<i64>() {
                    out.max_tokens_per_task = n;
                }
            }
            "curatorEnabled" => out.curator_enabled = v == "true" || v == "1",
            "curatorThreshold" => {
                if let Ok(n) = v.parse::<i64>() {
                    out.curator_threshold = n;
                }
            }
            "curatorProviderId" => out.curator_provider_id = if v.is_empty() { None } else { Some(v) },
            "curatorModel" => out.curator_model = if v.is_empty() { None } else { Some(v) },
            "inputCostPerMillion" => {
                if let Ok(n) = v.parse::<f64>() {
                    out.input_cost_per_million = n;
                }
            }
            "outputCostPerMillion" => {
                if let Ok(n) = v.parse::<f64>() {
                    out.output_cost_per_million = n;
                }
            }
            _ => {}
        }
    }
    out
}

fn upsert(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn opt_string(body: &Value, key: &str) -> AppResult<Option<Option<String>>> {
    match body.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.trim().to_string()))),
        Some(_) => Err(AppError::bad_request(format!("{key} must be a string or null"))),
    }
}

/// Validate and persist a PUT /api/settings body.
pub fn apply_settings(conn: &Connection, body: &Value) -> AppResult<()> {
    let obj = body
        .as_object()
        .ok_or_else(|| AppError::bad_request("body must be a JSON object"))?;
    let _ = obj;
    let mut writes: Vec<(String, String)> = Vec::new();
    for key in ["vaultPath", "workspacePath"] {
        if let Some(v) = body.get(key) {
            let s = v
                .as_str()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::bad_request(format!("{key} must not be empty")))?;
            writes.push((key.to_string(), s.to_string()));
        }
    }
    for key in ["maxStepsPerTask", "maxTokensPerTask", "curatorThreshold"] {
        if let Some(v) = body.get(key) {
            let n = v
                .as_i64()
                .filter(|n| *n > 0)
                .ok_or_else(|| AppError::bad_request(format!("{key} must be a positive integer")))?;
            if key == "curatorThreshold" && n > 1000 {
                return Err(AppError::bad_request("curatorThreshold must be <= 1000"));
            }
            writes.push((key.to_string(), n.to_string()));
        }
    }
    if let Some(v) = body.get("curatorEnabled") {
        let b = v
            .as_bool()
            .ok_or_else(|| AppError::bad_request("curatorEnabled must be a boolean"))?;
        writes.push(("curatorEnabled".to_string(), b.to_string()));
    }
    for key in ["curatorProviderId", "curatorModel"] {
        if let Some(opt) = opt_string(body, key)? {
            writes.push((key.to_string(), opt.unwrap_or_default()));
        }
    }
    for key in ["inputCostPerMillion", "outputCostPerMillion"] {
        if let Some(v) = body.get(key) {
            let n = v
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or_else(|| AppError::bad_request(format!("{key} must be a non-negative number")))?;
            writes.push((key.to_string(), n.to_string()));
        }
    }
    let tx = conn.unchecked_transaction()?;
    for (k, v) in writes {
        upsert(&tx, &k, &v)?;
    }
    tx.commit()?;
    Ok(())
}

pub fn env_api_key(kind: &str) -> Option<String> {
    match kind {
        "anthropic" => std::env::var("ANTHROPIC_API_KEY").ok().filter(|s| !s.is_empty()),
        "openai_compatible" => std::env::var("OPENAI_API_KEY").ok().filter(|s| !s.is_empty()),
        _ => None,
    }
}
