//! Axum WebSocket server bound to `127.0.0.1:<port>`.
//!
//! Security hardening:
//! - Rejects web origins (including `https://www.chess.com`) with 403 Forbidden.
//! - Allows only `chrome-extension://`, `moz-extension://`, or absent Origin (CLI/tests).
//! - Optional `auth_token` checked on `Hello`.
//! - `engines.toml` is strictly read-only from WebSocket.

use std::collections::{BTreeMap, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use anyhow::Result;
use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use shakmaty::fen::Fen;
use shakmaty::{Chess, EnPassantMode, Position};
use tokio::sync::{Mutex, mpsc, watch};
use tracing::{error, info, warn};

use crate::book::PolyglotBook;
use crate::config::BridgeConfig;
use crate::premove::{
    BULLET_PONDER_DEPTH, bullet_defense_active, evaluate_premove, evaluate_shared_reply,
};
use crate::protocol::{
    BookStatus, ClientMessage, ClockState, EndgameTbInfo, EngineRole, EngineSummary, JobStatusKind,
    LastMoveInfo, PROTOCOL_VERSION, PremoveMode, PvSummary, RecommendationSource, Score,
    SearchLimits, ServerMessage, StrategySpec,
};
use crate::quality::classify_move;
use crate::strategy::{
    build_go_command, cccp, move_to_uci, parse_fen, parse_uci_move, random,
    select_best_depth_lines, select_exact_depth_lines, select_from_infos, to_pv_summaries,
};
use crate::syzygy::SyzygyProber;
use crate::uci::codec::ParsedInfo;
use crate::uci::pool::{EnginePool, ManagedSlot, SlotKey, run_managed_search};

const MAX_REQUEST_THREADS: u16 = 256;
const MAX_REQUEST_HASH_MB: u32 = 65_536;

fn max_request_threads() -> u16 {
    std::thread::available_parallelism()
        .map(|n| n.get().min(MAX_REQUEST_THREADS as usize) as u16)
        .unwrap_or(1)
        .max(1)
}

fn max_request_hash_mb() -> u32 {
    let physical_mb = physical_memory_mb().unwrap_or(8192);
    (physical_mb / 2).clamp(16, MAX_REQUEST_HASH_MB)
}

#[cfg(target_os = "linux")]
fn physical_memory_mb() -> Option<u32> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kb = text.lines().find_map(|line| {
        line.strip_prefix("MemTotal:")?
            .split_whitespace()
            .next()?
            .parse::<u64>()
            .ok()
    })?;
    Some((kb / 1024).min(u32::MAX as u64) as u32)
}

#[cfg(windows)]
fn physical_memory_mb() -> Option<u32> {
    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        memory_load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page_file: 0,
        avail_page_file: 0,
        total_virtual: 0,
        avail_virtual: 0,
        avail_extended_virtual: 0,
    };
    // SAFETY: status has the documented size and is writable for the duration of the call.
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then_some((status.total_phys / (1024 * 1024)).min(u32::MAX as u64) as u32)
}

#[cfg(not(any(target_os = "linux", windows)))]
fn physical_memory_mb() -> Option<u32> {
    None
}

fn validate_resources(
    same_engine_arena: bool,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) -> Result<()> {
    if let Some(value) = threads {
        anyhow::ensure!(
            value >= 1 && value <= max_request_threads(),
            "threads must be between 1 and {} for this machine",
            max_request_threads()
        );
    }
    if let Some(value) = hash_mb {
        anyhow::ensure!(
            value >= 16 && value <= max_request_hash_mb(),
            "hash_mb must be between 16 and {} for this machine",
            max_request_hash_mb()
        );
    }
    if let Some(value) = max_movetime_ms {
        anyhow::ensure!(
            (1..=60_000).contains(&value),
            "max_movetime_ms must be between 1 and 60000"
        );
    }
    anyhow::ensure!(
        !same_engine_arena || !matches!(hash_mb, Some(0..=31)),
        "hash_mb must be at least 32 for two Arena slots"
    );
    Ok(())
}

fn cap_go_movetime(go_cmd: &str, cap_ms: u64) -> String {
    let mut words: Vec<String> = go_cmd.split_whitespace().map(str::to_owned).collect();
    if let Some(index) = words.iter().position(|word| word == "movetime") {
        if let Some(value) = words.get_mut(index + 1) {
            if let Ok(existing) = value.parse::<u64>() {
                *value = existing.min(cap_ms).to_string();
            }
        }
    } else {
        words.push("movetime".into());
        words.push(cap_ms.to_string());
    }
    words.join(" ")
}

#[cfg(test)]
mod resource_tests {
    use super::cap_go_movetime;

    #[test]
    fn movetime_cap_is_added_to_depth_searches() {
        assert_eq!(
            cap_go_movetime("go depth 30", 250),
            "go depth 30 movetime 250"
        );
    }

    #[test]
    fn existing_movetime_is_reduced_but_not_increased() {
        assert_eq!(cap_go_movetime("go movetime 900", 250), "go movetime 250");
        assert_eq!(cap_go_movetime("go movetime 100", 250), "go movetime 100");
    }
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<BridgeConfig>,
    pub pool: Arc<Mutex<EnginePool>>,
    pub book: Option<Arc<PolyglotBook>>,
    pub syzygy: Option<Arc<SyzygyProber>>,
    quality_search: Arc<Mutex<()>>,
    eval_cache: Arc<Mutex<EvalCache>>,
}

const STOCKFISH: &str = "stockfish";
const CACHE_CAPACITY: usize = 2048;

#[derive(Clone, PartialEq, Eq, Hash)]
struct EvalKey {
    fen: String,
    history: Option<u64>,
    engine_id: &'static str,
}

impl EvalKey {
    fn stockfish(pos: &Chess, history: &[String], origin: Option<&str>) -> Self {
        Self {
            fen: normalized_fen(pos),
            history: (!history.is_empty()).then(|| {
                let mut hasher = DefaultHasher::new();
                (history, origin).hash(&mut hasher);
                hasher.finish()
            }),
            engine_id: STOCKFISH,
        }
    }
}

#[derive(Clone)]
struct CachedEval {
    best_uci: Option<String>,
    pv1_score: Score,
    pv2_score: Option<Score>,
    depth: u16,
    complete: bool,
}

#[derive(Default)]
struct EvalCache {
    entries: HashMap<EvalKey, (CachedEval, u64)>,
    by_access: BTreeMap<u64, EvalKey>,
    clock: u64,
}

impl EvalCache {
    fn get(&mut self, key: &EvalKey) -> Option<CachedEval> {
        let (eval, accessed) = self.entries.get_mut(key)?;
        let entry_key = self.by_access.remove(accessed).unwrap();
        self.clock += 1;
        *accessed = self.clock;
        self.by_access.insert(self.clock, entry_key);
        Some(eval.clone())
    }

    fn insert(&mut self, key: EvalKey, eval: CachedEval) {
        if let Some(existing) = self.get(&key) {
            if (existing.complete, existing.depth) > (eval.complete, eval.depth) {
                return;
            }
            let (_, accessed) = self.entries.remove(&key).unwrap();
            self.by_access.remove(&accessed);
        } else if self.entries.len() == CACHE_CAPACITY {
            let (_, oldest) = self.by_access.pop_first().unwrap();
            self.entries.remove(&oldest);
        }

        self.clock += 1;
        self.by_access.insert(self.clock, key.clone());
        self.entries.insert(key, (eval, self.clock));
    }
}

