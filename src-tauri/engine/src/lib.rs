pub mod api;
pub mod brain;
pub mod brain_format;
pub mod config;
pub mod curator;
pub mod db;
pub mod error;
pub mod events;
pub mod mcp;
pub mod orchestrator;
pub mod providers;
pub mod server;
pub mod settings;
pub mod state;
pub mod store;
pub mod tools;

pub use config::EngineConfig;
pub use server::{app, bind_addr, bind_ephemeral, prepare_state, serve_config, serve_listener, spawn_server};

pub fn crate_ready() -> &'static str {
    "ai-office-engine"
}
