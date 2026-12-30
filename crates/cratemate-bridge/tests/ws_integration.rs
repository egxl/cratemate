use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use cratemate_bridge::config::{BridgeConfig, EngineEntry};
use cratemate_bridge::protocol::{
    BookStatus, ClientMessage, EngineRole, JobStatusKind, PremoveMode, RecommendationSource, Score,
    ServerMessage, StrategySpec,
};
use cratemate_bridge::server::{AppState, build_router, is_origin_allowed};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

async fn spawn_test_server(auth_token: Option<String>) -> SocketAddr {
    let mut cfg = BridgeConfig::default();
    cfg.server.auth_token = auth_token;
    spawn_server(cfg).await
}

async fn spawn_server(cfg: BridgeConfig) -> SocketAddr {
    let app = build_router(AppState::new(cfg));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

#[test]
fn origin_allowlist_blocks_chess_com_and_allows_extensions() {
    assert!(!is_origin_allowed(Some("https://www.chess.com")));
    assert!(!is_origin_allowed(Some("https://evil.example")));
    assert!(is_origin_allowed(Some(
        "chrome-extension://abcdefghijklmnop"
    )));
    assert!(is_origin_allowed(Some("moz-extension://1234-5678")));
    assert!(is_origin_allowed(None));
}

#[tokio::test]
async fn rejects_chess_com_origin_with_403() {
    let addr = spawn_test_server(None).await;
    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut()
        .insert("Origin", HeaderValue::from_static("https://www.chess.com"));
    let err = connect_async(req).await.unwrap_err();
    match err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 403);
        }
        other => panic!("expected HTTP 403, got {other:?}"),
    }
}

#[tokio::test]
async fn accepts_extension_origin_and_serves_cccp_recommendation() {
    let addr = spawn_test_server(None).await;
    let mut req = format!("ws://{addr}/ws").into_client_request().unwrap();
    req.headers_mut().insert(
        "Origin",
        HeaderValue::from_static("chrome-extension://testextensionid"),
    );
    let (mut ws, _) = connect_async(req).await.unwrap();

    // First frame must be Ready
    let first = ws.next().await.unwrap().unwrap();
    let ready: ServerMessage = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert!(matches!(
        ready,
        ServerMessage::Ready {
            protocol_version: 1,
            ..
        }
    ));

    // Fool's mate position -> CCCP must play d8h4!
    let analyze = ClientMessage::Analyze {
        learning_mode: false,
        request_id: 42,
        tab_id: 1,
        fen: "rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2".into(),
        history_uci: vec![],
        strategy: StrategySpec::Cccp,
        threads: None,
        hash_mb: None,
        max_movetime_ms: None,
        arena: None,
        clocks: None,
        continuous: false,
        use_book: false,
        use_syzygy: false,
        premove_mode: Default::default(),
        quality_enabled: false,
        last_move: None,
    };
    let mut invalid = serde_json::to_value(&analyze).unwrap();
    invalid["max_movetime_ms"] = 0.into();
    ws.send(Message::Text(invalid.to_string().into()))
        .await
        .unwrap();
    let frame = ws.next().await.unwrap().unwrap();
    let error: ServerMessage = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert!(
        matches!(error, ServerMessage::Error { message, .. } if message.contains("max_movetime_ms"))
    );

    ws.send(Message::Text(
        serde_json::to_string(&analyze).unwrap().into(),
    ))
    .await
    .unwrap();

    let rec_frame = ws.next().await.unwrap().unwrap();
    let rec: ServerMessage = serde_json::from_str(rec_frame.to_text().unwrap()).unwrap();
    match rec {
        ServerMessage::Recommendation {
            request_id,
            uci_move,
            ..
        } => {
            assert_eq!(request_id, 42);
            assert_eq!(uci_move, "d8h4");
        }
        other => panic!("expected Recommendation, got {other:?}"),
    }
}

