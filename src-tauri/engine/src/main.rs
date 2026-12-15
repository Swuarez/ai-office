use ai_office_engine::{serve_config, EngineConfig};

#[tokio::main]
async fn main() {
    let config = EngineConfig::resolve(None);
    if let Err(e) = serve_config(config).await {
        eprintln!("ai-office-server failed: {e}");
        std::process::exit(1);
    }
}
