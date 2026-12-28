use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};
use cratemate_bridge::config::{default_config_path, BridgeConfig};
use cratemate_bridge::{server, setup, uci};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "cratemate", version, about = "Local async multi-engine UCI bridge for Cratemate")]
struct Cli {
    /// Path to engines.toml (defaults to ~/.cratemate/engines.toml)
    #[arg(long, global = true)]
    config: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the localhost WebSocket UCI bridge server
    Serve {
        /// Override listening port
        #[arg(long)]
        port: Option<u16>,
    },
    /// Install Stockfish, Drawfish, and Maia-3, fetch book & Syzygy tables, and update engines.toml
    Setup {
        #[arg(long)]
        skip_stockfish: bool,
        #[arg(long)]
        skip_drawfish: bool,
        /// Skip installing Maia-3 and downloading its model weights
        #[arg(long)]
        skip_maia3: bool,
        /// Skip downloading the default Polyglot opening book
        #[arg(long)]
        skip_book: bool,
        /// Skip downloading 3-4 piece Syzygy endgame tablebases
        #[arg(long)]
        skip_syzygy: bool,
        /// Also download 5-piece Syzygy endgame tablebases (~1 GB)
        #[arg(long)]
        syzygy_5: bool,
        /// Overwrite existing engines.toml (and reinstall engines/assets even if present)
        #[arg(long)]
        force: bool,
        /// Skip downloading or installing engines/assets that already exist
        #[arg(long)]
        if_missing: bool,
    },
    /// Verify build tools, config, books, Syzygy paths, and engine UCI handshakes
    Doctor,
    /// Manage and inspect configured engines
    Engines {
        #[command(subcommand)]
        action: EnginesAction,
    },
}

#[derive(Subcommand)]
enum EnginesAction {
    List,
    Test { id: String },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("cratemate_bridge=info,warn")),
        )
        .init();

    let cli = Cli::parse();
    let cfg_path = cli.config.unwrap_or_else(default_config_path);

    match cli.command {
        Commands::Serve { port } => {
            let mut cfg = BridgeConfig::load_or_default(&cfg_path)?;
            if let Some(p) = port {
                cfg.server.port = p;
            }
            server::serve(cfg).await?;
        }
        Commands::Setup {
            skip_stockfish,
            skip_drawfish,
            skip_maia3,
            skip_book,
            skip_syzygy,
            syzygy_5,
            force,
            if_missing,
        } => {
            setup::run_setup(
                &cfg_path,
                setup::SetupOptions {
                    skip_stockfish,
                    skip_drawfish,
                    skip_maia3,
                    skip_book,
                    skip_syzygy,
                    syzygy_5,
                    force,
                    if_missing,
                },
            )
            .await?;
        }
        Commands::Doctor => {
            setup::run_doctor(&cfg_path).await?;
        }
        Commands::Engines { action } => {
            let cfg = BridgeConfig::load_or_default(&cfg_path)?;
            match action {
                EnginesAction::List => {
                    for eng in &cfg.engines {
                        let status = if eng.path.exists() { "ok" } else { "missing" };
                        println!(
                            "{} ({}) [{}] threads={} hash={}MB path={}",
                            eng.id,
                            eng.name,
                            status,
                            eng.threads,
                            eng.hash_mb,
                            eng.path.display()
                        );
                    }
                }
                EnginesAction::Test { id } => {
                    let eng = cfg
                        .find_engine(&id)
                        .ok_or_else(|| anyhow::anyhow!("engine '{id}' not found in config"))?;
                    let name = uci::process::probe_engine(&eng.path).await?;
                    println!("[ok] {} responded to UCI: {}", eng.id, name);
                }
            }
        }
    }

    Ok(())
}
