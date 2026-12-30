//! Multi-engine async UCI process pool supporting primary, arena (including
//! same-engine-ID thread splitting), ponder/premove, and background move-quality slots.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use tokio::sync::{Mutex, mpsc, watch};
use tracing::{debug, info, warn};

use crate::config::{BridgeConfig, EngineEntry};
use crate::uci::codec::ParsedInfo;
use crate::uci::process::{SearchOutcome, UciProcess};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SlotKey {
    Primary,
    Arena,
    Quality,
}

pub struct ManagedSlot {
    engine_id: String,
    threads: u16,
    hash_mb: u32,
    full_strength: bool,
    process: Option<UciProcess>,
}

pub struct EnginePool {
    config: Arc<BridgeConfig>,
    slots: HashMap<SlotKey, Arc<Mutex<ManagedSlot>>>,
}

impl EnginePool {
    pub fn new(config: Arc<BridgeConfig>) -> Self {
        Self {
            config,
            slots: HashMap::new(),
        }
    }

    pub fn config(&self) -> &BridgeConfig {
        &self.config
    }

    fn resolve_entry(&self, engine_id: &str) -> Result<EngineEntry> {
        if let Some(entry) = self.config.find_engine(engine_id) {
            return Ok(entry.clone());
        }
        // Fallback: if requested default engine isn't present, use first available existing binary.
        if let Some(first) = self.config.engines.iter().find(|e| e.path.exists()) {
            warn!(requested = engine_id, fallback = %first.id, "requested engine missing; using fallback");
            return Ok(first.clone());
        }
        Err(anyhow!(
            "engine '{engine_id}' not configured in engines.toml (run `cratemate setup`)"
        ))
    }

    /// Ensure a live UCI process exists in `slot` for `engine_id` with `threads`.
    pub async fn ensure_slot(
        &mut self,
        slot: SlotKey,
        engine_id: &str,
        threads_override: Option<u16>,
        hash_override: Option<u32>,
        full_strength: bool,
    ) -> Result<(Arc<Mutex<ManagedSlot>>, String)> {
        let entry = if full_strength {
            self.config
                .find_engine(engine_id)
                .ok_or_else(|| anyhow!("engine '{engine_id}' is not configured"))?
                .clone()
        } else {
            self.resolve_entry(engine_id)?
        };
        let desired_threads = threads_override.unwrap_or(entry.threads).max(1);
        let desired_hash = hash_override.unwrap_or(entry.hash_mb);

        let needs_respawn = match self.slots.get(&slot) {
            Some(existing) => {
                let guard = existing.lock().await;
                guard.process.is_none()
                    || guard.full_strength != full_strength
                    || guard.engine_id != entry.id
                    || guard.threads != desired_threads
                    || guard.hash_mb != desired_hash
            }
            None => true,
        };

        if needs_respawn {
            if let Some(old) = self.slots.remove(&slot) {
                if let Ok(managed) = Arc::try_unwrap(old) {
                    if let Some(process) = managed.into_inner().process {
                        process.shutdown().await;
                    }
                }
            }
            info!(slot = ?slot, engine = %entry.id, threads = desired_threads, hash_mb = desired_hash, "spawning UCI engine");
            let syzygy_paths = if entry.id == "drawfish" {
                &[]
            } else {
                self.config.syzygy.paths.as_slice()
            };
            // Explicit budgets take precedence over duplicate UCI options in the config.
            let mut options = entry.uci_options.clone();
            options.retain(|key, _| {
                !(threads_override.is_some() && key.eq_ignore_ascii_case("Threads")
                    || hash_override.is_some() && key.eq_ignore_ascii_case("Hash")
                    || full_strength
                        && [
                            "Skill Level",
                            "UCI_LimitStrength",
                            "UCI_Elo",
                            "Elo",
                            "MultiPV",
                        ]
                        .iter()
                        .any(|option| key.eq_ignore_ascii_case(option)))
            });
            let process = UciProcess::spawn(
                &entry.id,
                &entry.path,
                desired_threads,
                desired_hash,
                syzygy_paths,
                &options,
            )
            .await?;
            let actual_id = entry.id.clone();
            self.slots.insert(
                slot.clone(),
                Arc::new(Mutex::new(ManagedSlot {
                    engine_id: actual_id,
                    threads: desired_threads,
                    hash_mb: desired_hash,
                    full_strength,
                    process: Some(process),
                })),
            );
        }

        let handle = Arc::clone(self.slots.get(&slot).unwrap());
        Ok((handle, entry.id))
    }

    pub async fn shutdown_all(&mut self) {
        let drained: Vec<_> = self.slots.drain().collect();
        for (slot, handle) in drained {
            debug!(slot = ?slot, "shutting down UCI engine slot");
            if let Ok(mutex) = Arc::try_unwrap(handle) {
                if let Some(process) = mutex.into_inner().process {
                    process.shutdown().await;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_managed_search(
    handle: Arc<Mutex<ManagedSlot>>,
    fen: String,
    multipv: u16,
    elo: Option<u16>,
    go_cmd: String,
    hard_timeout: Duration,
    mut cancelled: watch::Receiver<bool>,
    on_info: impl Fn(ParsedInfo) + Send + 'static,
) -> Result<Option<SearchOutcome>> {
    let mut guard = tokio::select! {
        biased;
        _ = cancelled.wait_for(|value| *value) => return Ok(None),
        guard = handle.lock() => guard,
    };
    let Some(process) = guard.process.as_mut() else {
        return Err(anyhow!("engine slot has no running process"));
    };
    let outcome = {
        let (cancel_tx, mut cancel_rx) = mpsc::channel(1);
        let search = process.search(
            &fen,
            multipv,
            elo,
            &go_cmd,
            hard_timeout,
            &mut cancel_rx,
            on_info,
        );
        tokio::pin!(search);
        tokio::select! {
            biased;
            _ = async { let _ = cancelled.wait_for(|value| *value).await; } => {
                let _ = cancel_tx.try_send(());
                search.await
            }
            result = &mut search => result,
        }
    };
    if !matches!(outcome, Ok(Some(_))) {
        // A failed stop can leave a bestmove in stdout. Recreate the process
        // before the next job instead of reading a result from the old search.
        guard.process = None;
    }
    outcome
}
