//! Axum WebSocket server bound to `127.0.0.1:<port>`.
//!
//! Security hardening:
//! - Rejects web origins (including `https://www.chess.com`) with 403 Forbidden.
//! - Allows only `chrome-extension://`, `moz-extension://`, or absent Origin (CLI/tests).
//! - Optional `auth_token` checked on `Hello`.
//! - `engines.toml` is strictly read-only from WebSocket.

use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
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
use tokio::sync::{Mutex, mpsc};
use tracing::{error, info, warn};

use crate::book::PolyglotBook;
use crate::config::BridgeConfig;
use crate::premove::{
    BULLET_PONDER_DEPTH, bullet_defense_active, evaluate_premove, evaluate_shared_reply,
};
use crate::protocol::{
    ClientMessage, ClockState, EngineRole, EngineSummary, LastMoveInfo, PROTOCOL_VERSION,
    PremoveMode, RecommendationSource, Score, ServerMessage, StrategySpec,
};
use crate::quality::classify_move;
use crate::strategy::{
    build_go_command, cccp, move_to_uci, parse_fen, parse_uci_move, random,
    select_best_depth_lines, select_from_infos, to_pv_summaries,
};
use crate::syzygy::SyzygyProber;
use crate::uci::codec::ParsedInfo;
use crate::uci::pool::{EnginePool, SlotKey, run_managed_search};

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
        let mut parts = line.split_whitespace();
        (parts.next()? == "MemTotal:").then(|| parts.next()?.parse::<u64>().ok())?
    })??;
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
        assert_eq!(cap_go_movetime("go depth 30", 250), "go depth 30 movetime 250");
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
    pub active_request_id: Arc<AtomicU64>,
    pub active_ponder_id: Arc<AtomicU64>,
    pub eval_cache: Arc<Mutex<HashMap<String, CachedEval>>>,
}

#[derive(Clone)]
pub struct CachedEval {
    pub best_uci: Option<String>,
    pub pv1_score: Score,
    pub pv2_score: Option<Score>,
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
            active_request_id: Arc::new(AtomicU64::new(0)),
            active_ponder_id: Arc::new(AtomicU64::new(0)),
            eval_cache: Arc::new(Mutex::new(HashMap::new())),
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

    let requires_auth = state.config.effective_auth_token().is_some();
    let mut authenticated = !requires_auth;

    if authenticated {
        let _ = out_tx
            .send(ServerMessage::Ready {
                protocol_version: PROTOCOL_VERSION,
                engines: state.engine_summaries(),
                has_book: state.book.is_some(),
                has_syzygy: state.syzygy.is_some(),
            })
            .await;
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
                let _ = out_tx
                    .send(ServerMessage::Ready {
                        protocol_version: PROTOCOL_VERSION,
                        engines: state.engine_summaries(),
                        has_book: state.book.is_some(),
                        has_syzygy: state.syzygy.is_some(),
                    })
                    .await;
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
            ClientMessage::Stop { .. } => {
                state.active_request_id.fetch_add(1, Ordering::SeqCst);
                state.active_ponder_id.fetch_add(1, Ordering::SeqCst);
                state.pool.lock().await.cancel_all().await;
            }
            ClientMessage::Analyze {
                request_id,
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
                ..
            } => {
                state.active_request_id.store(request_id, Ordering::SeqCst);
                state.active_ponder_id.fetch_add(1, Ordering::SeqCst);

                let st = state.clone();
                let tx = out_tx.clone();
                tokio::spawn(async move {
                    if let Err(err) = handle_analyze(
                        st,
                        tx.clone(),
                        request_id,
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
                    )
                    .await
                    {
                        error!(request_id, error = %err, "analyze failed");
                        let _ = tx
                            .send(ServerMessage::Error {
                                request_id: Some(request_id),
                                code: "analyze_error".into(),
                                message: err.to_string(),
                            })
                            .await;
                    }
                });
            }
            ClientMessage::Ponder {
                request_id,
                fen,
                clocks,
                premove_mode,
                threads,
                hash_mb,
                max_movetime_ms,
                ..
            } => {
                state.active_ponder_id.store(request_id, Ordering::SeqCst);
                let st = state.clone();
                let tx = out_tx.clone();
                tokio::spawn(async move {
                    if let Err(err) =
                        handle_ponder(
                            st, tx.clone(), request_id, fen, clocks, premove_mode,
                            threads, hash_mb, max_movetime_ms,
                        ).await
                    {
                        warn!(request_id, error = %err, "ponder failed");
                    }
                });
            }
        }
    }

    state.pool.lock().await.cancel_all().await;
    drop(out_tx);
    let _ = writer.await;
}