impl AppState {
    pub fn new(config: BridgeConfig) -> Self {
        let book = config
            .book
            .polyglot_path
            .as_ref()
            .and_then(|p| match PolyglotBook::open(p) {
                Ok(b) => {
                    info!(path = %p.display(), "loaded Polyglot opening book");
                    Some(Arc::new(b))
                }
                Err(err) => {
                    warn!(path = %p.display(), error = %err, "failed to load Polyglot book");
                    None
                }
            });
        let syzygy = SyzygyProber::load(&config.syzygy.paths).map(Arc::new);
        let config = Arc::new(config);
        let pool = Arc::new(Mutex::new(EnginePool::new(Arc::clone(&config))));
        Self {
            config,
            pool,
            book,
            syzygy,
            quality_search: Arc::new(Mutex::new(())),
            eval_cache: Arc::new(Mutex::new(EvalCache::default())),
        }
    }

    fn ready(&self) -> ServerMessage {
        ServerMessage::Ready {
            protocol_version: PROTOCOL_VERSION,
            engines: self.engine_summaries(),
            has_book: self.book.is_some(),
            has_syzygy: self.syzygy.is_some(),
            capabilities: [
                "learning_v1",
                "grade_v1",
                "practice_eval_v1",
                "scoped_stop_v1",
            ]
            .map(String::from)
            .to_vec(),
        }
    }

    pub fn engine_summaries(&self) -> Vec<EngineSummary> {
        self.config
            .engines
            .iter()
            .map(|e| EngineSummary {
                id: e.id.clone(),
                name: e.name.clone(),
                path: e.path.to_string_lossy().into_owned(),
                exists: e.path.exists(),
                threads: e.threads,
                hash_mb: e.hash_mb,
                max_threads: Some(max_request_threads()),
                max_hash_mb: Some(max_request_hash_mb()),
            })
            .collect()
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/ws", get(ws_upgrade_handler))
        .with_state(state)
}

pub async fn serve(config: BridgeConfig) -> Result<()> {
    let addr: SocketAddr = format!("{}:{}", config.server.host, config.server.port).parse()?;
    let state = AppState::new(config);
    let pool_for_shutdown = Arc::clone(&state.pool);
    let app = build_router(state);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    info!(%addr, "cratemate-bridge listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            info!("shutting down cratemate-bridge...");
            pool_for_shutdown.lock().await.shutdown_all().await;
        })
        .await?;

    Ok(())
}

async fn health_handler(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "protocol_version": PROTOCOL_VERSION,
        "engines": state.engine_summaries(),
        "has_book": state.book.is_some(),
        "has_syzygy": state.syzygy.is_some(),
    }))
}