#[tokio::test]
async fn enforces_auth_token_when_configured() {
    let addr = spawn_test_server(Some("secret-token".into())).await;
    let url = format!("ws://{addr}/ws");
    let (mut ws, _) = connect_async(url).await.unwrap();

    // Unauthenticated ListEngines must return unauthorized error
    ws.send(Message::Text(
        serde_json::to_string(&ClientMessage::ListEngines)
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();

    let frame = ws.next().await.unwrap().unwrap();
    let msg: ServerMessage = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    match msg {
        ServerMessage::Error { code, .. } => assert_eq!(code, "unauthorized"),
        other => panic!("expected unauthorized error, got {other:?}"),
    }

    // Valid Hello unlocks Ready
    ws.send(Message::Text(
        serde_json::to_string(&ClientMessage::Hello {
            auth_token: Some("secret-token".into()),
            client_version: "0.3.1".into(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let frame2 = ws.next().await.unwrap().unwrap();
    let msg2: ServerMessage = serde_json::from_str(frame2.to_text().unwrap()).unwrap();
    assert!(matches!(msg2, ServerMessage::Ready { .. }));
}

#[tokio::test]
async fn ponder_fast_path_approves_forced_reply_mate_without_engine() {
    // Configure server with NO engines so any Stockfish invocation would fail.
    let mut cfg = BridgeConfig::default();
    cfg.engines.clear();
    let app = build_router(AppState::new(cfg));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let url = format!("ws://{addr}/ws");
    let (mut ws, _) = connect_async(url).await.unwrap();

    // Consume Ready
    let first = ws.next().await.unwrap().unwrap();
    let ready: ServerMessage = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert!(matches!(ready, ServerMessage::Ready { .. }));

    // Black King on h8 in check from Ra8: ONLY legal move is h8h7.
    // After h8h7, White has immediate checkmate b1h1 (Rh1#).
    let ponder = ClientMessage::Ponder {
        threads: Some(1),
        hash_mb: Some(32),
        max_movetime_ms: Some(100),
        engine_id: None,
        request_id: 99,
        tab_id: 1,
        fen: "R6k/5K2/8/8/8/8/8/1R6 b - - 0 1".into(),
        clocks: None,
        premove_mode: PremoveMode::Safe,
    };
    ws.send(Message::Text(
        serde_json::to_string(&ponder).unwrap().into(),
    ))
    .await
    .unwrap();

    let verdict_frame = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
        .await
        .expect("fast-path ponder should respond immediately")
        .unwrap()
        .unwrap();
    let msg: ServerMessage = serde_json::from_str(verdict_frame.to_text().unwrap()).unwrap();
    match msg {
        ServerMessage::PremoveVerdict {
            request_id,
            opp_expected,
            reply_move,
            approved,
            reason,
            ..
        } => {
            assert_eq!(request_id, 99);
            assert_eq!(opp_expected, "h8h7");
            assert_eq!(reply_move, "b1h1");
            assert!(approved);
            assert_eq!(reason, "forced_single_reply");
        }
        other => panic!("expected PremoveVerdict, got {other:?}"),
    }
}

fn write_mock_uci_engine(name: &str, go_output: &[&str]) -> PathBuf {
    write_delayed_mock_uci_engine(name, go_output, 0)
}

fn write_delayed_mock_uci_engine(name: &str, go_output: &[&str], delay_ms: u64) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cratemate-mock-uci-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    #[cfg(windows)]
    {
        let path = dir.join(format!("{name}.cmd"));
        let go_lines = go_output
            .iter()
            .map(|l| format!("'{l}'"))
            .collect::<Vec<_>>()
            .join("; ");
        let delay = format!("Start-Sleep -Milliseconds {delay_ms}");
        let script = format!(
            "@echo off\r\n\
             powershell -NoProfile -NonInteractive -Command \"while (($l = [Console]::In.ReadLine()) -ne $null) {{ if ($l -eq 'uci') {{ 'id name MockDrawfish'; 'option name MultiPV type spin default 1 min 1 max 10'; 'uciok' }} elseif ($l -eq 'isready') {{ 'readyok' }} elseif ($l.StartsWith('go')) {{ {delay}; {go_lines} }} elseif ($l -eq 'quit') {{ break }} }}\"\r\n"
        );
        std::fs::write(&path, script).unwrap();
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(format!("{name}.sh"));
        let go_lines = go_output
            .iter()
            .map(|l| format!("      echo \"{l}\""))
            .collect::<Vec<_>>()
            .join("\n");
        let delay_seconds = delay_ms as f64 / 1000.0;
        let script = format!(
            "#!/bin/sh\n\
             while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 uci)\n\
                   echo \"id name MockDrawfish\"\n\
                   echo \"option name MultiPV type spin default 1 min 1 max 10\"\n\
                   echo \"uciok\"\n\
                   ;;\n\
                 isready)\n\
                   echo \"readyok\"\n\
                   ;;\n\
                 go*)\n\
                   sleep {delay_seconds}\n\
             {go_lines}\n\
                   ;;\n\
                 quit)\n\
                   exit 0\n\
                   ;;\n\
               esac\n\
             done\n"
        );
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }
}

#[tokio::test]
async fn ponder_uses_requested_drawfish_engine_for_multi_move_and_single_reply() {
    let multi_script = write_mock_uci_engine(
        "drawfish-multi",
        &[
            "info depth 10 multipv 1 score cp 200 pv e4d5 c6d5",
            "info depth 10 multipv 2 score cp 0 pv c3d5 c6d5",
            "bestmove e4d5 ponder c6d5",
        ],
    );
    let mut cfg = BridgeConfig::default();
    cfg.engines = vec![
        EngineEntry {
            id: "stockfish".into(),
            name: "Stockfish".into(),
            path: PathBuf::from("nonexistent-stockfish-binary"),
            threads: 1,
            hash_mb: 16,
            uci_options: BTreeMap::new(),
        },
        EngineEntry {
            id: "drawfish".into(),
            name: "Drawfish".into(),
            path: multi_script.clone(),
            threads: 1,
            hash_mb: 16,
            uci_options: BTreeMap::new(),
        },
    ];
    let app = build_router(AppState::new(cfg));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    let _ready = ws.next().await.unwrap().unwrap();

    // 1. Multi-move ponder must invoke drawfish, not stockfish.
    let ponder_multi = ClientMessage::Ponder {
        threads: Some(1),
        hash_mb: Some(16),
        max_movetime_ms: Some(500),
        engine_id: Some("drawfish".into()),
        request_id: 101,
        tab_id: 1,
        fen: "4k3/8/2p5/3p4/4P3/2N5/8/4K3 w - - 0 1".into(),
        clocks: None,
        premove_mode: PremoveMode::Aggressive { min_gap_cp: 100 },
    };
    ws.send(Message::Text(
        serde_json::to_string(&ponder_multi).unwrap().into(),
    ))
    .await
    .unwrap();

    let mut saw_drawfish_info = false;
    let mut saw_verdict = false;
    for _ in 0..8 {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), ws.next())
            .await
            .expect("ponder response timed out")
            .unwrap()
            .unwrap();
        let msg: ServerMessage = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        match msg {
            ServerMessage::EngineInfo {
                request_id: 101,
                role: EngineRole::Ponder,
                engine_id,
                ..
            } => {
                assert_eq!(engine_id, "drawfish");
                saw_drawfish_info = true;
            }
            ServerMessage::PremoveVerdict {
                request_id: 101,
                opp_expected,
                reply_move,
                approved,
                ..
            } => {
                assert_eq!(opp_expected, "e4d5");
                assert_eq!(reply_move, "c6d5");
                assert!(approved);
                saw_verdict = true;
                break;
            }
            _ => {}
        }
    }
    assert!(
        saw_drawfish_info,
        "expected Ponder EngineInfo from drawfish"
    );
    assert!(saw_verdict, "expected PremoveVerdict from drawfish");

    // 2. Single-opponent-move ponder with drawfish must ask drawfish instead of
    // short-circuiting to a checkmate move.
    let single_script = write_mock_uci_engine(
        "drawfish-single",
        &[
            "info depth 12 multipv 1 score cp 0 pv a8a7",
            "bestmove a8a7",
        ],
    );
    let mut cfg2 = BridgeConfig::default();
    cfg2.engines = vec![
        EngineEntry {
            id: "stockfish".into(),
            name: "Stockfish".into(),
            path: PathBuf::from("nonexistent-stockfish-binary"),
            threads: 1,
            hash_mb: 16,
            uci_options: BTreeMap::new(),
        },
        EngineEntry {
            id: "drawfish".into(),
            name: "Drawfish".into(),
            path: single_script.clone(),
            threads: 1,
            hash_mb: 16,
            uci_options: BTreeMap::new(),
        },
    ];
    let app2 = build_router(AppState::new(cfg2));
    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener2, app2).await;
    });
    let (mut ws2, _) = connect_async(format!("ws://{addr2}/ws")).await.unwrap();
    let _ready2 = ws2.next().await.unwrap().unwrap();

    let ponder_single = ClientMessage::Ponder {
        threads: Some(1),
        hash_mb: Some(16),
        max_movetime_ms: Some(500),
        engine_id: Some("drawfish".into()),
        request_id: 102,
        tab_id: 1,
        fen: "R6k/5K2/8/8/8/8/8/1R6 b - - 0 1".into(),
        clocks: None,
        premove_mode: PremoveMode::Safe,
    };
    ws2.send(Message::Text(
        serde_json::to_string(&ponder_single).unwrap().into(),
    ))
    .await
    .unwrap();

    let mut saw_single_drawfish_info = false;
    let mut saw_single_verdict = false;
    for _ in 0..8 {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), ws2.next())
            .await
            .expect("single-move drawfish ponder timed out")
            .unwrap()
            .unwrap();
        let msg: ServerMessage = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        match msg {
            ServerMessage::EngineInfo {
                request_id: 102,
                role: EngineRole::Ponder,
                engine_id,
                ..
            } => {
                assert_eq!(engine_id, "drawfish");
                saw_single_drawfish_info = true;
            }
            ServerMessage::PremoveVerdict {
                request_id: 102,
                opp_expected,
                reply_move,
                approved,
                ..
            } => {
                assert_eq!(opp_expected, "h8h7");
                assert_eq!(reply_move, "a8a7");
                assert!(approved);
                saw_single_verdict = true;
                break;
            }
            _ => {}
        }
    }
    assert!(saw_single_drawfish_info);
    assert!(saw_single_verdict);

    let _ = std::fs::remove_file(multi_script);
    let _ = std::fs::remove_file(single_script);
}

type TestSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const E4_FEN: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1";
const FORCED_FEN: &str = "R6k/5K2/8/8/8/8/8/1R6 b - - 0 1";
const MATE_FEN: &str = "7k/6Q1/5K2/8/8/8/8/8 b - - 0 1";
const STOCKFISH_LINES: &[&str] = &[
    "info depth 10 multipv 1 score cp 35 pv e2e4",
    "info depth 10 multipv 2 score cp 10 pv d2d4",
    "info depth 10 multipv 1 score cp -24 pv e7e5",
    "info depth 10 multipv 2 score cp -32 pv c7c5",
    "info depth 10 multipv 1 score mate -1 pv h8h7",
    "info depth 11 multipv 1 score cp 100 pv g1f3",
    "info depth 11 multipv 2 score cp 90 lowerbound pv c2c4",
    "info depth 12 multipv 2 score cp 70 pv b1c3",
    "info depth 13 multipv 1 score cp 140 pv g1f3",
    "info depth 13 multipv 2 score cp 130 pv g1f3",
    "bestmove g1f3",
];

fn mock_config(name: &str, id: &str, delay_ms: u64) -> BridgeConfig {
    let mut cfg = BridgeConfig::default();
    cfg.engines = vec![EngineEntry {
        id: id.into(),
        name: format!("Mock {id}"),
        path: write_delayed_mock_uci_engine(name, STOCKFISH_LINES, delay_ms),
        threads: 1,
        hash_mb: 16,
        uci_options: BTreeMap::new(),
    }];
    cfg
}