#[allow(clippy::too_many_arguments)]
async fn handle_analyze(
    state: AppState,
    tx: mpsc::Sender<ServerMessage>,
    request_id: u64,
    fen: String,
    history_uci: Vec<String>,
    strategy: StrategySpec,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
    arena: Option<StrategySpec>,
    clocks: Option<ClockState>,
    continuous: bool,
    use_book: bool,
    use_syzygy: bool,
    quality_enabled: bool,
    last_move: Option<LastMoveInfo>,
) -> Result<()> {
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

    validate_resources(
        same_engine_arena,
        threads,
        hash_mb,
        max_movetime_ms,
    )?;
    let pos = parse_fen(&fen)?;
    if pos.legal_moves().is_empty() {
        return Ok(());
    }

    // Optional live move quality check for the move that produced `fen`.
    if quality_enabled {
        if let Some(lm) = last_move {
            let st_q = state.clone();
            let tx_q = tx.clone();
            let fen_q = fen.clone();
            let clocks_q = clocks.clone();
            tokio::spawn(async move {
                run_quality_check(st_q, tx_q, fen_q, lm, clocks_q, hash_mb, max_movetime_ms).await;
            });
        }
    }

    // Single legal move short-circuit (zero search overhead).
    let legal = pos.legal_moves();
    if legal.len() == 1 && arena.is_none() {
        let only_uci = move_to_uci(legal[0]);
        let _ = tx
            .send(ServerMessage::Recommendation {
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
                let _ = tx
                    .send(ServerMessage::Recommendation {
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
                let _ = tx
                    .send(ServerMessage::Recommendation {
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

    // Spawn Primary and Arena independently so Primary never waits for Arena.
    let st_p = state.clone();
    let tx_p = tx.clone();
    let fen_p = fen.clone();
    let pos_p = pos.clone();
    let clocks_p = clocks.clone();
    tokio::spawn(async move {
        if let Err(err) = run_strategy_slot(
            st_p,
            tx_p.clone(),
            SlotKey::Primary,
            EngineRole::Primary,
            request_id,
            fen_p,
            pos_p,
            strategy,
            clocks_p,
            continuous,
            same_engine_arena,
            threads,
            hash_mb,
            max_movetime_ms,
        )
        .await
        {
            let _ = tx_p
                .send(ServerMessage::Error {
                    request_id: Some(request_id),
                    code: "primary_engine_error".into(),
                    message: err.to_string(),
                })
                .await;
        }
    });

    if let Some(arena_spec) = arena {
        let st_a = state.clone();
        let tx_a = tx.clone();
        let fen_a = fen;
        let pos_a = pos;
        tokio::spawn(async move {
            if let Err(err) = run_strategy_slot(
                st_a,
                tx_a.clone(),
                SlotKey::Arena,
                EngineRole::Arena,
                request_id,
                fen_a,
                pos_a,
                arena_spec,
                clocks,
                continuous,
                same_engine_arena,
                threads,
                hash_mb,
                max_movetime_ms,
            )
            .await
            {
                let _ = tx_a
                    .send(ServerMessage::Error {
                        request_id: Some(request_id),
                        code: "arena_engine_error".into(),
                        message: err.to_string(),
                    })
                    .await;
            }
        });
    } else {
        state.pool.lock().await.cancel_slot(&SlotKey::Arena).await;
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_strategy_slot(
    state: AppState,
    tx: mpsc::Sender<ServerMessage>,
    slot: SlotKey,
    role: EngineRole,
    request_id: u64,
    fen: String,
    pos: shakmaty::Chess,
    strategy: StrategySpec,
    clocks: Option<ClockState>,
    continuous: bool,
    split_threads: bool,
    request_threads: Option<u16>,
    request_hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) -> Result<()> {
    // Non-UCI local heuristic strategies.
    match strategy {
        StrategySpec::Cccp => {
            if let Some(mv) = cccp::pick_cccp_move(&pos) {
                let _ = tx
                    .send(ServerMessage::Recommendation {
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
                let _ = tx
                    .send(ServerMessage::Recommendation {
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

    let (handle, engine_id, cancel_rx) = state
        .pool
        .lock()
        .await
        .ensure_slot(slot, &req_engine_id, threads_override, hash_override)
        .await?;

    let (multipv, elo, mut go_cmd, mut hard_timeout) =
        build_go_command(&pos, &strategy, clocks.as_ref(), continuous);
    if let Some(cap) = max_movetime_ms {
        hard_timeout = hard_timeout.min(Duration::from_millis(cap));
        go_cmd = cap_go_movetime(&go_cmd, cap);
    }

    let tx_info = tx.clone();
    let eid_info = engine_id.clone();
    let active_req = Arc::clone(&state.active_request_id);
    let outcome = run_managed_search(
        handle,
        fen.clone(),
        multipv,
        elo,
        go_cmd,
        hard_timeout,
        cancel_rx,
        move |info| {
            if active_req.load(Ordering::SeqCst) != request_id {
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
                    pv: info.pv,
                });
            }
        },
    )
    .await?;

    if state.active_request_id.load(Ordering::SeqCst) != request_id {
        return Ok(());
    }

    if let Some(outcome) = outcome {
        // Cache standard Stockfish evals for reuse in Move Quality classification.
        if role == EngineRole::Primary && engine_id == "stockfish" {
            let (_, lines) = select_best_depth_lines(&outcome.infos, 2);
            let mut sorted = lines;
            sorted.sort_by_key(|l| l.multipv);
            if let Some(pv1) = sorted.first().and_then(|l| l.score) {
                let best_uci = sorted.first().and_then(|l| l.pv.first()).cloned();
                let pv2_score = sorted.get(1).and_then(|l| l.score);
                state.eval_cache.lock().await.insert(
                    fen,
                    CachedEval {
                        best_uci,
                        pv1_score: pv1,
                        pv2_score,
                    },
                );
            }
        }

        let sel = select_from_infos(&pos, &strategy, &outcome.best_move, &outcome.infos)?;
        let _ = tx
            .send(ServerMessage::Recommendation {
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

fn find_immediate_mate_or_only_move(pos: &Chess) -> Option<String> {
    let legal = pos.legal_moves();
    if legal.len() == 1 {
        return Some(move_to_uci(legal[0]));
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

async fn handle_ponder(
    state: AppState,
    tx: mpsc::Sender<ServerMessage>,
    request_id: u64,
    fen: String,
    clocks: Option<ClockState>,
    premove_mode: PremoveMode,
    threads: Option<u16>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) -> Result<()> {
    validate_resources(false, threads, hash_mb, max_movetime_ms)?;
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

        if let Some(reply_move) = find_immediate_mate_or_only_move(&after_opp) {
            let verdict = evaluate_premove(
                &pos,
                &opp_expected,
                &reply_move,
                None,
                None,
                clocks.as_ref(),
                &premove_mode,
            );
            let _ = tx
                .send(ServerMessage::PremoveVerdict {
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
        let (handle, engine_id, cancel_rx) = state
            .pool
            .lock()
            .await
            .ensure_slot(SlotKey::Primary, "stockfish", threads, hash_mb)
            .await?;

        let last_emitted: Arc<StdMutex<Option<VerdictKey>>> = Arc::new(StdMutex::new(None));
        let last_emitted_info = Arc::clone(&last_emitted);
        let tx_info = tx.clone();
        let eid_info = engine_id.clone();
        let active_ponder = Arc::clone(&state.active_ponder_id);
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
            cancel_rx,
            move |info| {
                if active_ponder.load(Ordering::SeqCst) != request_id {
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

        if state.active_ponder_id.load(Ordering::SeqCst) != request_id {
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
                let _ = tx
                    .send(ServerMessage::PremoveVerdict {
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
    let (handle, engine_id, cancel_rx) = state
        .pool
        .lock()
        .await
        .ensure_slot(SlotKey::Primary, "stockfish", threads, hash_mb)
        .await?;

    let multipv = 2.min(opp_legal.len() as u16).max(1);
    let stream_state = Arc::new(StdMutex::new(MultiMovePonderStream {
        by_depth: BTreeMap::new(),
        last_evaluated_depth: 0,
        last_emitted: None,
        ever_approved: false,
    }));
    let stream_state_info = Arc::clone(&stream_state);
    let tx_info = tx.clone();
    let eid_info = engine_id.clone();
    let active_ponder = Arc::clone(&state.active_ponder_id);
    let pos_info = pos.clone();
    let clocks_info = clocks.clone();
    let mode_info = premove_mode.clone();

    let outcome = run_managed_search(
        handle,
        fen,
        multipv,
        None,
        cap_go_movetime("go movetime 500", max_movetime_ms.unwrap_or(1500)),
        Duration::from_millis(max_movetime_ms.unwrap_or(1500).min(1500)),
        cancel_rx,
        move |info| {
            if active_ponder.load(Ordering::SeqCst) != request_id {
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

    if state.active_ponder_id.load(Ordering::SeqCst) != request_id {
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
            let Some(reply) = find_immediate_mate_or_only_move(&after_opp) else {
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
            let _ = tx
                .send(ServerMessage::PremoveVerdict {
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

async fn run_quality_check(
    state: AppState,
    tx: mpsc::Sender<ServerMessage>,
    after_fen: String,
    lm: LastMoveInfo,
    clocks: Option<ClockState>,
    hash_mb: Option<u32>,
    max_movetime_ms: Option<u64>,
) {
    // Skip background eval in deep bullet time scrambles (< 30s).
    if let Some(c) = clocks {
        if c.wtime_ms.min(c.btime_ms) < 30_000 {
            return;
        }
    }
    let Ok(pos_before) = parse_fen(&lm.prev_fen) else {
        return;
    };
    if parse_uci_move(&pos_before, &lm.played_uci).is_err() {
        return;
    }

    let before_cached = {
        let cache = state.eval_cache.lock().await;
        cache.get(&lm.prev_fen).cloned()
    };

    let before_eval = match before_cached {
        Some(c) if c.pv2_score.is_some() => c,
        _ => {
            let Ok((handle, _, cancel_rx)) = state
                .pool
                .lock()
                .await
                .ensure_slot(SlotKey::Quality, "stockfish", Some(1), hash_mb)
                .await
            else {
                return;
            };
            let Ok(Some(outcome)) = run_managed_search(
                handle,
                lm.prev_fen.clone(),
                2,
                None,
                cap_go_movetime("go depth 12 movetime 200", max_movetime_ms.unwrap_or(1200)),
                Duration::from_millis(max_movetime_ms.unwrap_or(1200).min(1200)),
                cancel_rx,
                |_| {},
            )
            .await
            else {
                return;
            };
            let (_, lines) = select_best_depth_lines(&outcome.infos, 2);
            let mut sorted = lines;
            sorted.sort_by_key(|l| l.multipv);
            let Some(pv1) = sorted.first().and_then(|l| l.score) else {
                return;
            };
            let ev = CachedEval {
                best_uci: sorted.first().and_then(|l| l.pv.first()).cloned(),
                pv1_score: pv1,
                pv2_score: sorted.get(1).and_then(|l| l.score),
            };
            state
                .eval_cache
                .lock()
                .await
                .insert(lm.prev_fen.clone(), ev.clone());
            ev
        }
    };

    let after_eval = match {
        let cache = state.eval_cache.lock().await;
        cache.get(&after_fen).cloned()
    } {
        Some(c) => c,
        None => {
            let Ok((handle, _, cancel_rx)) = state
                .pool
                .lock()
                .await
                .ensure_slot(SlotKey::Quality, "stockfish", Some(1), hash_mb)
                .await
            else {
                return;
            };
            let Ok(Some(outcome)) = run_managed_search(
                handle,
                after_fen.clone(),
                1,
                None,
                cap_go_movetime("go depth 12 movetime 200", max_movetime_ms.unwrap_or(1200)),
                Duration::from_millis(max_movetime_ms.unwrap_or(1200).min(1200)),
                cancel_rx,
                |_| {},
            )
            .await
            else {
                return;
            };
            let (_, lines) = select_best_depth_lines(&outcome.infos, 1);
            let Some(pv1) = lines.first().and_then(|l| l.score) else {
                return;
            };
            CachedEval {
                best_uci: lines.first().and_then(|l| l.pv.first()).cloned(),
                pv1_score: pv1,
                pv2_score: None,
            }
        }
    };

    let played_score_mover = after_eval.pv1_score.negate();
    let result = classify_move(
        &pos_before,
        &lm.played_uci,
        before_eval.best_uci.as_deref(),
        before_eval.pv1_score,
        before_eval.pv2_score,
        played_score_mover,
    );

    let _ = tx
        .send(ServerMessage::MoveQuality {
            ply_fen: after_fen,
            played_uci: lm.played_uci,
            classification: result.classification,
            win_prob_loss: result.win_prob_loss,
            best_uci: result.best_uci,
        })
        .await;
}
