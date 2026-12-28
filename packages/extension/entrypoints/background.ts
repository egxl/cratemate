import {
  DEFAULT_CONFIG,
  TIME_CONTROL_PROFILES,
  normalizeConfig,
  toPremoveMode,
  type ClientMessage,
  type CratemateConfig,
  type ServerMessage,
  type StrategyKind,
  type StrategySpec,
  type TimeControlCategory,
} from '@cratemate/shared';
import { nativeOverrides } from '../src/resources';
import { computeSearchMovetimeMs } from '../src/chesscom/search-timing';
import { WasmFallbackEngine } from '../src/fallback/wasm-engine';
import type { BoardStatePayload, LogEntry, SharedState, UiCommand } from '../src/ui/messages';

const STORAGE_KEY = 'cratemate_config_v1';
const ANALYSIS_KEYS: (keyof CratemateConfig)[] = [
  'backendPreference', 'strategy', 'primaryEngineId', 'eloCap', 'humanizedTopN', 'humanizedThresholdCp',
  'humanizedTemperature', 'equalizerMaxMultiPv', 'worstfishPerMoveMs', 'worstfishMinMs',
  'worstfishMaxMs', 'continuousAnalysis', 'useBook', 'useSyzygy', 'wasmFallbackEnabled',
  'nativeThreads', 'nativeHashMb', 'nativeMaxMs', 'wasmHashMb', 'wasmMaxMs',
  'arenaEnabled', 'arenaEngineId', 'arenaStrategy', 'playingAs', 'ponderPreview',
  'premoveMode', 'premoveMinGapCp', 'premoveLowTimeMs', 'profileAutoDetect',
  'multiPvArrows', 'moveQualityBadges', 'legitMode', 'autoMove',
];

type RuntimePort = ReturnType<typeof browser.runtime.connect>;

interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  port: RuntimePort;
}

