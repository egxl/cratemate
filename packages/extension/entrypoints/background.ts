import {
  DEFAULT_CONFIG, STARTING_FEN, applyLearningPreset, classifyMoveTs, isCheckmate, isTerminal,
  negateScore, parseFen, resolveEffectiveMode, scoreWinPercent, tagMistakeMotif, type PvSummary,
  TIME_CONTROL_PROFILES,
  normalizeConfig,
  resolvePonderEngineId,
  toPremoveMode,
  type ClientMessage,
  type CratemateConfig,
  type ServerMessage,
  type StrategyKind,
  type StrategySpec,
  type TimeControlCategory,
} from '@cratemate/shared';
import { nativeOverrides } from '../src/resources';
import extensionPackage from '../package.json';
import { computeSearchMovetimeMs } from '../src/chesscom/search-timing';
import { WasmFallbackEngine } from '../src/fallback/wasm-engine';
import { ExerciseController } from '../src/learning/exercises';
import { projectMainRenderPayload, projectUiState } from '../src/learning/projection';
import { EngineScheduler, type EngineJob, type EngineResult, type EngineRoute, type FenEvaluation } from '../src/learning/scheduler';
import { LearningSession, type LearningPly } from '../src/learning/session';
import { LearningStorage } from '../src/learning/storage';
import { createInitialLearningState, createInitialSharedState, type BoardStatePayload, type LogEntry, type SharedState, type UiCommand } from '../src/ui/messages';

const STORAGE_KEY = 'cratemate_config_v1';
const ANALYSIS_KEYS: (keyof CratemateConfig)[] = [
  'backendPreference', 'strategy', 'primaryEngineId', 'eloCap', 'humanizedTopN', 'humanizedThresholdCp',
  'humanizedTemperature', 'equalizerMaxMultiPv', 'worstfishPerMoveMs', 'worstfishMinMs',
  'worstfishMaxMs', 'continuousAnalysis', 'useBook', 'useSyzygy', 'wasmFallbackEnabled',
  'nativeThreads', 'nativeHashMb', 'nativeMaxMs', 'wasmHashMb', 'wasmMaxMs',
  'arenaEnabled', 'arenaEngineId', 'arenaStrategy', 'playingAs', 'ponderPreview',
  'premoveMode', 'premoveMinGapCp', 'premoveLowTimeMs', 'profileAutoDetect',
  'multiPvArrows', 'moveQualityBadges', 'legitMode', 'autoMove',
  ...(Object.keys(DEFAULT_CONFIG) as (keyof CratemateConfig)[]).filter(key => key.startsWith('learning')),
];

const boardClueKeys = [
  'learningBoardVision', 'learningControlHeatmap', 'learningTabooSquares', 'learningDestinationSee',
  'learningHoverInspector', 'learningSoleDefenderWarning', 'learningOpponentIntent',
  'learningOverloadAlignment', 'learningKnightForkMagnets', 'learningPieceTrapRadar',
  'learningBatteryDiscovery', 'learningLpdoHarmony', 'learningOpenHighways', 'learningCheckmatePatterns',
  'learningPositionalRadar', 'learningEndgameGeometry', 'learningTarraschBlockade', 'learningWeakestTarget',
  'learningPawnStormHooks', 'learningSleepingPieces', 'learningPawnBreaks', 'learningColorComplexHoles',
  'learningCenterTugOfWar',
] as const;

type RuntimePort = ReturnType<typeof browser.runtime.connect>;

interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  port: RuntimePort;
}

