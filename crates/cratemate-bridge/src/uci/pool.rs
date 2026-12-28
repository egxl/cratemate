//! Multi-engine async UCI process pool supporting primary, arena (including
//! same-engine-ID thread splitting), ponder/premove, and background move-quality slots.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use tokio::sync::{Mutex, mpsc};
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
    process: UciProcess,
}

pub struct EnginePool {
    config: Arc<BridgeConfig>,
    slots: HashMap<SlotKey, Arc<Mutex<ManagedSlot>>>,
    cancel_senders: Mutex<HashMap<SlotKey, mpsc::Sender<()>>>,
}

impl EnginePool {
    pub fn new(config: Arc<BridgeConfig>) -> Self {
        Self {
            config,
            slots: HashMap::new(),
            cancel_senders: Mutex::new(HashMap::new()),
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

    /// Cancel any in-flight search on the given slot (or all slots).
    pub async fn cancel_slot(&self, slot: &SlotKey) {
        let sender = self.cancel_senders.lock().await.remove(slot);
        if let Some(tx) = sender {
            let _ = tx.send(()).await;
        }
    }

    pub async fn cancel_all(&self) {
        let senders: Vec<_> = self
            .cancel_senders
            .lock()
            .await
            .drain()
            .map(|(_, tx)| tx)
            .collect();
        for tx in senders {
            let _ = tx.send(()).await;
        }
    }

    /// Ensure a live UCI process exists in `slot` for `engine_id` with `threads`.
    pub async fn ensure_slot(
        &mut self,
        slot: SlotKey,
        engine_id: &str,
        threads_override: Option<u16>,
        hash_override: Option<u32>,
    ) -> Result<(Arc<Mutex<ManagedSlot>>, String, mpsc::Receiver<()>)> {
        let entry = self.resolve_entry(engine_id)?;
        let desired_threads = threads_override.unwrap_or(entry.threads).max(1);
        let desired_hash = hash_override.unwrap_or(entry.hash_mb);

        // Cancel any in-flight search on this slot BEFORE locking `existing`,
        // otherwise `existing.lock().await` deadlocks against `run_managed_search`.
        let (cancel_tx, cancel_rx) = mpsc::channel(1);
        if let Some(prev) = self
            .cancel_senders
            .lock()
            .await
            .insert(slot.clone(), cancel_tx)
        {
            let _ = prev.try_send(());
        }

        let needs_respawn = match self.slots.get(&slot) {
            Some(existing) => {
                let guard = existing.lock().await;
                guard.engine_id != entry.id
                    || guard.threads != desired_threads
                    || guard.hash_mb != desired_hash
            }
            None => true,
        };

        if needs_respawn {
            if let Some(old) = self.slots.remove(&slot) {
                if let Ok(managed) = Arc::try_unwrap(old) {
                    managed.into_inner().process.shutdown().await;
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
                    || hash_override.is_some() && key.eq_ignore_ascii_case("Hash"))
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
                    process,
                })),
            );
        }

        let handle = Arc::clone(self.slots.get(&slot).unwrap());
        Ok((handle, entry.id, cancel_rx))
    }

    pub async fn shutdown_all(&mut self) {
        self.cancel_all().await;
        let drained: Vec<_> = self.slots.drain().collect();
        for (slot, handle) in drained {
            debug!(slot = ?slot, "shutting down UCI engine slot");
            if let Ok(mutex) = Arc::try_unwrap(handle) {
                mutex.into_inner().process.shutdown().await;
            }
        }
    }
}

pub async fn run_managed_search(
    handle: Arc<Mutex<ManagedSlot>>,
    fen: String,
    multipv: u16,
    elo: Option<u16>,
    go_cmd: String,
    hard_timeout: Duration,
    mut cancel_rx: mpsc::Receiver<()>,
    on_info: impl Fn(ParsedInfo) + Send + 'static,
) -> Result<Option<SearchOutcome>> {
    let mut guard = handle.lock().await;
    guard
        .process
        .search(
            &fen,
            multipv,
            elo,
            &go_cmd,
            hard_timeout,
            &mut cancel_rx,
            on_info,
        )
        .await
}