export default defineBackground(() => {
  (browser as any).sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  let config: CratemateConfig = { ...DEFAULT_CONFIG };
  let configLoaded = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 500;
  let nextRequestId = 1;
  let activeTabId: number | null = null;
  let pinnedTabId: number | null = null;
  const tabPorts = new Map<number, TabInfo>();
  const lastBoardByTab = new Map<number, BoardStatePayload>();
  const requestFenMap = new Map<number, string>();
  const panelPorts = new Set<RuntimePort>();
  const wasmFallback = new WasmFallbackEngine();

  let state: SharedState = {
    config,
    backend: 'offline',
    bridgeConnected: false,
    engines: [],
    hasBook: false,
    hasSyzygy: false,
    activeTabId: null,
    pinnedTabId: null,
    connectedTabs: [],
    fen: null,
    turn: 'w',
    timeControl: 'rapid',
    primaryPvs: [],
    primaryMove: null,
    primaryScore: null,
    arenaMove: null,
    arenaScore: null,
    ponderReply: null,
    premoveApproved: false,
    premoveReason: null,
    bookCandidates: [],
    lastQuality: null,
    logs: [],
  };

  const addLog = (level: LogEntry['level'], message: string) => {
    state.logs = [...state.logs.slice(-99), { ts: Date.now(), level, message }];
  };

  const ownerTabId = () => pinnedTabId ?? activeTabId ?? (tabPorts.keys().next().value ?? null);

  const syncTabList = () => {
    state.connectedTabs = [...tabPorts.values()].map((t) => ({
      tabId: t.tabId,
      title: t.title,
      url: t.url,
    }));
    state.activeTabId = activeTabId;
    state.pinnedTabId = pinnedTabId;
  };

  const broadcastState = () => {
    state.config = config;
    syncTabList();
    const msg = { type: 'STATE_UPDATE', state };
    for (const t of tabPorts.values()) {
      try {
        t.port.postMessage({ ...msg, isOwner: t.tabId === ownerTabId() });
      } catch {
        // Ignore disconnected port.
      }
    }
    for (const p of panelPorts) {
      try {
        p.postMessage(msg);
      } catch {
        // Ignore disconnected port.
      }
    }
  };

  const sendToOwnerTab = (msg: Record<string, unknown>) => {
    const id = ownerTabId();
    if (id === null) return;
    const target = tabPorts.get(id);
    try {
      target?.port.postMessage(msg);
    } catch {
      // Ignore disconnected port.
    }
  };

  const buildStrategySpec = (
    kind: StrategyKind,
    engineId: string,
    tc: TimeControlCategory,
    timing: { plyCount: number; legalMoveCount?: number },
  ): StrategySpec => {
    const prof = config.profileAutoDetect ? TIME_CONTROL_PROFILES[tc] : TIME_CONTROL_PROFILES.rapid;
    const movetimeMs = computeSearchMovetimeMs(config, prof.defaultMovetimeMs, timing);
    switch (kind) {
      case 'best':
        return { kind: 'best', engine_id: engineId, limits: { movetime_ms: movetimeMs, multipv: Math.max(1, config.multiPvArrows) } };
      case 'elo_capped':
        return { kind: 'elo_capped', engine_id: engineId, elo: config.eloCap, limits: { movetime_ms: movetimeMs } };
      case 'drawfish':
        return { kind: 'drawfish', engine_id: 'drawfish', limits: { movetime_ms: movetimeMs, multipv: Math.max(1, config.multiPvArrows) } };
      case 'worstfish':
        return {
          kind: 'worstfish',
          engine_id: engineId,
          per_move_ms: config.worstfishPerMoveMs,
          min_ms: config.worstfishMinMs,
          max_ms: Math.min(config.worstfishMaxMs, prof.worstfishMaxMs),
        };
      case 'worst_drawfish':
        return {
          kind: 'worst_drawfish',
          engine_id: 'drawfish',
          per_move_ms: config.worstfishPerMoveMs,
          min_ms: config.worstfishMinMs,
          max_ms: Math.min(config.worstfishMaxMs, prof.worstfishMaxMs),
        };
      case 'equalizer':
        return { kind: 'equalizer', engine_id: engineId, max_multipv: config.equalizerMaxMultiPv, limits: { movetime_ms: movetimeMs } };
      case 'humanized_top_n':
        return {
          kind: 'humanized_top_n',
          engine_id: engineId,
          top_n: config.humanizedTopN,
          threshold_cp: config.humanizedThresholdCp,
          temperature: config.humanizedTemperature,
          limits: { movetime_ms: movetimeMs },
        };
      case 'cccp':
        return { kind: 'cccp' };
      case 'random':
        return { kind: 'random' };
    }
  };

  const resolveBackend = (): SharedState['backend'] => {
    if (config.backendPreference === 'wasm') return 'wasm';
    if (config.backendPreference === 'rust') return state.bridgeConnected ? 'rust' : 'offline';
    if (state.bridgeConnected) return 'rust';
    return config.wasmFallbackEnabled ? 'wasm' : 'offline';
  };

  const shouldUseBridge = () =>
    config.backendPreference !== 'wasm' && state.bridgeConnected;

  const shouldUseWasm = () =>
    config.backendPreference === 'wasm' ||
    (config.backendPreference === 'auto' && !state.bridgeConnected && config.wasmFallbackEnabled);

  const sanitizeClocks = (clocks: BoardStatePayload['clocks']) => {
    if (!clocks) return undefined;
    if (!Number.isFinite(clocks.wtime_ms) || !Number.isFinite(clocks.btime_ms)) return undefined;
    return {
      wtime_ms: Math.max(0, Math.round(clocks.wtime_ms)),
      btime_ms: Math.max(0, Math.round(clocks.btime_ms)),
      winc_ms: Number.isFinite(clocks.winc_ms) ? Math.max(0, Math.round(clocks.winc_ms!)) : 0,
      binc_ms: Number.isFinite(clocks.binc_ms) ? Math.max(0, Math.round(clocks.binc_ms!)) : 0,
    };
  };

  const sendBridge = (msg: ClientMessage): boolean => {
    if (state.bridgeConnected && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  };

  const handleBridgeMessage = (msg: ServerMessage) => {
    const analyzedFen = 'request_id' in msg && msg.request_id !== undefined
      ? requestFenMap.get(msg.request_id)
      : undefined;
    if (msg.type === 'engine_info' || msg.type === 'recommendation' || msg.type === 'premove_verdict') {
      if (analyzedFen === undefined || state.fen !== analyzedFen) return;
    }
    switch (msg.type) {
      case 'ready': {
        const wasConnected = state.bridgeConnected;
        state.bridgeConnected = true;
        state.engines = msg.engines;
        state.hasBook = msg.has_book;
        state.hasSyzygy = msg.has_syzygy;
        state.backend = resolveBackend();
        if (!wasConnected) {
          addLog('info', `Connected to Rust bridge (${msg.engines.length} engines)`);
          if (config.backendPreference !== 'wasm') {
            wasmFallback.stop();
            refreshOwner();
          } else {
            broadcastState();
          }
        } else {
          broadcastState();
        }
        break;
      }
      case 'engine_info': {
        if (msg.role === 'primary') {
          const existing = state.primaryPvs.filter((p) => p.multipv !== msg.multipv);
          existing.push({ multipv: msg.multipv, depth: msg.depth, score: msg.score, pv: msg.pv });
          existing.sort((a, b) => a.multipv - b.multipv);
          state.primaryPvs = existing;
          if (msg.multipv === 1) {
            state.primaryScore = msg.score;
            if (msg.pv[0]) state.primaryMove = msg.pv[0];
          }
          broadcastState();
        } else if (msg.role === 'arena' && msg.multipv === 1) {
          state.arenaScore = msg.score;
          if (msg.pv[0]) state.arenaMove = msg.pv[0];
          broadcastState();
        } else if (msg.role === 'ponder' && msg.multipv === 1 && msg.pv[1]) {
          if (!state.premoveApproved) {
            state.ponderReply = msg.pv[1];
            state.premoveReason = 'preview';
            broadcastState();
          }
        }
        break;
      }
      case 'recommendation': {
        if (msg.role === 'primary') {
          state.primaryMove = msg.uci_move;
          if (msg.score) state.primaryScore = msg.score;
          if (msg.top_pvs) state.primaryPvs = msg.top_pvs;
          state.bookCandidates = msg.book_candidates ?? [];
          addLog('info', `[${msg.engine_id}/${msg.strategy}] ${msg.uci_move} (${msg.source})`);
          sendToOwnerTab({
            type: 'RECOMMENDATION',
            fen: analyzedFen,
            requestId: msg.request_id,
            uciMove: msg.uci_move,
            source: msg.source,
            bookCandidates: msg.book_candidates ?? [],
          });
        } else if (msg.role === 'arena') {
          state.arenaMove = msg.uci_move;
          if (msg.score) state.arenaScore = msg.score;
          addLog('info', `[arena:${msg.engine_id}/${msg.strategy}] ${msg.uci_move}`);
        }
        broadcastState();
        break;
      }
      case 'premove_verdict': {
        state.ponderReply = msg.reply_move;
        state.premoveApproved = msg.approved;
        state.premoveReason = msg.reason;
        addLog('info', `[premove] ${msg.reply_move}: ${msg.approved ? 'APPROVED' : 'denied'} (${msg.reason})`);
        sendToOwnerTab({
          type: 'PREMOVE_VERDICT',
          fen: analyzedFen,
          requestId: msg.request_id,
          replyMove: msg.reply_move,
          approved: msg.approved,
          reason: msg.reason,
        });
        broadcastState();
        break;
      }
      case 'move_quality': {
        if (state.fen !== msg.ply_fen || !requestFenMap.size) return;
        state.lastQuality = {
          uci: msg.played_uci,
          classification: msg.classification,
          winProbLoss: msg.win_prob_loss,
        };
        sendToOwnerTab({ type: 'MOVE_QUALITY', payload: state.lastQuality });
        broadcastState();
        break;
      }
      case 'engines':
        state.engines = msg.engines;
        broadcastState();
        break;
      case 'error':
        addLog('error', `[bridge:${msg.code}] ${msg.message}`);
        broadcastState();
        break;
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      backoffMs = Math.min(backoffMs * 2, 10_000);
      connectBridge();
    }, backoffMs);
  };

  const bridgeDisconnected = () => {
    state.bridgeConnected = false;
    state.backend = resolveBackend();
  };

  const connectBridge = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      ws?.close();
    } catch {
      // Ignore close errors.
    }
    ws = null;
    try {
      const socket = new WebSocket(config.bridgeUrl);
      ws = socket;

      socket.onopen = () => {
        if (socket !== ws) return;
        backoffMs = 500;
        socket.send(
          JSON.stringify({
            type: 'hello',
            auth_token: config.bridgeAuthToken || undefined,
            client_version: '0.3.0',
          } satisfies ClientMessage),
        );
      };

      socket.onmessage = (ev) => {
        if (socket !== ws) return;
        try {
          handleBridgeMessage(JSON.parse(String(ev.data)) as ServerMessage);
        } catch {
          // Ignore invalid JSON.
        }
      };

      socket.onclose = () => {
        if (socket !== ws) return;
        ws = null;
        if (state.bridgeConnected) {
          bridgeDisconnected();
          refreshOwner();
        }
        scheduleReconnect();
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      scheduleReconnect();
    }
  };

  const persistConfig = async (patch: Partial<CratemateConfig>) => {
    const previous = config;
    config = normalizeConfig({ ...config, ...patch });
    if (patch.legitMode) {
      config.autoMove = false;
      config.premoveMode = 'off';
      config.puzzleMode = false;
    }
    state.config = config;
    const reconnect =
      previous.bridgeUrl !== config.bridgeUrl || previous.bridgeAuthToken !== config.bridgeAuthToken;
    if (reconnect) {
      bridgeDisconnected();
      connectBridge();
    } else {
      state.backend = resolveBackend();
      if (previous.backendPreference !== config.backendPreference) {
        if (config.backendPreference === 'wasm') sendBridge({ type: 'stop' });
        else wasmFallback.stop();
      }
    }
    if (reconnect || ANALYSIS_KEYS.some((key) => previous[key] !== config[key])) refreshOwner();
    else broadcastState();
    await browser.storage.local.set({ [STORAGE_KEY]: config });
  };

  const handleCommand = async (cmd: UiCommand) => {
    switch (cmd.type) {
      case 'GET_STATE':
        broadcastState();
        break;
      case 'UPDATE_CONFIG':
        await persistConfig(cmd.patch);
        break;
      case 'PIN_TAB': {
        const previousOwner = ownerTabId();
        pinnedTabId = cmd.tabId;
        if (ownerTabId() !== previousOwner) refreshOwner();
        else broadcastState();
        break;
      }
      case 'PANIC':
        await persistConfig({
          legitMode: true,
          hudVisible: false,
          autoMove: false,
          premoveMode: 'off',
          puzzleMode: false,
        });
        for (const t of tabPorts.values()) {
          try {
            t.port.postMessage({ type: 'PANIC_CLEAR' });
          } catch {
            // Ignore disconnected port.
          }
        }
        break;
      case 'CLEAR_OVERLAY':
        sendToOwnerTab({ type: 'CLEAR_OVERLAY' });
        break;
      case 'REFRESH_BOARD':
        sendToOwnerTab({ type: 'REFRESH_BOARD' });
        break;
      case 'EXPLOIT':
        sendToOwnerTab({ type: 'EXPLOIT', action: cmd.action });
        break;
    }
  };

  const clearAnalysis = () => {
    // Only one owner and one request at a time. Arena shares the primary request ID.
    requestFenMap.clear();
    state.primaryPvs = [];
    state.primaryMove = null;
    state.primaryScore = null;
    state.arenaMove = null;
    state.arenaScore = null;
    state.ponderReply = null;
    state.premoveApproved = false;
    state.premoveReason = null;
    state.bookCandidates = [];
    state.lastQuality = null;
  };

  const refreshOwner = () => {
    const id = ownerTabId();
    const board = id === null ? undefined : lastBoardByTab.get(id);
    if (id !== null && board) {
      handleBoardState(id, board);
      return;
    }
    if (state.fen !== null) {
      state.fen = null;
      clearAnalysis();
      sendBridge({ type: 'stop' });
      wasmFallback.stop();
    }
    broadcastState();
  };

  const handleBoardState = (tabId: number, payload: BoardStatePayload) => {
    lastBoardByTab.set(tabId, payload);
    if (!configLoaded || ownerTabId() !== tabId) return;

    state.fen = payload.fen;
    state.turn = payload.turn;
    state.timeControl = payload.timeControl;
    clearAnalysis();

    const observing = payload.boardMode === 'observing';
    const analysis = payload.boardMode === 'analysis';
    const isMyTurn =
      config.playingAs === 'both' ||
      (config.playingAs === 'white' && payload.turn === 'w') ||
      (config.playingAs === 'black' && payload.turn === 'b') ||
      (config.playingAs === 'auto' && (analysis || payload.playingAs === payload.turn));
    const safeClocks = sanitizeClocks(payload.clocks);

    if (config.premoveMode !== 'off') {
      if (payload.gameOver) {
        state.premoveReason = null;
      } else if (config.legitMode) {
        state.premoveReason = 'legit_mode';
      } else if (analysis || observing || payload.boardMode !== 'playing') {
        state.premoveReason = 'live_board_only';
      } else if (config.playingAs === 'both') {
        state.premoveReason = 'playing_as_both';
      } else if (!shouldUseBridge()) {
        state.premoveReason = 'bridge_required';
      } else if (isMyTurn) {
        state.premoveReason = 'waiting_opponent_turn';
      } else {
        state.premoveReason =
          config.premoveMode === 'low_time' && !safeClocks ? 'pondering_untimed_safe' : 'pondering';
      }
    }

    if (
      payload.gameOver || config.legitMode || payload.boardMode === 'passive-observing' ||
      (observing && config.playingAs !== 'both')
    ) {
      sendBridge({ type: 'stop', tab_id: tabId });
      wasmFallback.stop();
      broadcastState();
      return;
    }

    const requestId = nextRequestId++;
    const analyzedFen = payload.fen;

    if (!isMyTurn) {
      wasmFallback.stop();
      sendBridge({ type: 'stop', tab_id: tabId });
      if (!analysis && !observing && shouldUseBridge() && (config.ponderPreview || config.premoveMode !== 'off')) {
        const premoveMode = toPremoveMode(config);
        if (
          premoveMode.mode === 'low_time' && payload.boardMode === 'playing' && payload.timeControl === 'bullet' &&
          config.primaryEngineId === 'drawfish' && config.strategy === 'best'
        ) {
          premoveMode.bullet_defense = true;
        }
        requestFenMap.set(requestId, analyzedFen);
        sendBridge({
          type: 'ponder',
          ...nativeOverrides(config, state.engines),
          request_id: requestId,
          tab_id: tabId,
          fen: payload.fen,
          clocks: safeClocks,
          premove_mode: premoveMode,
        });
      }
      broadcastState();
      return;
    }

    const timing = { plyCount: payload.plyCount, legalMoveCount: payload.legalMoveCount };
    const strategy = buildStrategySpec(config.strategy, config.primaryEngineId, payload.timeControl, timing);
    const arena = config.arenaEnabled
      ? buildStrategySpec(config.arenaStrategy, config.arenaEngineId, payload.timeControl, timing)
      : undefined;

    requestFenMap.set(requestId, analyzedFen);
    let sentToBridge = false;
    if (shouldUseBridge()) {
      wasmFallback.stop();
      sentToBridge = sendBridge({
        type: 'analyze',
        ...nativeOverrides(config, state.engines),
        request_id: requestId,
        tab_id: tabId,
        fen: payload.fen,
        history_uci: payload.historyUci ?? [],
        strategy,
        arena,
        clocks: safeClocks,
        // Never stall AutoMove for 30s on `go depth 26`; use timed search when AutoMove is active.
        continuous: config.continuousAnalysis && !config.autoMove,
        use_book: config.useBook,
        use_syzygy: config.useSyzygy,
        premove_mode: analysis || observing ? { mode: 'off' } : toPremoveMode(config),
        quality_enabled: config.moveQualityBadges,
        last_move:
          payload.prevFen && payload.lastMoveUci
            ? { prev_fen: payload.prevFen, played_uci: payload.lastMoveUci }
            : undefined,
      });
    } else {
      sendBridge({ type: 'stop', tab_id: tabId });
    }

    if (!sentToBridge && !shouldUseWasm()) {
      wasmFallback.stop();
      state.backend = 'offline';
    } else if (!sentToBridge) {
      state.backend = 'wasm';
      if (strategy.kind === 'cccp' || strategy.kind === 'random') {
        wasmFallback.stop();
        broadcastState();
        sendToOwnerTab({ type: 'LOCAL_STRATEGY', kind: strategy.kind, fen: analyzedFen, requestId });
        return;
      } else {
        const prof = TIME_CONTROL_PROFILES[config.profileAutoDetect ? payload.timeControl : 'rapid'];
        const movetimeMs = computeSearchMovetimeMs(config, prof.defaultMovetimeMs, timing);
        const isCurrent = () => requestFenMap.get(requestId) === analyzedFen && state.fen === analyzedFen;
        wasmFallback.search(analyzedFen, strategy, movetimeMs, {
          hashMb: config.wasmHashMb, maxMs: config.wasmMaxMs,
        }, {
          onHash: (hash) => {
            state.wasmHash = hash;
            broadcastState();
          },
          onInfo: (info) => {
            if (!isCurrent()) return;
            const existing = state.primaryPvs.filter((p) => p.multipv !== info.multipv);
            existing.push(info);
            existing.sort((a, b) => a.multipv - b.multipv);
            state.primaryPvs = existing;
            if (info.multipv === 1) {
              state.primaryScore = info.score;
              state.primaryMove = info.pv[0] ?? null;
            }
            broadcastState();
          },
          onDone: (bestMove, topPvs) => {
            if (!isCurrent()) return;
            state.primaryMove = bestMove;
            state.primaryPvs = topPvs;
            if (topPvs[0]) state.primaryScore = topPvs[0].score;
            sendToOwnerTab({
              type: 'RECOMMENDATION',
              fen: analyzedFen,
              requestId,
              uciMove: bestMove,
              source: 'engine',
              bookCandidates: [],
            });
            broadcastState();
          },
          onError: (err) => {
            if (!isCurrent()) return;
            state.backend = 'offline';
            addLog('warn', err);
            broadcastState();
          },
        });
      }
    }

    broadcastState();
  };

  browser.tabs?.onActivated?.addListener((info) => {
    if (tabPorts.has(info.tabId) && activeTabId !== info.tabId) {
      const previousOwner = ownerTabId();
      activeTabId = info.tabId;
      if (ownerTabId() !== previousOwner) refreshOwner();
      else broadcastState();
    }
  });

  browser.runtime.onConnect.addListener((port) => {
    if (port.name === 'cratemate-sidepanel') {
      panelPorts.add(port);
      port.postMessage({ type: 'STATE_UPDATE', state });
      port.onMessage.addListener((msg) => void handleCommand(msg as UiCommand));
      port.onDisconnect.addListener(() => panelPorts.delete(port));
      return;
    }

    if (port.name === 'cratemate-tab') {
      const tabId = port.sender?.tab?.id ?? -1;
      if (tabId < 0) return;
      const previousOwner = ownerTabId();
      // A navigation can connect the new document before the old port disconnects.
      const replacingOwner = lastBoardByTab.delete(tabId) && previousOwner === tabId;
      tabPorts.set(tabId, {
        tabId,
        title: port.sender?.tab?.title ?? 'Chess.com',
        url: port.sender?.tab?.url ?? '',
        port,
      });
      if (activeTabId === null || port.sender?.tab?.active) activeTabId = tabId;

      port.onMessage.addListener((raw: any) => {
        if (tabPorts.get(tabId)?.port !== port) return;
        if (raw?.type === 'BOARD_STATE') {
          handleBoardState(tabId, raw.payload);
        } else if (raw?.type === 'LOG') {
          addLog(raw.level ?? 'info', String(raw.message ?? ''));
          broadcastState();
        } else {
          void handleCommand(raw as UiCommand);
        }
      });

      port.onDisconnect.addListener(() => {
        if (tabPorts.get(tabId)?.port !== port) return;
        const wasOwner = ownerTabId() === tabId;
        tabPorts.delete(tabId);
        lastBoardByTab.delete(tabId);
        if (pinnedTabId === tabId) pinnedTabId = null;
        if (activeTabId === tabId) activeTabId = tabPorts.keys().next().value ?? null;
        if (wasOwner) refreshOwner();
        else broadcastState();
      });
      if (replacingOwner || ownerTabId() !== previousOwner) refreshOwner();
      else broadcastState();
    }
  });

  void (async () => {
    const stored = await browser.storage.local.get(STORAGE_KEY);
    if (stored?.[STORAGE_KEY]) {
      config = normalizeConfig(stored[STORAGE_KEY] as Partial<CratemateConfig>);
      state.config = config;
    }
    configLoaded = true;
    state.backend = resolveBackend();
    refreshOwner();
    connectBridge();
  })();
});