async fn receive(ws: &mut TestSocket) -> ServerMessage {
    let raw = tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await
        .expect("timed out reading a server message")
        .unwrap()
        .unwrap();
    serde_json::from_str(raw.to_text().unwrap()).unwrap()
}

async fn send(ws: &mut TestSocket, msg: Value) {
    ws.send(Message::Text(msg.to_string().into()))
        .await
        .unwrap();
}

fn assert_ready(message: ServerMessage) {
    let ServerMessage::Ready {
        protocol_version,
        capabilities,
        ..
    } = message
    else {
        panic!("expected Ready, got {message:?}");
    };
    assert_eq!(protocol_version, 1);
    assert_eq!(
        capabilities,
        [
            "learning_v1",
            "grade_v1",
            "practice_eval_v1",
            "scoped_stop_v1"
        ]
    );
}

async fn open(addr: SocketAddr) -> TestSocket {
    let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    assert_ready(receive(&mut ws).await);
    ws
}

fn learning(request_id: u64, fen: &str) -> Value {
    json!({
        "type": "analyze", "request_id": request_id, "tab_id": 7, "fen": fen,
        "learning_mode": true, "strategy": {"kind": "elo_capped", "engine_id": "drawfish", "elo": 800},
        "use_book": true, "use_syzygy": true, "max_movetime_ms": 2000,
    })
}