function validBoardMessage(value: unknown): value is BoardStatePayload {
  if (!value || typeof value !== 'object') return false;
  const board = value as BoardStatePayload;
  const uci = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
  const fen = (input: unknown) => typeof input === 'string' && input.length < 128 && parseFen(input);
  const parsed = fen(board.fen);
  return !!parsed && parsed.turn === board.turn &&
    (board.playingAs === null || board.playingAs === 'w' || board.playingAs === 'b') &&
    ['playing', 'analysis', 'observing', 'passive-observing'].includes(board.boardMode) &&
    typeof board.gameOver === 'boolean' &&
    Object.prototype.hasOwnProperty.call(TIME_CONTROL_PROFILES, board.timeControl) &&
    Number.isInteger(board.plyCount) && board.plyCount >= 0 && board.plyCount <= 2048 &&
    (board.legalMoveCount === undefined || (Number.isInteger(board.legalMoveCount) &&
      board.legalMoveCount >= 0 && board.legalMoveCount <= 256)) &&
    (board.clocks === null || (!!board.clocks && typeof board.clocks === 'object' &&
      Number.isFinite(board.clocks.wtime_ms) && Number.isFinite(board.clocks.btime_ms) &&
      (board.clocks.winc_ms === undefined || Number.isFinite(board.clocks.winc_ms)) &&
      (board.clocks.binc_ms === undefined || Number.isFinite(board.clocks.binc_ms)))) &&
    (board.prevFen === null || !!fen(board.prevFen)) &&
    (board.lastMoveUci === null || (typeof board.lastMoveUci === 'string' && uci.test(board.lastMoveUci))) &&
    Array.isArray(board.historyUci) && board.historyUci.length <= 2048 &&
    board.historyUci.every(move => typeof move === 'string' && uci.test(move)) &&
    [board.gameId, board.boardInstanceId].every(id =>
      id === undefined || (typeof id === 'string' && id.length <= 256)) &&
    (board.historyFingerprint === undefined ||
      (typeof board.historyFingerprint === 'string' && board.historyFingerprint.length <= 20_000)) &&
    (board.eventKind === undefined || ['move', 'load', 'reset', 'navigation', 'flip', 'sync'].includes(board.eventKind));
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

  const state = createInitialSharedState(config);
  const sessions = new Map<number, LearningSession>();
  const privateRequests = new Map<number, (message: ServerMessage) => void>();
  let socketEpoch = 0;
  let configWrites = Promise.resolve();
  let learningOwner: number | null = null;
  let waitForFreshBoard = false;
  let lastRequestTab: number | null = null;
  let refreshRequested = false;
  let pendingStartupPanic = false;
  let initialize: Promise<void>;
  const storage = new LearningStorage(browser.storage.local, () => broadcastState());
  const scheduler = new EngineScheduler(executeLearningJob);
  const exercises = new ExerciseController(storage, scheduler, () => broadcastState());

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
    const owner = ownerTabId();
    const session = owner === null ? undefined : sessions.get(owner);
    const runtime = session?.state ?? createInitialLearningState(config);
    state.learning = exercises.project({
      ...runtime, boardMode: state.boardMode, effectiveMode: resolveEffectiveMode(config, state.boardMode),
    });
    if (state.learning.effectiveMode.learningFeaturesActive) {
      state.lastQuality = config.learningMoveQuality ? session?.currentQuality ?? null : null;
    }
    const msg = { type: 'STATE_UPDATE', state: projectUiState(state) };
    for (const t of tabPorts.values()) {
      try {
        t.port.postMessage({ type: 'MAIN_STATE_UPDATE', payload: projectMainRenderPayload(state, t.tabId === owner) });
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

  const chooseEvaluation = (bestUci: string | null, lines: PvSummary[], source: FenEvaluation['source']): FenEvaluation => {
    const pv1 = lines.find(line => line.multipv === 1);
    const pv2 = lines.find(line => line.multipv === 2 && line.depth === pv1?.depth);
    return { bestUci, pv1, pv2, depth: pv1?.depth ?? 0, source };
  };

  function executeLearningJob(job: EngineJob, route: EngineRoute, signal: AbortSignal, scopedStop: boolean): Promise<EngineResult> {
    const movetimeMs = job.movetimeMs ?? 250;
    const multipv = job.multipv ?? 1;
    const strategy: StrategySpec = {
      kind: 'best', engine_id: 'stockfish', limits: { movetime_ms: movetimeMs, multipv },
    };
    const streamed = new Map<number, PvSummary>();
    let bookStatus: EngineResult['bookStatus'];
    let tb: FenEvaluation['tb'];
    const publishInfo = (source: FenEvaluation['source'], line?: PvSummary) => {
      if (signal.aborted || !job.onUpdate) return;
      if (line) streamed.set(line.multipv, line);
      const best = streamed.get(1)?.pv[0] ?? null;
      if (!best && !tb && !bookStatus) return;
      job.onUpdate({ ...chooseEvaluation(best, [...streamed.values()], source), tb }, bookStatus);
    };
    if (route === 'wasm') {
      return new Promise(resolve => {
        const finish = (result: EngineResult) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          resolve(result);
        };
        const abort = () => { wasmFallback.stop(); finish({}); };
        const timer = setTimeout(abort, movetimeMs + 12_000);
        signal.addEventListener('abort', abort, { once: true });
        wasmFallback.search(job.fen, strategy, movetimeMs, {
          hashMb: config.wasmHashMb, maxMs: config.wasmMaxMs, multipv,
        }, {
          onHash: hash => { state.wasmHash = hash; },
          onInfo: info => publishInfo('stockfish_wasm', info),
          onDone: (best, lines) => finish({ evaluation: chooseEvaluation(best, lines, 'stockfish_wasm') }),
          onError: error => { addLog('warn', error); finish({}); },
        });
      });
    }

    return new Promise(resolve => {
      const requestId = nextRequestId++;
      const resource = nativeOverrides(config, state.engines);
      const base = {
        request_id: requestId, tab_id: job.tabId, fen: job.fen, hash_mb: resource.hash_mb,
        max_movetime_ms: Math.min(resource.max_movetime_ms ?? movetimeMs, movetimeMs),
      };
      const finish = (result: EngineResult) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        privateRequests.delete(requestId);
        resolve(result);
      };
      const cancel = () => {
        if (!scopedStop && state.bridgeConnected) return;
        if (scopedStop) sendBridge({ type: 'stop', tab_id: job.tabId, request_id: requestId });
        finish({});
      };
      const timer = setTimeout(() => finish({}), movetimeMs + 5_000);
      signal.addEventListener('abort', cancel, { once: true });
      privateRequests.set(requestId, message => {
        switch (message.type) {
          case 'learning_meta':
            tb = message.tb;
            bookStatus = message.book_status;
            publishInfo('stockfish_native');
            break;
          case 'engine_info':
            if (message.role === 'primary' && !message.is_bound) {
              streamed.set(message.multipv, message);
              publishInfo('stockfish_native', message);
            }
            break;
          case 'recommendation':
            if (message.role === 'primary') finish({ bookStatus, evaluation: {
              ...chooseEvaluation(message.uci_move, message.top_pvs ?? [...streamed.values()], 'stockfish_native'), tb,
            } });
            break;
          case 'practice_result':
            if (message.fen === job.fen) finish({ evaluation: {
              ...chooseEvaluation(message.lines[0]?.pv[0] ?? null, message.lines, 'stockfish_native'), tb: message.tb,
            } });
            break;
          case 'move_quality':
            if (message.ply_fen === job.fen && message.played_uci === job.playedUci &&
              (message.prev_fen === undefined || message.prev_fen === job.prevFen)) finish({ quality: message });
            break;
          case 'job_status':
          case 'error':
            finish({});
            break;
        }
      });
      let message: ClientMessage;
      if (route === 'grade_move' && job.prevFen && job.playedUci) {
        message = { ...base, type: 'grade_move', last_move: { prev_fen: job.prevFen, played_uci: job.playedUci } };
      } else if (route === 'practice_eval') {
        message = { ...base, type: 'practice_eval', multipv };
      } else {
        message = {
          ...base, threads: resource.threads, type: 'analyze', history_uci: [], strategy, continuous: false,
          use_book: false, use_syzygy: false, premove_mode: { mode: 'off' }, quality_enabled: false,
          ...(route === 'learning_analyze' ? { learning_mode: true } : {}),
        };
      }
      if (!sendBridge(message)) finish({});
    });
  }

  const finishPrivateRequests = () => {
    for (const [request_id, receive] of privateRequests) {
      receive({ type: 'job_status', request_id, status: 'cancelled', reason: 'Stopped' });
    }
  };

  const stopSearches = () => {
    scheduler.cancelAll();
    sendBridge({ type: 'stop' });
    wasmFallback.stop();
    finishPrivateRequests();
  };

  const configureScheduler = () => scheduler.configure(state.backend, state.bridgeCapabilities, socketEpoch);

  const reportEngineError = (error: unknown) => {
    addLog('warn', `Learning engine unavailable: ${String(error)}`);
    broadcastState();
  };

  const gradeLearningPly = async (tabId: number, session: LearningSession, ply: LearningPly) => {
    const evaluate = async (fen: string, multipv: number) => scheduler.getCached(fen) ??
      (await scheduler.schedule({
        key: `grade-eval:${fen}:${multipv}`, tabId, fen, multipv, movetimeMs: 250,
        priority: 'interrupted_grade', kind: 'practice_eval',
      }))?.evaluation;
    if (state.backend === 'rust' && state.bridgeCapabilities.includes('grade_v1')) {
      const result = await scheduler.schedule({
        key: ply.key, fen: ply.fen, tabId, kind: 'grade_move', priority: 'interrupted_grade',
        prevFen: ply.prevFen, playedUci: ply.uci,
      });
      const quality = result?.quality;
      if (quality && config.learningMode && !config.legitMode) {
        const before = quality.eval_before;
        const after = quality.eval_after && negateScore(quality.eval_after);
        const motif = before && after ? tagMistakeMotif(ply.prevFen, ply.uci, quality.best_uci, before, after) : undefined;
        session.grade(ply.key, {
          classification: quality.classification,
          rawWinProbLoss: before && after ? Math.max(0, scoreWinPercent(before) - scoreWinPercent(after)) : quality.win_prob_loss,
          winProbLoss: quality.win_prob_loss, bestUci: quality.best_uci, motif,
        }, quality.eval_after);
        broadcastState();
        return;
      }
    }
    if (!session.ledger.has(ply.key) || !config.learningMode || config.legitMode) return;
    const before = await evaluate(ply.prevFen, 2);
    if (!before?.pv1 || !session.ledger.has(ply.key) || !config.learningMode || config.legitMode) return;
    const board = parseFen(ply.fen)!;
    const after = isTerminal(board)
      ? isCheckmate(board) ? { type: 'mate' as const, value: 0 } : { type: 'cp' as const, value: 0 }
      : (await evaluate(ply.fen, 1))?.pv1?.score;
    if (!after || !config.learningMode || config.legitMode) return;
    session.grade(ply.key, classifyMoveTs(ply.prevFen, ply.uci, before.bestUci,
      before.pv1.score, before.pv2?.score, negateScore(after)), after);
    broadcastState();
  };

  const handleBridgeMessage = (msg: ServerMessage) => {
    const privateRequest = 'request_id' in msg && msg.request_id !== undefined
      ? privateRequests.get(msg.request_id) : undefined;
    if (privateRequest) {
      privateRequest(msg);
      return;
    }
    const mode = resolveEffectiveMode(config, state.boardMode);
    if (mode.automationLocked && ['engine_info', 'recommendation', 'premove_verdict', 'move_quality'].includes(msg.type)) return;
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
        state.bridgeCapabilities = msg.capabilities ?? [];
        state.engines = msg.engines;
        state.hasBook = msg.has_book;
        state.hasSyzygy = msg.has_syzygy;
        state.backend = resolveBackend();
        configureScheduler();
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
    state.bridgeCapabilities = [];
    socketEpoch++;
    finishPrivateRequests();
    state.backend = resolveBackend();
    configureScheduler();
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
            client_version: extensionPackage.version,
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
    const wasLocked = resolveEffectiveMode(previous, state.boardMode).automationLocked;
    const locked = resolveEffectiveMode(config, state.boardMode).automationLocked;
    if (wasLocked && !locked) waitForFreshBoard = true;
    if (wasLocked !== locked || previous.legitMode !== config.legitMode) stopSearches();
    if (config.legitMode || (previous.learningMode && !config.learningMode)) void exercises.onLiveMove();
    state.config = config;
    const reconnect =
      previous.bridgeUrl !== config.bridgeUrl || previous.bridgeAuthToken !== config.bridgeAuthToken;
    if (reconnect) {
      bridgeDisconnected();
      connectBridge();
    } else {
      state.backend = resolveBackend();
      configureScheduler();
      if (previous.backendPreference !== config.backendPreference) {
        if (config.backendPreference === 'wasm') sendBridge({ type: 'stop' });
        else wasmFallback.stop();
      }
    }
    if (reconnect || ANALYSIS_KEYS.some((key) => previous[key] !== config[key])) refreshOwner();
    else broadcastState();
    updateExerciseClues();
    if (waitForFreshBoard) requestBoardRefresh();
    const saved = config;
    configWrites = configWrites.then(() => browser.storage.local.set({ [STORAGE_KEY]: saved })).catch(error => {
      addLog('error', `Could not save settings: ${String(error)}`);
      broadcastState();
    });
    await configWrites;
  };

  const exerciseClues = () => {
    const mode = resolveEffectiveMode(config, state.boardMode);
    if (config.legitMode || !state.fen) return [];
    const clues: string[] = [];
    if (config.evalBarEnabled && state.primaryScore) clues.push('evaluation');
    if (config.renderThreats || (mode.learningFeaturesActive && boardClueKeys.some(key => config[key]))) clues.push('board clues');
    if (!mode.maskSolutions && config.multiPvArrows > 0 && state.primaryMove) clues.push('engine arrows');
    if (state.learning.hintData) clues.push('hint');
    const review = state.learning.lastPlayerMoveReview;
    if (state.learning.previewReviewId || (review?.bestSan && (review.prevFen !== state.fen ||
      config.learningMissedMoveDisplay === 'text_only'))) clues.push('move review');
    return clues;
  };

  const updateExerciseClues = () => exercises.expose(exerciseClues());

  const handleExercise = async (cmd: UiCommand) => {
    const owner = ownerTabId();
    if (config.legitMode || !config.learningMode) return;
    const board = owner === null ? undefined : lastBoardByTab.get(owner);
    const session = owner === null ? undefined : sessions.get(owner);
    const review = cmd.type === 'START_EXERCISE' && cmd.reviewId
      ? session?.ledger.get(cmd.reviewId) : undefined;
    const root = board && {
      fen: review?.prevFen ?? board.fen, gameId: session?.state.gameId ?? board.gameId ?? 'live',
      branch: session?.currentPly?.key ?? 'live', ply: review ? review.ply - 1 : board.plyCount,
      historyUci: board.historyUci.slice(0, review ? review.ply - 1 : board.plyCount),
      side: review?.side ?? board.playingAs ?? board.turn,
    };
    try {
      let exerciseCommand = cmd;
      if (cmd.type === 'START_EXERCISE' && review && root) exerciseCommand = { ...cmd, root };
      if (cmd.type === 'SAVE_REPERTOIRE_LINE' && cmd.moves.length === 0 && board?.historyUci.length) {
        exerciseCommand = { ...cmd, originFen: STARTING_FEN, moves: [...board.historyUci] };
      }
      await exercises.handle(exerciseCommand, {
        root, tabId: owner ?? 0, beforeFen: session?.currentPly?.prevFen, lastMove: session?.currentPly?.uci,
        clues: exerciseClues(),
      });
    } catch (error) {
      addLog('warn', error instanceof Error ? error.message : String(error));
      broadcastState();
    }
  };

  const requestBoardRefresh = () => {
    refreshRequested = true;
    sendToOwnerTab({ type: 'REFRESH_BOARD' });
  };

  const handleCommand = async (cmd: UiCommand) => {
    if (cmd.type === 'PANIC') {
      pendingStartupPanic = !configLoaded;
      for (const t of tabPorts.values()) {
        try { t.port.postMessage({ type: 'PANIC_CLEAR' }); } catch { /* Disconnected port. */ }
      }
      stopSearches();
    }
    if (!configLoaded && cmd.type !== 'GET_STATE') await initialize;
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
        pendingStartupPanic = false;
        await persistConfig({ legitMode: true });
        break;
      case 'EXIT_LEGIT':
        await persistConfig({ legitMode: false });
        break;
      case 'TOGGLE_LEARNING':
        await persistConfig(config.learningMode ? { learningMode: false } : { learningMode: true, legitMode: false });
        break;
      case 'APPLY_LEARNING_PRESET': {
        const preset = applyLearningPreset(cmd.preset);
        const learningSettings = Object.fromEntries(Object.entries(preset).filter(([key]) => key.startsWith('learning')));
        await persistConfig(learningSettings);
        break;
      }
      case 'REQUEST_HINT': {
        const id = ownerTabId();
        const session = id === null ? undefined : sessions.get(id);
        if (session?.requestHint(state.primaryMove)) {
          broadcastState();
          updateExerciseClues();
        }
        break;
      }
      case 'PREVIEW_MISSED_MOVE': {
        const id = ownerTabId();
        if (id !== null) sessions.get(id)?.preview(cmd.reviewId);
        broadcastState();
        updateExerciseClues();
        break;
      }
      case 'CLEAR_LEARNING_DATA':
        if (cmd.scope === 'practice') await exercises.onLiveMove();
        await storage.clear(cmd.scope);
        break;
      case 'PREMOVE_STOP':
        await persistConfig({ premoveMode: cmd.mode?.mode ?? 'off' });
        break;
      case 'CLEAR_OVERLAY':
        sendToOwnerTab({ type: 'CLEAR_OVERLAY' });
        break;
      case 'REFRESH_BOARD':
        requestBoardRefresh();
        break;
      case 'EXPLOIT':
        if (!resolveEffectiveMode(config, state.boardMode).automationLocked) {
          sendToOwnerTab({ type: 'EXPLOIT', action: cmd.action });
        }
        break;
      default:
        await handleExercise(cmd);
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
      if (waitForFreshBoard) {
        state.boardMode = board.boardMode;
        sessions.get(id)?.configure(config, storage.history);
        clearAnalysis();
        broadcastState();
      } else {
        handleBoardState(id, board, true);
      }
      return;
    }
    lastRequestTab = null;
    if (learningOwner !== null) {
      learningOwner = null;
      void exercises.onLiveMove();
    }
    if (state.fen !== null) {
      state.fen = null;
      clearAnalysis();
      stopSearches();
    }
    broadcastState();
  };

  const handleBoardState = (tabId: number, payload: BoardStatePayload, refresh = false) => {
    const previous = lastBoardByTab.get(tabId);
    lastBoardByTab.set(tabId, payload);
    if (!configLoaded) return;
    let session = sessions.get(tabId);
    if (!session || (payload.gameId !== undefined && session.state.gameId !== payload.gameId)) {
      session = new LearningSession(config, summary => { void storage.saveGame(summary); });
      sessions.set(tabId, session);
    }
    session.configure(config, storage.history);
    const ply = refresh && previous === payload && session.state.gameId ? undefined : session.updateBoard(payload);
    if (ownerTabId() !== tabId) return;
    const ownerChanged = learningOwner !== null && learningOwner !== tabId;
    learningOwner = tabId;
    const mode = resolveEffectiveMode(config, payload.boardMode);
    const fresh = (waitForFreshBoard || refreshRequested) && !refresh;
    if (fresh) {
      waitForFreshBoard = false;
      refreshRequested = false;
    }
    state.boardMode = payload.boardMode;
    if (!ownerChanged && !refresh && !fresh && lastRequestTab === tabId && previous?.fen === payload.fen &&
      previous.plyCount === payload.plyCount && previous.gameOver === payload.gameOver &&
      previous.boardMode === payload.boardMode && previous.playingAs === payload.playingAs &&
      previous.gameId === payload.gameId && previous.boardInstanceId === payload.boardInstanceId &&
      payload.eventKind !== 'reset') {
      broadcastState();
      return;
    }
    lastRequestTab = tabId;
    state.fen = payload.fen;
    state.turn = payload.turn;
    state.timeControl = payload.timeControl;
    clearAnalysis();
    const generation = scheduler.nextGeneration();
    if (ownerChanged || (payload.boardMode === 'playing' && (ply ||
      (previous && payload.gameId !== previous.gameId)))) void exercises.onLiveMove();

    const observing = payload.boardMode === 'observing';
    const analysis = payload.boardMode === 'analysis';
    const isMyTurn =
      config.playingAs === 'both' ||
      (config.playingAs === 'white' && payload.turn === 'w') ||
      (config.playingAs === 'black' && payload.turn === 'b') ||
      (config.playingAs === 'auto' && (analysis || payload.playingAs === payload.turn));
    const safeClocks = sanitizeClocks(payload.clocks);

    if (mode.learningFeaturesActive) {
      configureScheduler();
      const cached = scheduler.getCached(payload.fen);
      const applyEvaluation = (evaluation: FenEvaluation, bookStatus?: EngineResult['bookStatus']) => {
        if (ownerTabId() !== tabId || lastBoardByTab.get(tabId)?.fen !== payload.fen ||
          !resolveEffectiveMode(config, state.boardMode).learningFeaturesActive) return;
        if (!evaluation.pv1 && state.primaryPvs.length) {
          session.updateEngine({ tb: evaluation.tb, bookStatus });
          broadcastState();
          return;
        }
        const lines = [evaluation.pv1, evaluation.pv2].filter((line): line is PvSummary => !!line);
        state.primaryMove = evaluation.bestUci;
        state.primaryScore = evaluation.pv1?.score ?? null;
        state.primaryPvs = lines;
        session.updateEngine({ pvs: lines, score: state.primaryScore, tb: evaluation.tb, bookStatus });
        broadcastState();
        updateExerciseClues();
      };
      if (!payload.gameOver && payload.boardMode !== 'passive-observing' && isMyTurn) {
        const timing = { plyCount: payload.plyCount, legalMoveCount: payload.legalMoveCount };
        const profile = TIME_CONTROL_PROFILES[config.profileAutoDetect ? payload.timeControl : 'rapid'];
        void scheduler.schedule({
          key: `board:${payload.fen}`, fen: payload.fen, tabId, kind: 'analyze',
          priority: 'current_board', generation, multipv: 2, onUpdate: applyEvaluation,
          movetimeMs: computeSearchMovetimeMs(config, profile.defaultMovetimeMs, timing),
        }).then(result => {
          if (result?.evaluation && ownerTabId() === tabId) applyEvaluation(result.evaluation, result.bookStatus);
        }).catch(reportEngineError);
        if (cached) applyEvaluation(cached);
      }
      if (ply && payload.boardMode === 'playing') void gradeLearningPly(tabId, session, ply).catch(reportEngineError);
      broadcastState();
      return;
    }

    if (!mode.automationLocked && config.premoveMode !== 'off') {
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
      payload.gameOver || mode.automationLocked || waitForFreshBoard || payload.boardMode === 'passive-observing' ||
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
          engine_id: resolvePonderEngineId(config),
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
      port.postMessage({ type: 'STATE_UPDATE', state: projectUiState(state) });
      port.onMessage.addListener(msg => {
        if (msg && typeof (msg as UiCommand).type === 'string') void handleCommand(msg as UiCommand);
      });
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
        if (raw?.type === 'MAIN_EVENT') {
          const detail = raw.detail;
          if (detail?.type === 'BOARD_STATE' && validBoardMessage(detail.payload)) {
            handleBoardState(tabId, detail.payload);
          } else if (detail?.type === 'LOG' && typeof detail.message === 'string' &&
            !resolveEffectiveMode(config, state.boardMode).maskSolutions &&
            ['info', 'warn', 'error'].includes(detail.level)) {
            addLog(detail.level, detail.message.slice(0, 512));
            broadcastState();
          }
        } else if (raw && typeof raw.type === 'string') {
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

  initialize = (async () => {
    const [stored] = await Promise.all([
      browser.storage.local.get(STORAGE_KEY).catch(() => ({} as Record<string, unknown>)),
      storage.load(),
    ]);
    if (stored?.[STORAGE_KEY]) {
      config = normalizeConfig(stored[STORAGE_KEY] as Partial<CratemateConfig>);
      state.config = config;
    }
    configLoaded = true;
    state.backend = resolveBackend();
    configureScheduler();
    if (!pendingStartupPanic) refreshOwner();
    connectBridge();
  })();
});
