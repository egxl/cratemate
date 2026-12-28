use std::net::SocketAddr;

use cratemate_bridge::config::BridgeConfig;
use cratemate_bridge::protocol::{ClientMessage, PremoveMode, ServerMessage, StrategySpec};
use cratemate_bridge::server::{build_router, is_origin_allowed, AppState};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;

async fn spawn_test_server(auth_token: Option<String>) -> SocketAddr {
    let mut cfg = BridgeConfig::default();
    cfg.server.auth_token = auth_token;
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
    assert!(is_origin_allowed(Some("chrome-extension://abcdefghijklmnop")));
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
    assert!(matches!(ready, ServerMessage::Ready { protocol_version: 1, .. }));

    // Fool's mate position -> CCCP must play d8h4!
    let analyze = ClientMessage::Analyze {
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
    ws.send(Message::Text(invalid.to_string().into())).await.unwrap();
    let frame = ws.next().await.unwrap().unwrap();
    let error: ServerMessage = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert!(matches!(error, ServerMessage::Error { message, .. } if message.contains("max_movetime_ms")));

    ws.send(Message::Text(serde_json::to_string(&analyze).unwrap().into()))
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
            client_version: "0.2.0".into(),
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
        request_id: 99,
        tab_id: 1,
        fen: "R6k/5K2/8/8/8/8/8/1R6 b - - 0 1".into(),
        clocks: None,
        premove_mode: PremoveMode::Safe,
    };
    ws.send(Message::Text(serde_json::to_string(&ponder).unwrap().into()))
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