fn grade(request_id: u64, played: &str) -> Value {
    json!({
        "type": "grade_move", "request_id": request_id, "tab_id": 8, "fen": E4_FEN,
        "last_move": {"played_uci": played, "prev_fen": START_FEN}, "history_uci": ["e2e4"],
    })
}

fn practice(request_id: u64, fen: &str, multipv: u16) -> Value {
    json!({
        "type": "practice_eval", "request_id": request_id, "tab_id": 9, "fen": fen,
        "multipv": multipv, "max_movetime_ms": 1500,
    })
}

#[tokio::test]
async fn ready_repeats_capabilities_after_hello() {
    let addr = spawn_test_server(None).await;
    let mut ws = open(addr).await;
    for _ in 0..2 {
        send(&mut ws, json!({"type":"hello","client_version":"test"})).await;
        assert_ready(receive(&mut ws).await);
    }

    let addr = spawn_test_server(Some("learning-test".into())).await;
    let (mut ws, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    send(
        &mut ws,
        json!({"type":"hello","client_version":"test","auth_token":"learning-test"}),
    )
    .await;
    assert_ready(receive(&mut ws).await);
}

#[tokio::test]
async fn learning_analyze_bypasses_book_and_finalizes_exact_matched_depth_pvs() {
    let mut book = tempfile::NamedTempFile::new().unwrap();
    use std::io::Write;
    book.write_all(&0x463b_9618_1691_fc9c_u64.to_be_bytes())
        .unwrap();
    book.write_all(&[0x02, 0xdb, 0, 1, 0, 0, 0, 0]).unwrap(); // d2d4
    book.flush().unwrap();
    let mut cfg = mock_config("learning", "stockfish", 0);
    cfg.book.polyglot_path = Some(book.path().to_owned());
    let mut ws = open(spawn_server(cfg).await).await;
    send(&mut ws, learning(10, START_FEN)).await;

    assert!(
        matches!(receive(&mut ws).await, ServerMessage::LearningMeta {
        request_id: 10, tab_id: Some(7), fen, book_status: BookStatus::Hit, ..
    } if fen == START_FEN)
    );
    for rank in 1..=2 {
        assert!(matches!(receive(&mut ws).await, ServerMessage::EngineInfo {
            request_id: 10, engine_id, depth: 10, multipv, is_bound: Some(false), ..
        } if engine_id == "stockfish" && multipv == rank));
    }
    assert!(
        matches!(receive(&mut ws).await, ServerMessage::Recommendation {
        request_id: 10, engine_id, strategy, source: RecommendationSource::Engine,
        uci_move, top_pvs: Some(lines), ..
    } if engine_id == "stockfish" && strategy == "best" && uci_move == "e2e4"
        && lines.len() == 2 && lines[1].pv[0] == "d2d4")
    );

    send(&mut ws, learning(11, FORCED_FEN)).await;
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::LearningMeta { request_id: 11, .. }
    ));
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::EngineInfo {
            request_id: 11,
            multipv: 1,
            ..
        }
    ));
    assert!(
        matches!(receive(&mut ws).await, ServerMessage::Recommendation {
        request_id: 11, uci_move, top_pvs: Some(lines), ..
    } if uci_move == "h8h7" && lines.len() == 1)
    );

    send(&mut ws, learning(12, MATE_FEN)).await;
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::LearningMeta { request_id: 12, .. }
    ));
    assert!(matches!(receive(&mut ws).await, ServerMessage::JobStatus {
        request_id: 12, status: JobStatusKind::Skipped, reason, ..
    } if reason == "terminal_position"));
}

