use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct EngineConfig {
    /// Data directory used for the DB/workspace. In dev (no AI_OFFICE_DATA_DIR) this is the cwd.
    pub data_dir: PathBuf,
    /// Whether this is a desktop/isolated data-dir setup (drives default vault location).
    pub desktop: bool,
    pub db_path: PathBuf,
    pub port: u16,
    pub watch: bool,
    pub host: String,
}

impl EngineConfig {
    pub fn resolve(data_dir_override: Option<PathBuf>) -> Self {
        let env_data = std::env::var("AI_OFFICE_DATA_DIR").ok().filter(|s| !s.trim().is_empty());
        let (data_dir, desktop) = match data_dir_override {
            Some(p) => (p, true),
            None => match env_data {
                Some(p) => (PathBuf::from(p), true),
                None => (std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")), false),
            },
        };
        let db_path = std::env::var("AI_OFFICE_DB")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if desktop {
                    data_dir.join("ai-office.db")
                } else {
                    data_dir.join("data").join("ai-office.db")
                }
            });
        let port = std::env::var("PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(47821);
        let host = std::env::var("AI_OFFICE_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let watch = std::env::var("AI_OFFICE_NO_WATCH").ok().as_deref() != Some("1");
        Self {
            data_dir,
            desktop,
            db_path,
            port,
            watch,
            host,
        }
    }

    pub fn default_vault_path(&self) -> PathBuf {
        if let Ok(v) = std::env::var("AI_OFFICE_VAULT") {
            if !v.trim().is_empty() {
                return PathBuf::from(v);
            }
        }
        if self.desktop {
            home_dir()
                .join("Documents")
                .join("AI Office")
                .join("brain-vault")
        } else {
            self.data_dir.join("brain-vault")
        }
    }

    pub fn default_workspace_path(&self) -> PathBuf {
        self.data_dir.join("workspace")
    }
}

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
}