pub fn is_origin_allowed(origin: Option<&str>) -> bool {
    match origin {
        None => true,
        Some(o) => {
            o.starts_with("chrome-extension://")
                || o.starts_with("moz-extension://")
                || o.starts_with("extension://")
        }
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn ws_upgrade_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !is_origin_allowed(origin) {
        warn!(origin = ?origin, "rejected unauthorized WebSocket origin");
        return (
            StatusCode::FORBIDDEN,
            "Origin not allowed. Only extension origins may connect.",
        )
            .into_response();
    }

    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

#[derive(Clone)]
struct Job {
    request_id: u64,
    tab_id: u32,
    cancelled: watch::Receiver<bool>,
    tx: mpsc::Sender<ServerMessage>,
}

impl Job {
    fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    async fn send(&self, message: ServerMessage) {
        if let Ok(permit) = self.tx.reserve().await {
            if !self.is_cancelled() {
                permit.send(message);
            }
        }
    }

    fn status(&self, status: JobStatusKind, reason: &str) -> ServerMessage {
        ServerMessage::JobStatus {
            request_id: self.request_id,
            tab_id: Some(self.tab_id),
            status,
            reason: reason.into(),
        }
    }

    async fn finish(&self, result: JobResult) {
        if let Ok(permit) = self.tx.reserve().await {
            let message = if self.is_cancelled() {
                self.status(JobStatusKind::Cancelled, "cancelled")
            } else {
                result.unwrap_or_else(|(status, reason)| self.status(status, reason))
            };
            permit.send(message);
        }
    }
}

struct JobRegistration {
    request_id: u64,
    foreground: bool,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
struct ConnectionJobs {
    generation: u64,
    active: Arc<StdMutex<HashMap<u64, JobRegistration>>>,
}

impl ConnectionJobs {
    fn cancel(&self, matches: impl Fn(&JobRegistration) -> bool) {
        for job in self
            .active
            .lock()
            .unwrap()
            .values()
            .filter(|job| matches(job))
        {
            job.cancel.send_replace(true);
        }
    }

    fn spawn<F>(
        &mut self,
        tx: &mpsc::Sender<ServerMessage>,
        request_id: u64,
        tab_id: u32,
        foreground: bool,
        run: impl FnOnce(Job) -> F,
    ) where
        F: Future<Output = ()> + Send + 'static,
    {
        if foreground {
            self.cancel(|job| job.foreground);
        }
        self.generation += 1;
        let generation = self.generation;
        let (cancel, cancelled) = watch::channel(false);
        let active = self.active.clone();
        active.lock().unwrap().insert(
            generation,
            JobRegistration {
                request_id,
                foreground,
                cancel,
            },
        );
        let task = run(Job {
            request_id,
            tab_id,
            cancelled,
            tx: tx.clone(),
        });
        tokio::spawn(async move {
            task.await;
            active.lock().unwrap().remove(&generation);
        });
    }
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<ServerMessage>(256);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if let Ok(json) = serde_json::to_string(&msg) {
                if ws_tx.send(Message::Text(json.into())).await.is_err() {
                    break;
                }
            }
        }
    });

    // Foreground slots are owned by this socket. The shared auxiliary pool is
    // leased separately for one complete grade or practice job at a time.
    let foreground = Arc::new(Mutex::new(EnginePool::new(state.config.clone())));
    let mut jobs = ConnectionJobs::default();
    let requires_auth = state.config.effective_auth_token().is_some();
    let mut authenticated = !requires_auth;

    if authenticated {
        let _ = out_tx.send(state.ready()).await;
    }

    while let Some(Ok(frame)) = ws_rx.next().await {
        let text = match frame {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };

        let msg: ClientMessage = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(err) => {
                warn!(error = %err, "rejected invalid client message");
                let _ = out_tx
                    .send(ServerMessage::Error {
                        request_id: None,
                        code: "invalid_message".into(),
                        message: err.to_string(),
                    })
                    .await;
                continue;
            }
        };

        match msg {
            ClientMessage::Hello { auth_token, .. } => {
                if let Some(expected) = state.config.effective_auth_token() {
                    let provided = auth_token.as_deref().unwrap_or("");
                    if !constant_time_eq(expected, provided) {
                        let _ = out_tx
                            .send(ServerMessage::Error {
                                request_id: None,
                                code: "unauthorized".into(),
                                message: "invalid auth_token".into(),
                            })
                            .await;
                        continue;
                    }
                }
                authenticated = true;
                let _ = out_tx.send(state.ready()).await;
            }
            _ if !authenticated => {
                let _ = out_tx
                    .send(ServerMessage::Error {
                        request_id: None,
                        code: "unauthorized".into(),
                        message: "send hello with valid auth_token first".into(),
                    })
                    .await;
            }
            ClientMessage::ListEngines => {
                let _ = out_tx
                    .send(ServerMessage::Engines {
                        engines: state.engine_summaries(),
                    })
                    .await;
            }
            ClientMessage::Stop { request_id, .. } => {
                jobs.cancel(|job| request_id.is_none_or(|id| id == job.request_id));
            }
            ClientMessage::Analyze {
                request_id,
                tab_id,
                fen,
                history_uci,
                strategy,
                threads,
                hash_mb,
                max_movetime_ms,
                arena,
                clocks,
                continuous,
                use_book,
                use_syzygy,
                quality_enabled,
                last_move,
                learning_mode,
                ..
            } => {
                let st = state.clone();
                let pool = foreground.clone();
                jobs.spawn(&out_tx, request_id, tab_id, true, |job| async move {
                    if learning_mode {
                        let result = handle_learning_analyze(
                            &st,
                            &pool,
                            &job,
                            fen,
                            history_uci,
                            strategy,
                            threads,
                            hash_mb,
                            max_movetime_ms,
                            clocks,
                            continuous,
                        )
                        .await;
                        job.finish(result).await;
                    } else {
                        let quality = async {
                            if let (true, Some(last_move)) = (quality_enabled, last_move) {
                                if let Ok(message) = handle_grade_move(
                                    &st,
                                    &job,
                                    fen.clone(),
                                    last_move,
                                    history_uci.clone(),
                                    clocks.clone(),
                                    hash_mb,
                                    max_movetime_ms,
                                    false,
                                )
                                .await
                                {
                                    job.send(message).await;
                                }
                            }
                        };
                        let (analysis, _) = tokio::join!(
                            handle_analyze(
                                &st,
                                &pool,
                                &job,
                                fen.clone(),
                                &history_uci,
                                strategy,
                                threads,
                                hash_mb,
                                max_movetime_ms,
                                arena,
                                clocks.clone(),
                                continuous,
                                use_book,
                                use_syzygy,
                            ),
                            quality,
                        );
                        if let Err(err) = analysis {
                            error!(request_id, error = %err, "analyze failed");
                            job.send(ServerMessage::Error {
                                request_id: Some(request_id),
                                code: "analyze_error".into(),
                                message: err.to_string(),
                            })
                            .await;
                        }
                    }
                });
            }
            ClientMessage::Ponder {
                request_id,
                tab_id,
                fen,
                engine_id,
                clocks,
                premove_mode,
                threads,
                hash_mb,
                max_movetime_ms,
            } => {
                let pool = foreground.clone();
                jobs.spawn(&out_tx, request_id, tab_id, true, |job| async move {
                    if let Err(err) = handle_ponder(
                        pool,
                        &job,
                        fen,
                        engine_id,
                        clocks,
                        premove_mode,
                        threads,
                        hash_mb,
                        max_movetime_ms,
                    )
                    .await
                    {
                        warn!(request_id, error = %err, "ponder failed");
                    }
                });
            }
            ClientMessage::GradeMove {
                request_id,
                tab_id,
                fen,
                last_move,
                history_uci,
                clocks,
                hash_mb,
                max_movetime_ms,
            } => {
                let st = state.clone();
                jobs.spawn(&out_tx, request_id, tab_id, false, |job| async move {
                    let result = handle_grade_move(
                        &st,
                        &job,
                        fen,
                        last_move,
                        history_uci,
                        clocks,
                        hash_mb,
                        max_movetime_ms,
                        true,
                    )
                    .await;
                    job.finish(result).await;
                });
            }
            ClientMessage::PracticeEval {
                request_id,
                tab_id,
                fen,
                history_uci,
                origin_fen,
                multipv,
                max_movetime_ms,
                hash_mb,
            } => {
                let st = state.clone();
                jobs.spawn(&out_tx, request_id, tab_id, false, |job| async move {
                    let result = handle_practice_eval(
                        &st,
                        &job,
                        fen,
                        history_uci,
                        origin_fen,
                        multipv,
                        max_movetime_ms,
                        hash_mb,
                    )
                    .await;
                    job.finish(result).await;
                });
            }
        }
    }

    jobs.cancel(|_| true);
    writer.abort();
}