#[tokio::test]
async fn grade_and_practice_both_finish_with_correlated_results() {
    let mut ws = open(spawn_server(mock_config("quality", "stockfish", 40)).await).await;
    send(&mut ws, grade(20, "e2e4")).await;
    let mut drill = practice(21, FORCED_FEN, 999);
    drill["origin_fen"] = json!(FORCED_FEN);
    send(&mut ws, drill).await;
    let mut terminal_results = [false, false];
    for _ in 0..2 {
        match receive(&mut ws).await {
            ServerMessage::MoveQuality {
                request_id: Some(20),
                tab_id: Some(8),
                prev_fen: Some(before),
                ply_fen,
                eval_before: Some(Score::Cp(35)),
                second_before: Some(Score::Cp(10)),
                eval_after: Some(Score::Cp(-24)),
                depth_before: Some(10),
                depth_after: Some(10),
                engine_id: Some(engine_id),
                ..
            } => {
                assert_eq!(
                    (before.as_str(), ply_fen.as_str(), engine_id.as_str()),
                    (START_FEN, E4_FEN, "stockfish")
                );
                terminal_results[0] = true;
            }
            ServerMessage::PracticeResult {
                request_id: 21,
                tab_id: Some(9),
                engine_id,
                depth: 10,
                lines,
                ..
            } => {
                assert_eq!(engine_id, "stockfish");
                assert_eq!(lines.len(), 1);
                assert_eq!(lines[0].pv[0], "h8h7");
                terminal_results[1] = true;
            }
            other => panic!("unexpected result: {other:?}"),
        }
    }
    assert_eq!(terminal_results, [true, true]);
    send(&mut ws, json!({"type":"list_engines"})).await;
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::Engines { .. }
    ));
}

#[tokio::test]
async fn jobs_report_invalid_moves_low_clocks_and_missing_stockfish() {
    let mut ws = open(spawn_server(mock_config("fallback", "drawfish", 0)).await).await;
    for (request_id, played, reason) in [
        (30, "e2e6", "invalid_move"),
        (31, "d2d4", "position_mismatch"),
        (32, "e2e4", "low_clock"),
    ] {
        let mut request = grade(request_id, played);
        if request_id == 32 {
            request["clocks"] = json!({"wtime_ms":29_999,"btime_ms":90_000});
        }
        send(&mut ws, request).await;
        assert!(matches!(receive(&mut ws).await, ServerMessage::JobStatus {
            request_id: id, tab_id: Some(8), status: JobStatusKind::Skipped, reason: actual,
        } if id == request_id && actual == reason));
    }
    send(&mut ws, grade(33, "e2e4")).await;
    send(&mut ws, practice(34, START_FEN, 2)).await;
    for _ in 0..2 {
        assert!(matches!(receive(&mut ws).await, ServerMessage::JobStatus {
            request_id: 33 | 34, status: JobStatusKind::Unavailable, reason, ..
        } if reason == "stockfish_unavailable"));
    }
    send(&mut ws, learning(35, START_FEN)).await;
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::LearningMeta { request_id: 35, .. }
    ));
    assert!(matches!(receive(&mut ws).await, ServerMessage::JobStatus {
        request_id: 35, status: JobStatusKind::Unavailable, reason, ..
    } if reason == "stockfish_unavailable"));
}

