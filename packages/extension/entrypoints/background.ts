import {
  DEFAULT_CONFIG,
  TIME_CONTROL_PROFILES,
  toPremoveMode,
  type ClientMessage,
  type ClockState,
  type CratemateConfig,
  type ServerMessage,
  type StrategyKind,
  type StrategySpec,
  type TimeControlCategory,
} from '@cratemate/shared';
import { WasmFallbackEngine } from '../src/fallback/wasm-engine';
import type { LogEntry, SharedState, UiCommand } from '../src/ui/messages';

const STORAGE_KEY = 'cratemate_config_v1';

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
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 500;
  let nextRequestId = 1;
  let activeTabId: number | null = null;
  let pinnedTabId: number | null = null;
  const tabPorts = new Map<number, TabInfo>();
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
        t.port.postMessage(msg);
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

  const buildStrategySpec = (kind: StrategyKind, engineId: string, tc: TimeControlCategory): StrategySpec => {
    const prof = config.profileAutoDetect ? TIME_CONTROL_PROFILES[tc] : TIME_CONTROL_PROFILES.rapid;
    switch (kind) {
      case 'best':
        return { kind: 'best', engine_id: engineId, limits: { movetime_ms: prof.defaultMovetimeMs, multipv: Math.max(1, config.multiPvArrows) } };
      case 'elo_capped':
        return { kind: 'elo_capped', engine_id: engineId, elo: config.eloCap, limits: { movetime_ms: prof.defaultMovetimeMs } };
      case 'drawfish':
        return { kind: 'drawfish', engine_id: 'drawfish', limits: { movetime_ms: prof.defaultMovetimeMs, multipv: Math.max(1, config.multiPvArrows) } };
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
        return { kind: 'equalizer', engine_id: engineId, max_multipv: config.equalizerMaxMultiPv, limits: { movetime_ms: prof.defaultMovetimeMs } };
      case 'humanized_top_n':
        return {
          kind: 'humanized_top_n',
          engine_id: engineId,
          top_n: config.humanizedTopN,
          threshold_cp: config.humanizedThresholdCp,
          temperature: config.humanizedTemperature,
          limits: { movetime_ms: prof.defaultMovetimeMs },
        };
      case 'cccp':
        return { kind: 'cccp' };
      case 'random':
        return { kind: 'random' };
    }
  };

  const sendBridge = (msg: ClientMessage): boolean => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  };

  const handleBridgeMessage = (msg: ServerMessage) => {
    switch (msg.type) {
      case 'ready':
        state.bridgeConnected = true;
        state.backend = 'rust';
        state.engines = msg.engines;
        state.hasBook = msg.has_book;
        state.hasSyzygy = msg.has_syzygy;
        addLog('info', `Connected to Rust bridge (${msg.engines.length} engines)`);
        broadcastState();
        break;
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
          state.ponderReply = msg.pv[1];
          state.premoveApproved = false;
          state.premoveReason = 'preview';
          broadcastState();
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
          replyMove: msg.reply_move,
          approved: msg.approved,
          reason: msg.reason,
        });
        broadcastState();
        break;
      }
      case 'move_quality': {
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

  const connectBridge = () => {
    try {
      ws?.close();
    } catch {
      // Ignore close errors.
    }
    try {
      const socket = new WebSocket(config.bridgeUrl);
      ws = socket;

      socket.onopen = () => {
        backoffMs = 500;
        wasmFallback.stop();
        socket.send(
          JSON.stringify({
            type: 'hello',
            auth_token: config.bridgeAuthToken || undefined,
            client_version: '0.1.0',
          } satisfies ClientMessage),
        );
      };

      socket.onmessage = (ev) => {
        try {
          handleBridgeMessage(JSON.parse(String(ev.data)) as ServerMessage);
        } catch {
          // Ignore invalid JSON.
        }
      };

      socket.onclose = () => {
        state.bridgeConnected = false;
        state.backend = config.wasmFallbackEnabled ? 'wasm' : 'offline';
        broadcastState();
        scheduleReconnect();
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      state.bridgeConnected = false;
      state.backend = config.wasmFallbackEnabled ? 'wasm' : 'offline';
      broadcastState();
      scheduleReconnect();
    }
  };

  const persistConfig = async (patch: Partial<CratemateConfig>) => {
    const prevUrl = config.bridgeUrl;
    config = { ...config, ...patch };
    if (patch.legitMode) {
      config.autoMove = false;
      config.premoveMode = 'off';
      config.puzzleMode = false;
      sendBridge({ type: 'stop' });
      wasmFallback.stop();
    }
    state.config = config;
    if (!state.bridgeConnected) {
      state.backend = config.wasmFallbackEnabled ? 'wasm' : 'offline';
    }
    await browser.storage.local.set({ [STORAGE_KEY]: config });
    if (patch.bridgeUrl && patch.bridgeUrl !== prevUrl) {
      connectBridge();
    }
    broadcastState();
  };

  const handleCommand = async (cmd: UiCommand) => {
    switch (cmd.type) {
      case 'GET_STATE':
        broadcastState();
        break;
      case 'UPDATE_CONFIG':
        await persistConfig(cmd.patch);
        break;
      case 'PIN_TAB':
        pinnedTabId = cmd.tabId;
        broadcastState();
        break;
      case 'PANIC':
        sendBridge({ type: 'stop' });
        wasmFallback.stop();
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

  const handleBoardState = (
    tabId: number,
    payload: {
      fen: string;
      turn: 'w' | 'b';
      playingAs: 'w' | 'b' | null;
      gameOver: boolean;
      clocks: ClockState | null;
      timeControl: TimeControlCategory;
      prevFen: string | null;
      lastMoveUci: string | null;
      plyCount: number;
    },
  ) => {
    if (ownerTabId() !== tabId) return;

    state.fen = payload.fen;
    state.turn = payload.turn;
    state.timeControl = payload.timeControl;
    state.primaryPvs = [];
    state.primaryMove = null;
    state.arenaMove = null;
    state.ponderReply = null;
    state.premoveApproved = false;
    state.bookCandidates = [];

    if (payload.gameOver || config.legitMode) {
      sendBridge({ type: 'stop', tab_id: tabId });
      wasmFallback.stop();
      broadcastState();
      return;
    }

    const isMyTurn =
      config.playingAs === 'both' ||
      (config.playingAs === 'white' && payload.turn === 'w') ||
      (config.playingAs === 'black' && payload.turn === 'b') ||
      (config.playingAs === 'auto' && (!payload.playingAs || payload.playingAs === payload.turn));

    const requestId = nextRequestId++;

    if (!isMyTurn) {
      // Opponent's turn: run Ponder / Premove verification if enabled.
      if (config.ponderPreview || config.premoveMode !== 'off') {
        sendBridge({
          type: 'ponder',
          request_id: requestId,
          tab_id: tabId,
          fen: payload.fen,
          clocks: payload.clocks ?? undefined,
          premove_mode: toPremoveMode(config),
        });
      } else {
        sendBridge({ type: 'stop', tab_id: tabId });
      }
      broadcastState();
      return;
    }

    const strategy = buildStrategySpec(config.strategy, config.primaryEngineId, payload.timeControl);
    const arena = config.arenaEnabled
      ? buildStrategySpec(config.arenaStrategy, config.arenaEngineId, payload.timeControl)
      : undefined;

    const sentToBridge = sendBridge({
      type: 'analyze',
      request_id: requestId,
      tab_id: tabId,
      fen: payload.fen,
      history_uci: [],
      strategy,
      arena,
      clocks: payload.clocks ?? undefined,
      continuous: config.continuousAnalysis,
      use_book: config.useBook,
      use_syzygy: config.useSyzygy,
      premove_mode: toPremoveMode(config),
      quality_enabled: config.moveQualityBadges,
      last_move:
        payload.prevFen && payload.lastMoveUci
          ? { prev_fen: payload.prevFen, played_uci: payload.lastMoveUci }
          : undefined,
    });

    if (!sentToBridge && config.wasmFallbackEnabled) {
      if (strategy.kind === 'cccp' || strategy.kind === 'random') {
        sendToOwnerTab({ type: 'LOCAL_STRATEGY', kind: strategy.kind });
      } else {
        const prof = TIME_CONTROL_PROFILES[payload.timeControl];
        wasmFallback.search(payload.fen, strategy, prof.defaultMovetimeMs, {
          onInfo: (info) => {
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
            state.primaryMove = bestMove;
            state.primaryPvs = topPvs;
            if (topPvs[0]) state.primaryScore = topPvs[0].score;
            sendToOwnerTab({
              type: 'RECOMMENDATION',
              uciMove: bestMove,
              source: 'engine',
              bookCandidates: [],
            });
            broadcastState();
          },
          onError: (err) => {
            addLog('warn', err);
            broadcastState();
          },
        });
      }
    }

    broadcastState();
  };

  browser.tabs?.onActivated?.addListener((info) => {
    if (tabPorts.has(info.tabId)) {
      activeTabId = info.tabId;
      broadcastState();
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
      tabPorts.set(tabId, {
        tabId,
        title: port.sender?.tab?.title ?? 'Chess.com',
        url: port.sender?.tab?.url ?? '',
        port,
      });
      if (activeTabId === null) activeTabId = tabId;
      port.postMessage({ type: 'STATE_UPDATE', state });

      port.onMessage.addListener((raw: any) => {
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
        tabPorts.delete(tabId);
        if (pinnedTabId === tabId) pinnedTabId = null;
        if (activeTabId === tabId) activeTabId = tabPorts.keys().next().value ?? null;
        broadcastState();
      });
      broadcastState();
    }
  });

  void (async () => {
    const stored = await browser.storage.local.get(STORAGE_KEY);
    if (stored?.[STORAGE_KEY]) {
      config = { ...DEFAULT_CONFIG, ...(stored[STORAGE_KEY] as Partial<CratemateConfig>) };
      state.config = config;
    }
    connectBridge();
  })();
});