#[allow(clippy::too_many_arguments)]
async fn handle_analyze(
    state: &AppState,
    pool: &Mutex<EnginePool>,
    job: &Job,
    fen: String,
    history_uci: &[String],
    strategy: StrategySpec,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
    arena: Option<StrategySpec>,
    clocks: Option<ClockState>,
    continuous: bool,
    use_book: bool,
    use_syzygy: bool,
) -> Result<()> {
    let request_id = job.request_id;
    let primary_engine_id = strategy
        .requested_engine_id()
        .unwrap_or_else(|| strategy.default_engine_id());
    // Same-engine Arena splits threads between Primary and Arena slots.
    let same_engine_arena = match &arena {
        Some(a) if a.uses_engine() && strategy.uses_engine() => {
            let a_id = a
                .requested_engine_id()
                .unwrap_or_else(|| a.default_engine_id());
            primary_engine_id == a_id
        }
        _ => false,
    };

    validate_resources(same_engine_arena, threads, hash_mb, max_movetime_ms)?;
    let pos = parse_fen(&fen)?;
    if pos.legal_moves().is_empty() {
        return Ok(());
    }

    // Single legal move short-circuit (zero search overhead).
    let legal = pos.legal_moves();
    if legal.len() == 1 && arena.is_none() {
        let only_uci = move_to_uci(legal[0]);
        job.send(ServerMessage::Recommendation {
            request_id,
            role: EngineRole::Primary,
            engine_id: "shakmaty".into(),
            strategy: strategy.name().into(),
            uci_move: only_uci,
            score: None,
            source: RecommendationSource::Heuristic,
            book_candidates: None,
            top_pvs: None,
        })
        .await;
        return Ok(());
    }

    // Syzygy scores stalemate as a draw.
    if use_syzygy
        && primary_engine_id != "drawfish"
        && matches!(strategy, StrategySpec::Best { .. })
    {
        if let Some(ref syz) = state.syzygy {
            if let Ok(Some(hit)) = syz.probe(&pos) {
                job.send(ServerMessage::Recommendation {
                    request_id,
                    role: EngineRole::Primary,
                    engine_id: "syzygy".into(),
                    strategy: strategy.name().into(),
                    uci_move: hit.uci_move,
                    score: Some(hit.score),
                    source: RecommendationSource::Syzygy,
                    book_candidates: None,
                    top_pvs: None,
                })
                .await;
                return Ok(());
            }
        }
    }

    // Polyglot opening book hit (only for non-sabotage standard strategies).
    if use_book
        && history_uci.len() <= state.config.book.max_ply as usize
        && matches!(
            strategy,
            StrategySpec::Best { .. } | StrategySpec::HumanizedTopN { .. }
        )
    {
        if let Some(ref book) = state.book {
            if let Ok(Some(pick)) = book.probe(&pos) {
                job.send(ServerMessage::Recommendation {
                    request_id,
                    role: EngineRole::Primary,
                    engine_id: "polyglot".into(),
                    strategy: strategy.name().into(),
                    uci_move: pick.uci,
                    score: None,
                    source: RecommendationSource::Book,
                    book_candidates: Some(pick.candidates),
                    top_pvs: None,
                })
                .await;
                return Ok(());
            }
        }
    }

    let primary = run_strategy_slot(
        state,
        pool,
        job,
        SlotKey::Primary,
        EngineRole::Primary,
        &pos,
        strategy,
        clocks.as_ref(),
        continuous,
        same_engine_arena,
        threads,
        hash_mb,
        max_movetime_ms,
    );
    let arena_search = async {
        if let Some(strategy) = arena {
            if let Err(err) = run_strategy_slot(
                state,
                pool,
                job,
                SlotKey::Arena,
                EngineRole::Arena,
                &pos,
                strategy,
                clocks.as_ref(),
                continuous,
                same_engine_arena,
                threads,
                hash_mb,
                max_movetime_ms,
            )
            .await
            {
                job.send(ServerMessage::Error {
                    request_id: Some(request_id),
                    code: "arena_engine_error".into(),
                    message: err.to_string(),
                })
                .await;
            }
        }
    };
    let primary_search = async {
        if let Err(err) = primary.await {
            job.send(ServerMessage::Error {
                request_id: Some(request_id),
                code: "primary_engine_error".into(),
                message: err.to_string(),
            })
            .await;
        }
    };
    tokio::join!(primary_search, arena_search);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_strategy_slot(
    state: &AppState,
    pool: &Mutex<EnginePool>,
    job: &Job,
    slot: SlotKey,
    role: EngineRole,
    pos: &Chess,
    strategy: StrategySpec,
    clocks: Option<&ClockState>,
    continuous: bool,
    split_threads: bool,
    request_threads: Option<u16>,
    request_hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) -> Result<()> {
    let request_id = job.request_id;
    // Non-UCI local heuristic strategies.
    match strategy {
        StrategySpec::Cccp => {
            if let Some(mv) = cccp::pick_cccp_move(&pos) {
                job.send(ServerMessage::Recommendation {
                    request_id,
                    role,
                    engine_id: "cccp".into(),
                    strategy: "cccp".into(),
                    uci_move: mv,
                    score: None,
                    source: RecommendationSource::Heuristic,
                    book_candidates: None,
                    top_pvs: None,
                })
                .await;
            }
            return Ok(());
        }
        StrategySpec::Random => {
            if let Some(mv) = random::pick_random_move(&pos) {
                job.send(ServerMessage::Recommendation {
                    request_id,
                    role,
                    engine_id: "random".into(),
                    strategy: "random".into(),
                    uci_move: mv,
                    score: None,
                    source: RecommendationSource::Heuristic,
                    book_candidates: None,
                    top_pvs: None,
                })
                .await;
            }
            return Ok(());
        }
        _ => {}
    }

    let req_engine_id = strategy
        .requested_engine_id()
        .unwrap_or_else(|| strategy.default_engine_id())
        .to_string();

    let threads_override = if split_threads {
        let base = request_threads.unwrap_or_else(|| {
            state
                .config
                .find_engine(&req_engine_id)
                .map(|e| e.threads)
                .unwrap_or(2)
        });
        Some((base / 2).max(1))
    } else {
        request_threads
    };
    let hash_override = if split_threads {
        Some(
            (request_hash_mb.unwrap_or_else(|| {
                state
                    .config
                    .find_engine(&req_engine_id)
                    .map(|e| e.hash_mb)
                    .unwrap_or(256)
            }) / 2)
                .max(16),
        )
    } else {
        request_hash_mb
    };

    let Some((handle, engine_id)) = acquire_slot(
        pool,
        job,
        slot,
        &req_engine_id,
        threads_override,
        hash_override,
        false,
    )
    .await?
    else {
        return Ok(());
    };

    let (multipv, elo, mut go_cmd, mut hard_timeout) =
        build_go_command(pos, &strategy, clocks, continuous);
    if let Some(cap) = max_movetime_ms {
        hard_timeout = hard_timeout.min(Duration::from_millis(cap));
        go_cmd = cap_go_movetime(&go_cmd, cap);
    }

    let tx_info = job.tx.clone();
    let eid_info = engine_id.clone();
    let stream_job = job.clone();
    let outcome = run_managed_search(
        handle,
        normalized_fen(pos),
        multipv,
        elo,
        go_cmd,
        hard_timeout,
        job.cancelled.clone(),
        move |info| {
            if stream_job.is_cancelled() {
                return;
            }
            if let Some(score) = info.score {
                let _ = tx_info.try_send(ServerMessage::EngineInfo {
                    request_id,
                    role,
                    engine_id: eid_info.clone(),
                    depth: info.depth.unwrap_or(0),
                    multipv: info.multipv,
                    score,
                    nps: info.nps,
                    time_ms: info.time_ms,
                    is_bound: info.is_bound.then_some(true),
                    pv: info.pv,
                });
            }
        },
    )
    .await?;

    if job.is_cancelled() {
        return Ok(());
    }

    if let Some(outcome) = outcome {
        let sel = select_from_infos(pos, &strategy, &outcome.best_move, &outcome.infos)?;
        job.send(ServerMessage::Recommendation {
            request_id,
            role,
            engine_id,
            strategy: strategy.name().into(),
            uci_move: sel.uci_move,
            score: sel.score,
            source: RecommendationSource::Engine,
            book_candidates: None,
            top_pvs: if sel.top_pvs.is_empty() {
                None
            } else {
                Some(sel.top_pvs)
            },
        })
        .await;
    }

    Ok(())
}

fn find_immediate_mate_or_only_move(pos: &Chess, allow_mate_shortcut: bool) -> Option<String> {
    let legal = pos.legal_moves();
    if legal.len() == 1 {
        return Some(move_to_uci(legal[0]));
    }
    if !allow_mate_shortcut {
        return None;
    }
    for mv in legal {
        let mut next = pos.clone();
        next.play_unchecked(mv);
        if next.is_checkmate() {
            return Some(move_to_uci(mv));
        }
    }
    None
}

type VerdictKey = (String, bool, String);

struct MultiMovePonderStream {
    by_depth: BTreeMap<u16, BTreeMap<u16, ParsedInfo>>,
    last_evaluated_depth: u16,
    last_emitted: Option<VerdictKey>,
    ever_approved: bool,
}

#[allow(clippy::too_many_arguments)]
async fn handle_ponder(
    pool: Arc<Mutex<EnginePool>>,
    job: &Job,
    fen: String,
    engine_id: Option<String>,
    clocks: Option<ClockState>,
    premove_mode: PremoveMode,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) -> Result<()> {
    let request_id = job.request_id;
    validate_resources(false, threads, hash_mb, max_movetime_ms)?;
    let requested_engine_id = engine_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or("stockfish");
    let allow_mate_shortcut = requested_engine_id != "drawfish";
    let pos = parse_fen(&fen)?;
    let bullet_defense = bullet_defense_active(&pos, clocks.as_ref(), &premove_mode);
    let opp_legal = pos.legal_moves();
    if opp_legal.is_empty() {
        return Ok(());
    }

    // 1-legal-opponent-move fast-path
    if opp_legal.len() == 1 {
        let opp_move = opp_legal[0];
        let opp_expected = move_to_uci(opp_move);
        let mut after_opp = pos.clone();
        after_opp.play_unchecked(opp_move);

        if let Some(reply_move) = find_immediate_mate_or_only_move(&after_opp, allow_mate_shortcut)
        {
            let verdict = evaluate_premove(
                &pos,
                &opp_expected,
                &reply_move,
                None,
                None,
                clocks.as_ref(),
                &premove_mode,
            );
            job.send(ServerMessage::PremoveVerdict {
                request_id,
                opp_expected: verdict.opp_expected,
                reply_move: verdict.reply_move,
                approved: verdict.approved,
                reason: verdict.reason,
                mode: premove_mode,
            })
            .await;
            return Ok(());
        }

        let after_opp_fen = Fen::from_position(&after_opp, EnPassantMode::Legal).to_string();
        let Some((handle, engine_id)) = acquire_slot(
            &pool,
            job,
            SlotKey::Primary,
            requested_engine_id,
            threads,
            hash_mb,
            false,
        )
        .await?
        else {
            return Ok(());
        };

        let last_emitted: Arc<StdMutex<Option<VerdictKey>>> = Arc::new(StdMutex::new(None));
        let last_emitted_info = Arc::clone(&last_emitted);
        let tx_info = job.tx.clone();
        let eid_info = engine_id.clone();
        let stream_job = job.clone();
        let pos_info = pos.clone();
        let opp_expected_info = opp_expected.clone();
        let clocks_info = clocks.clone();
        let mode_info = premove_mode.clone();
        let min_depth = if bullet_defense {
            BULLET_PONDER_DEPTH
        } else {
            12
        };

        let outcome = run_managed_search(
            handle,
            after_opp_fen,
            1,
            None,
            cap_go_movetime("go movetime 250", max_movetime_ms.unwrap_or(1000)),
            Duration::from_millis(max_movetime_ms.unwrap_or(1000).min(1000)),
            job.cancelled.clone(),
            move |info| {
                if stream_job.is_cancelled() {
                    return;
                }
                if let Some(score) = info.score {
                    let _ = tx_info.try_send(ServerMessage::EngineInfo {
                        request_id,
                        role: EngineRole::Ponder,
                        engine_id: eid_info.clone(),
                        depth: info.depth.unwrap_or(0),
                        multipv: info.multipv,
                        score,
                        nps: info.nps,
                        time_ms: info.time_ms,
                        is_bound: info.is_bound.then_some(true),
                        pv: info.pv.clone(),
                    });

                    let ready = !info.is_bound
                        && (info.depth.unwrap_or(0) >= min_depth
                            || matches!(score, Score::Mate(_)));
                    if ready {
                        if let Some(reply_move) = info.pv.first() {
                            let verdict = evaluate_premove(
                                &pos_info,
                                &opp_expected_info,
                                reply_move,
                                Some(score.negate()),
                                None,
                                clocks_info.as_ref(),
                                &mode_info,
                            );
                            let key = (
                                verdict.reply_move.clone(),
                                verdict.approved,
                                verdict.reason.clone(),
                            );
                            let should_emit = {
                                let mut guard = last_emitted_info.lock().unwrap();
                                if guard.as_ref() != Some(&key) {
                                    *guard = Some(key);
                                    true
                                } else {
                                    false
                                }
                            };
                            if should_emit {
                                let _ = tx_info.try_send(ServerMessage::PremoveVerdict {
                                    request_id,
                                    opp_expected: verdict.opp_expected,
                                    reply_move: verdict.reply_move,
                                    approved: verdict.approved,
                                    reason: verdict.reason,
                                    mode: mode_info.clone(),
                                });
                            }
                        }
                    }
                }
            },
        )
        .await?;

        if job.is_cancelled() {
            return Ok(());
        }

        if let Some(outcome) = outcome {
            let (_, lines) = select_best_depth_lines(&outcome.infos, 1);
            let pvs = to_pv_summaries(&lines);
            let pv1 = pvs.first();
            let reply_move = if !outcome.best_move.is_empty() && outcome.best_move != "(none)" {
                outcome.best_move.clone()
            } else if let Some(m) = pv1.and_then(|p| p.pv.first()) {
                m.clone()
            } else {
                return Ok(());
            };
            let pv1_score = pv1.map(|p| p.score.negate());
            let verdict = evaluate_premove(
                &pos,
                &opp_expected,
                &reply_move,
                pv1_score,
                None,
                clocks.as_ref(),
                &premove_mode,
            );
            let key = (
                verdict.reply_move.clone(),
                verdict.approved,
                verdict.reason.clone(),
            );
            let should_emit = {
                let guard = last_emitted.lock().unwrap();
                guard.as_ref() != Some(&key)
            };
            if should_emit {
                job.send(ServerMessage::PremoveVerdict {
                    request_id,
                    opp_expected: verdict.opp_expected,
                    reply_move: verdict.reply_move,
                    approved: verdict.approved,
                    reason: verdict.reason,
                    mode: premove_mode,
                })
                .await;
            }
        }

        return Ok(());
    }

    // Multi-move early streaming verdict
    let Some((handle, engine_id)) = acquire_slot(
        &pool,
        job,
        SlotKey::Primary,
        requested_engine_id,
        threads,
        hash_mb,
        false,
    )
    .await?
    else {
        return Ok(());
    };

    let multipv = 2.min(opp_legal.len() as u16).max(1);
    let stream_state = Arc::new(StdMutex::new(MultiMovePonderStream {
        by_depth: BTreeMap::new(),
        last_evaluated_depth: 0,
        last_emitted: None,
        ever_approved: false,
    }));
    let stream_state_info = Arc::clone(&stream_state);
    let tx_info = job.tx.clone();
    let eid_info = engine_id.clone();
    let stream_job = job.clone();
    let pos_info = pos.clone();
    let clocks_info = clocks.clone();
    let mode_info = premove_mode.clone();

    let outcome = run_managed_search(
        handle,
        normalized_fen(&pos),
        multipv,
        None,
        cap_go_movetime("go movetime 500", max_movetime_ms.unwrap_or(1500)),
        Duration::from_millis(max_movetime_ms.unwrap_or(1500).min(1500)),
        job.cancelled.clone(),
        move |info| {
            if stream_job.is_cancelled() {
                return;
            }
            if let Some(score) = info.score {
                let _ = tx_info.try_send(ServerMessage::EngineInfo {
                    request_id,
                    role: EngineRole::Ponder,
                    engine_id: eid_info.clone(),
                    depth: info.depth.unwrap_or(0),
                    multipv: info.multipv,
                    score,
                    nps: info.nps,
                    time_ms: info.time_ms,
                    is_bound: info.is_bound.then_some(true),
                    pv: info.pv.clone(),
                });

                if !info.is_bound && !info.pv.is_empty() {
                    if let Some(depth) = info.depth {
                        let early_msg = {
                            let mut guard = stream_state_info.lock().unwrap();
                            guard
                                .by_depth
                                .entry(depth)
                                .or_default()
                                .insert(info.multipv, info);

                            let mut out = None;
                            if depth >= guard.last_evaluated_depth {
                                if let Some(entry) = guard.by_depth.get(&depth) {
                                    if entry.len() >= multipv as usize {
                                        let mut iter = entry.values();
                                        if let Some(pv1) = iter.next() {
                                            if let Some(pv1_score) = pv1.score {
                                                let min_depth =
                                                    if matches!(pv1_score, Score::Mate(_)) {
                                                        6
                                                    } else {
                                                        10
                                                    };
                                                let pv2 = iter.next();
                                                let verdict = evaluate_shared_reply(
                                                    &pos_info,
                                                    pv1,
                                                    pv2,
                                                    bullet_defense,
                                                )
                                                .or_else(|| {
                                                    let [opp_expected, reply_move, ..] =
                                                        pv1.pv.as_slice()
                                                    else {
                                                        return None;
                                                    };
                                                    (depth >= min_depth).then(|| {
                                                        evaluate_premove(
                                                            &pos_info,
                                                            opp_expected,
                                                            reply_move,
                                                            Some(pv1_score),
                                                            pv2.and_then(|line| line.score),
                                                            clocks_info.as_ref(),
                                                            &mode_info,
                                                        )
                                                    })
                                                });
                                                if let Some(verdict) = verdict {
                                                    guard.last_evaluated_depth = depth;
                                                    if verdict.approved || guard.ever_approved {
                                                        let key = (
                                                            verdict.reply_move.clone(),
                                                            verdict.approved,
                                                            verdict.reason.clone(),
                                                        );
                                                        if guard.last_emitted.as_ref() != Some(&key)
                                                        {
                                                            guard.last_emitted = Some(key);
                                                            if verdict.approved {
                                                                guard.ever_approved = true;
                                                            }
                                                            out = Some(
                                                                ServerMessage::PremoveVerdict {
                                                                    request_id,
                                                                    opp_expected: verdict
                                                                        .opp_expected,
                                                                    reply_move: verdict.reply_move,
                                                                    approved: verdict.approved,
                                                                    reason: verdict.reason,
                                                                    mode: mode_info.clone(),
                                                                },
                                                            );
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            out
                        };
                        if let Some(msg) = early_msg {
                            let _ = tx_info.try_send(msg);
                        }
                    }
                }
            }
        },
    )
    .await?;

    if job.is_cancelled() {
        return Ok(());
    }

    if let Some(outcome) = outcome {
        let (_, lines) = select_best_depth_lines(&outcome.infos, multipv as usize);
        let pvs = to_pv_summaries(&lines);
        let Some(pv1) = pvs.first() else {
            return Ok(());
        };
        let Some(opp_expected) = pv1.pv.first() else {
            return Ok(());
        };
        let reply_move = if let Some(reply) = pv1.pv.get(1) {
            reply.clone()
        } else {
            let Ok(opp_move) = parse_uci_move(&pos, opp_expected) else {
                return Ok(());
            };
            let mut after_opp = pos.clone();
            after_opp.play_unchecked(opp_move);
            let Some(reply) = find_immediate_mate_or_only_move(&after_opp, allow_mate_shortcut)
            else {
                return Ok(());
            };
            reply
        };
        let shared_reply = lines
            .first()
            .and_then(|line| evaluate_shared_reply(&pos, line, lines.get(1), bullet_defense));
        let verdict = shared_reply.unwrap_or_else(|| {
            evaluate_premove(
                &pos,
                opp_expected,
                &reply_move,
                Some(pv1.score),
                pvs.get(1).map(|p| p.score),
                clocks.as_ref(),
                &premove_mode,
            )
        });
        let key = (
            verdict.reply_move.clone(),
            verdict.approved,
            verdict.reason.clone(),
        );
        let should_emit = {
            let guard = stream_state.lock().unwrap();
            guard.last_emitted.as_ref() != Some(&key)
        };
        if should_emit {
            job.send(ServerMessage::PremoveVerdict {
                request_id,
                opp_expected: verdict.opp_expected,
                reply_move: verdict.reply_move,
                approved: verdict.approved,
                reason: verdict.reason,
                mode: premove_mode,
            })
            .await;
        }
    }

    Ok(())
}

type JobFailure = (JobStatusKind, &'static str);
type JobResult<T = ServerMessage> = std::result::Result<T, JobFailure>;

const CANCELLED: JobFailure = (JobStatusKind::Cancelled, "cancelled");
const STOCKFISH_UNAVAILABLE: JobFailure = (JobStatusKind::Unavailable, "stockfish_unavailable");
const INCOMPLETE_EVAL: JobFailure = (JobStatusKind::Unavailable, "incomplete_evaluation");
const INVALID_RESOURCES: JobFailure = (JobStatusKind::Skipped, "invalid_resources");
const INVALID_FEN: JobFailure = (JobStatusKind::Skipped, "invalid_fen");
const TERMINAL_POSITION: JobFailure = (JobStatusKind::Skipped, "terminal_position");

fn normalized_fen(pos: &Chess) -> String {
    Fen::from_position(pos, EnPassantMode::Legal).to_string()
}

fn stockfish_available(state: &AppState) -> JobResult<()> {
    state
        .config
        .find_engine(STOCKFISH)
        .filter(|entry| entry.path.is_file())
        .map(|_| ())
        .ok_or(STOCKFISH_UNAVAILABLE)
}

/// Reconstruct a UCI position with repetition history when the history can
/// be replayed from the supplied origin or the standard starting position.
fn search_root(pos: &Chess, history: &[String], origin: Option<&str>) -> JobResult<String> {
    if history.len() > 1024 {
        return Err((JobStatusKind::Skipped, "history_too_long"));
    }
    let mut replay = origin
        .map(parse_fen)
        .transpose()
        .map_err(|_| INVALID_FEN)?
        .unwrap_or_default();
    let initial_fen = normalized_fen(&replay);
    let mut moves = Vec::with_capacity(history.len());
    for uci in history {
        let Ok(mv) = parse_uci_move(&replay, uci) else {
            break;
        };
        replay.play_unchecked(mv);
        moves.push(move_to_uci(mv));
    }
    let fen = normalized_fen(pos);
    if moves.len() == history.len() && normalized_fen(&replay) == fen {
        if moves.is_empty() {
            Ok(fen)
        } else {
            Ok(format!("{initial_fen} moves {}", moves.join(" ")))
        }
    } else if origin.is_some() {
        Err((JobStatusKind::Skipped, "history_mismatch"))
    } else {
        // Positions from games started at a custom FEN may have no origin.
        Ok(fen)
    }
}

#[allow(clippy::too_many_arguments)]
async fn acquire_slot(
    pool: &Mutex<EnginePool>,
    job: &Job,
    slot: SlotKey,
    engine_id: &str,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    full_strength: bool,
) -> Result<Option<(Arc<Mutex<ManagedSlot>>, String)>> {
    let mut cancelled = job.cancelled.clone();
    tokio::select! {
        biased;
        _ = cancelled.wait_for(|value| *value) => Ok(None),
        result = async {
            pool.lock().await.ensure_slot(slot, engine_id, threads, hash_mb, full_strength).await
        } => result.map(Some),
    }
}

async fn lease_quality<'a>(
    state: &'a AppState,
    job: &Job,
) -> JobResult<tokio::sync::MutexGuard<'a, ()>> {
    let mut cancelled = job.cancelled.clone();
    tokio::select! {
        biased;
        _ = cancelled.wait_for(|value| *value) => Err(CANCELLED),
        guard = state.quality_search.lock() => Ok(guard),
    }
}

#[allow(clippy::too_many_arguments)]
async fn search_stockfish(
    pool: &Mutex<EnginePool>,
    slot: SlotKey,
    job: &Job,
    pos: &Chess,
    root: String,
    multipv: u16,
    go_cmd: String,
    timeout: Duration,
    threads: Option<u16>,
    hash_mb: Option<u32>,
) -> JobResult<(u16, Vec<PvSummary>)> {
    let (handle, engine_id) = acquire_slot(pool, job, slot, STOCKFISH, threads, hash_mb, true)
        .await
        .map_err(|_| STOCKFISH_UNAVAILABLE)?
        .ok_or(CANCELLED)?;
    if engine_id != STOCKFISH {
        return Err(STOCKFISH_UNAVAILABLE);
    }
    let outcome = run_managed_search(
        handle,
        root,
        multipv,
        None,
        go_cmd,
        timeout,
        job.cancelled.clone(),
        |_| {},
    )
    .await
    .map_err(|_| STOCKFISH_UNAVAILABLE)?;
    if job.is_cancelled() {
        return Err(CANCELLED);
    }
    outcome
        .and_then(|outcome| select_exact_depth_lines(pos, &outcome.infos, multipv))
        .ok_or(INCOMPLETE_EVAL)
}

async fn probe_metadata(
    state: &AppState,
    pos: Chess,
    include_book: bool,
) -> (BookStatus, Option<EndgameTbInfo>) {
    let book = state.book.clone().filter(|_| include_book);
    let syzygy = state.syzygy.clone();
    if book.is_none() && syzygy.is_none() {
        return (BookStatus::Unknown, None);
    }
    tokio::task::spawn_blocking(move || {
        let status = match book.and_then(|book| book.try_has_legal_entry(&pos).ok()) {
            Some(true) => BookStatus::Hit,
            Some(false) => BookStatus::Miss,
            None => BookStatus::Unknown,
        };
        (status, syzygy.and_then(|syzygy| syzygy.probe_wdl(&pos)))
    })
    .await
    .unwrap_or((BookStatus::Unknown, None))
}

impl CachedEval {
    fn from_pvs(lines: &[PvSummary], legal_moves: usize) -> Self {
        let best = &lines[0];
        Self {
            best_uci: best.pv.first().cloned(),
            pv1_score: best.score,
            pv2_score: lines.get(1).map(|pv| pv.score),
            depth: best.depth,
            complete: lines.len() >= legal_moves.min(2),
        }
    }
}

async fn cache_eval(state: &AppState, job: &Job, key: EvalKey, eval: CachedEval) {
    let mut cache = state.eval_cache.lock().await;
    if !job.is_cancelled() {
        cache.insert(key, eval);
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_learning_analyze(
    state: &AppState,
    pool: &Mutex<EnginePool>,
    job: &Job,
    fen: String,
    history: Vec<String>,
    requested_strategy: StrategySpec,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
    clocks: Option<ClockState>,
    continuous: bool,
) -> JobResult {
    validate_resources(false, threads, hash_mb, max_movetime_ms).map_err(|_| INVALID_RESOURCES)?;
    let pos = parse_fen(&fen).map_err(|_| INVALID_FEN)?;
    let root = search_root(&pos, &history, None)?;
    let (book_status, tb) = probe_metadata(state, pos.clone(), true).await;
    job.send(ServerMessage::LearningMeta {
        request_id: job.request_id,
        tab_id: Some(job.tab_id),
        fen,
        book_status,
        tb,
        opponent_threat_uci: None,
        opponent_threat_cp: None,
    })
    .await;
    if pos.is_game_over() {
        return Err(TERMINAL_POSITION);
    }
    stockfish_available(state)?;

    let mut limits = requested_strategy
        .limits()
        .cloned()
        .unwrap_or(SearchLimits {
            depth: None,
            movetime_ms: None,
            multipv: None,
        });
    limits.movetime_ms = limits.movetime_ms.map(|value| value.min(60_000));
    let legal_moves = pos.legal_moves().len();
    let multipv = limits.multipv.unwrap_or(2).max(2).min(legal_moves as u16);
    limits.multipv = Some(multipv);
    let strategy = StrategySpec::Best {
        engine_id: Some(STOCKFISH.into()),
        limits: Some(limits),
    };
    let (_, _, mut go_cmd, mut timeout) =
        build_go_command(&pos, &strategy, clocks.as_ref(), continuous);
    if let Some(cap) = max_movetime_ms {
        timeout = timeout.min(Duration::from_millis(cap));
        go_cmd = cap_go_movetime(&go_cmd, cap);
    }

    let (_, lines) = search_stockfish(
        pool,
        SlotKey::Primary,
        job,
        &pos,
        root,
        multipv,
        go_cmd,
        timeout,
        threads,
        hash_mb,
    )
    .await?;
    cache_eval(
        state,
        job,
        EvalKey::stockfish(&pos, &history, None),
        CachedEval::from_pvs(&lines, legal_moves),
    )
    .await;
    for line in &lines {
        job.send(ServerMessage::EngineInfo {
            request_id: job.request_id,
            role: EngineRole::Primary,
            engine_id: STOCKFISH.into(),
            depth: line.depth,
            multipv: line.multipv,
            score: line.score,
            nps: None,
            time_ms: None,
            pv: line.pv.clone(),
            is_bound: Some(false),
        })
        .await;
    }
    Ok(ServerMessage::Recommendation {
        request_id: job.request_id,
        role: EngineRole::Primary,
        engine_id: STOCKFISH.into(),
        strategy: "best".into(),
        uci_move: lines[0].pv[0].clone(),
        score: Some(lines[0].score),
        source: RecommendationSource::Engine,
        book_candidates: None,
        top_pvs: Some(lines),
    })
}

#[allow(clippy::too_many_arguments)]
async fn grade_eval(
    state: &AppState,
    job: &Job,
    pos: &Chess,
    history: &[String],
    multipv: u16,
    hash_mb: Option<u32>,
    max_movetime_ms: u64,
) -> JobResult<CachedEval> {
    if job.is_cancelled() {
        return Err(CANCELLED);
    }
    if pos.is_game_over() {
        return Ok(CachedEval {
            best_uci: None,
            pv1_score: if pos.is_checkmate() {
                Score::Mate(0)
            } else {
                Score::Cp(0)
            },
            pv2_score: None,
            depth: 0,
            complete: true,
        });
    }
    let root = search_root(pos, history, None)?;
    let key = EvalKey::stockfish(pos, history, None);
    if let Some(eval) = state.eval_cache.lock().await.get(&key) {
        if eval.complete || multipv == 1 {
            return Ok(eval);
        }
    }
    let legal_moves = pos.legal_moves().len();
    let (_, lines) = search_stockfish(
        &state.pool,
        SlotKey::Quality,
        job,
        pos,
        root,
        multipv.min(legal_moves as u16),
        format!("go depth 12 movetime {}", max_movetime_ms.min(200)),
        Duration::from_millis(max_movetime_ms.min(1200)),
        Some(1),
        hash_mb,
    )
    .await?;
    let eval = CachedEval::from_pvs(&lines, legal_moves);
    cache_eval(state, job, key, eval.clone()).await;
    Ok(eval)
}

#[allow(clippy::too_many_arguments)]
async fn handle_grade_move(
    state: &AppState,
    job: &Job,
    fen: String,
    last_move: LastMoveInfo,
    history: Vec<String>,
    clocks: Option<ClockState>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
    correlated: bool,
) -> JobResult {
    validate_resources(false, None, hash_mb, max_movetime_ms).map_err(|_| INVALID_RESOURCES)?;
    let before = parse_fen(&last_move.prev_fen).map_err(|_| INVALID_FEN)?;
    let after = parse_fen(&fen).map_err(|_| INVALID_FEN)?;
    let played = parse_uci_move(&before, &last_move.played_uci)
        .map_err(|_| (JobStatusKind::Skipped, "invalid_move"))?;
    let mut replay = before.clone();
    replay.play_unchecked(played);
    if normalized_fen(&replay) != normalized_fen(&after) {
        return Err((JobStatusKind::Skipped, "position_mismatch"));
    }
    if clocks.is_some_and(|c| c.wtime_ms.min(c.btime_ms) < 30_000) {
        return Err((JobStatusKind::Skipped, "low_clock"));
    }
    stockfish_available(state)?;

    let played_uci = move_to_uci(played);
    let history_before = match history.split_last() {
        Some((last, rest)) if last == &played_uci => rest,
        _ => &[],
    };
    let _lease = lease_quality(state, job).await?;
    let budget = max_movetime_ms.unwrap_or(1200);
    let eval_before = grade_eval(state, job, &before, history_before, 2, hash_mb, budget).await?;
    let eval_after = grade_eval(state, job, &after, &history, 1, hash_mb, budget).await?;
    let mover_score = if after.is_checkmate() {
        Score::Mate(1)
    } else {
        eval_after.pv1_score.negate()
    };
    let result = classify_move(
        &before,
        &played_uci,
        eval_before.best_uci.as_deref(),
        eval_before.pv1_score,
        eval_before.pv2_score,
        mover_score,
    );
    Ok(ServerMessage::MoveQuality {
        ply_fen: fen,
        played_uci: last_move.played_uci,
        classification: result.classification,
        win_prob_loss: result.win_prob_loss,
        best_uci: result.best_uci,
        request_id: correlated.then_some(job.request_id),
        tab_id: correlated.then_some(job.tab_id),
        prev_fen: correlated.then_some(last_move.prev_fen),
        eval_before: correlated.then_some(eval_before.pv1_score),
        second_before: eval_before.pv2_score.filter(|_| correlated),
        eval_after: correlated.then_some(eval_after.pv1_score),
        depth_before: correlated.then_some(eval_before.depth),
        depth_after: correlated.then_some(eval_after.depth),
        engine_id: correlated.then(|| STOCKFISH.into()),
    })
}

#[allow(clippy::too_many_arguments)]
async fn handle_practice_eval(
    state: &AppState,
    job: &Job,
    fen: String,
    history: Vec<String>,
    origin_fen: Option<String>,
    multipv: u16,
    max_movetime_ms: u64,
    hash_mb: Option<u32>,
) -> JobResult {
    validate_resources(false, None, hash_mb, Some(max_movetime_ms))
        .map_err(|_| INVALID_RESOURCES)?;
    let pos = parse_fen(&fen).map_err(|_| INVALID_FEN)?;
    let root = search_root(&pos, &history, origin_fen.as_deref())?;
    if pos.is_game_over() {
        return Err(TERMINAL_POSITION);
    }
    stockfish_available(state)?;
    let legal_moves = pos.legal_moves().len();
    let multipv = multipv.clamp(1, legal_moves.min(5) as u16);
    let lease = lease_quality(state, job).await?;
    let (depth, lines) = search_stockfish(
        &state.pool,
        SlotKey::Quality,
        job,
        &pos,
        root,
        multipv,
        format!("go movetime {max_movetime_ms}"),
        Duration::from_millis(max_movetime_ms),
        Some(1),
        hash_mb,
    )
    .await?;
    cache_eval(
        state,
        job,
        EvalKey::stockfish(&pos, &history, origin_fen.as_deref()),
        CachedEval::from_pvs(&lines, legal_moves),
    )
    .await;
    drop(lease);
    let (_, tb) = probe_metadata(state, pos, false).await;

    Ok(ServerMessage::PracticeResult {
        request_id: job.request_id,
        tab_id: Some(job.tab_id),
        fen,
        engine_id: STOCKFISH.into(),
        depth,
        lines,
        tb,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_keeps_complete_pairs_and_evicts_least_recently_used_entries() {
        let pos = Chess::default();
        let key_for = |index: usize| EvalKey::stockfish(&pos, &[index.to_string()], None);
        let eval = CachedEval {
            best_uci: Some("e2e4".into()),
            pv1_score: Score::Cp(40),
            pv2_score: Some(Score::Cp(20)),
            depth: 15,
            complete: true,
        };
        let mut cache = EvalCache::default();
        for index in 0..CACHE_CAPACITY {
            cache.insert(key_for(index), eval.clone());
        }
        cache.insert(
            key_for(0),
            CachedEval {
                depth: 30,
                complete: false,
                pv2_score: None,
                ..eval.clone()
            },
        );
        cache.insert(key_for(CACHE_CAPACITY), eval);
        assert_eq!(cache.entries.len(), CACHE_CAPACITY);
        let kept = cache.get(&key_for(0)).unwrap();
        assert_eq!((kept.depth, kept.pv2_score), (15, Some(Score::Cp(20))));
        assert!(cache.get(&key_for(1)).is_none());
    }

    #[test]
    fn search_uses_validated_history_and_does_not_forward_raw_tokens() {
        let start = Chess::default();
        let mut after = start.clone();
        after.play_unchecked(parse_uci_move(&start, "e2e4").unwrap());
        assert_eq!(
            search_root(&after, &["e2e4".into()], None).unwrap(),
            format!("{} moves e2e4", normalized_fen(&start)),
        );
        assert_eq!(
            search_root(&after, &["e2e4\ngo infinite".into()], None).unwrap(),
            normalized_fen(&after),
        );
        assert_eq!(
            search_root(&after, &["d2d4".into()], Some(&normalized_fen(&start))),
            Err((JobStatusKind::Skipped, "history_mismatch")),
        );
    }
}