#[tokio::test]
async fn scoped_stop_and_disconnect_do_not_cancel_work_on_other_socket() {
    let addr = spawn_server(mock_config("ownership", "stockfish", 350)).await;
    let mut a = open(addr).await;
    let mut b = open(addr).await;
    send(&mut a, learning(40, START_FEN)).await;
    assert!(matches!(
        receive(&mut a).await,
        ServerMessage::LearningMeta { request_id: 40, .. }
    ));
    send(&mut b, learning(40, START_FEN)).await;
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::LearningMeta { request_id: 40, .. }
    ));
    send(&mut a, practice(41, START_FEN, 2)).await;
    send(&mut a, json!({"type":"stop","request_id":40})).await;

    for expected in [40, 41] {
        match receive(&mut a).await {
            ServerMessage::JobStatus {
                request_id: 40,
                status: JobStatusKind::Cancelled,
                ..
            } => assert_eq!(expected, 40),
            ServerMessage::PracticeResult { request_id: 41, .. } => assert_eq!(expected, 41),
            other => panic!("unexpected result after stop: {other:?}"),
        }
    }
    a.close(None).await.unwrap();
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::EngineInfo {
            request_id: 40,
            multipv: 1,
            ..
        }
    ));
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::EngineInfo {
            request_id: 40,
            multipv: 2,
            ..
        }
    ));
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::Recommendation { request_id: 40, .. }
    ));

    let mut a = open(addr).await;
    send(&mut a, learning(42, START_FEN)).await;
    assert!(matches!(
        receive(&mut a).await,
        ServerMessage::LearningMeta { request_id: 42, .. }
    ));
    send(&mut b, learning(42, START_FEN)).await;
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::LearningMeta { request_id: 42, .. }
    ));
    a.close(None).await.unwrap();
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::EngineInfo {
            request_id: 42,
            multipv: 1,
            ..
        }
    ));
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::EngineInfo {
            request_id: 42,
            multipv: 2,
            ..
        }
    ));
    assert!(matches!(
        receive(&mut b).await,
        ServerMessage::Recommendation { request_id: 42, .. }
    ));
}

#[tokio::test]
async fn unscoped_stop_cancels_both_active_and_queued_auxiliary_jobs() {
    let mut ws = open(spawn_server(mock_config("cancel-quality", "stockfish", 350)).await).await;
    send(&mut ws, grade(50, "e2e4")).await;
    send(&mut ws, practice(51, START_FEN, 2)).await;
    send(&mut ws, json!({"type":"stop"})).await;
    let mut ids = Vec::new();
    for _ in 0..2 {
        match receive(&mut ws).await {
            ServerMessage::JobStatus {
                request_id,
                status: JobStatusKind::Cancelled,
                ..
            } => ids.push(request_id),
            other => panic!("unexpected outcome for cancelled job: {other:?}"),
        }
    }
    ids.sort();
    assert_eq!(ids, [50, 51]);
    // Reusing a client ID after the stop must start a new generation.
    send(&mut ws, practice(51, START_FEN, 2)).await;
    assert!(matches!(
        receive(&mut ws).await,
        ServerMessage::PracticeResult { request_id: 51, .. }
    ));
}
