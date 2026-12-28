import { DEFAULT_CONFIG, type CratemateConfig } from '@cratemate/shared';
import { AutoQueue } from '../src/chesscom/autoqueue';
import { BoardWatcher, getBoardElement, readBoardSnapshot } from '../src/chesscom/board-adapter';
import { forceBotDraw, forceBotScholarsMate } from '../src/chesscom/exploits';
import { pickLocalCccp, pickLocalRandom } from '../src/chesscom/local-strategies';
import { installNetworkHook } from '../src/chesscom/network-hook';
import { BoardOverlay, type OverlayState } from '../src/chesscom/overlay-svg';
import {
  cancelQueuedPremove,
  computeHumanDelayMs,
  dispatchHumanizedMove,
  dispatchPremove,
} from '../src/chesscom/pointer-driver';
import { PuzzleSolver } from '../src/chesscom/puzzles';
import { computeThreats } from '../src/chesscom/threats';
import {
  decodeBridgeDetail,
  encodeBridgeDetail,
  ISO_TO_MAIN_EVENT,
  MAIN_TO_ISO_EVENT,
  type BoardStatePayload,
  type SharedState,
} from '../src/ui/messages';

export default defineContentScript({
  matches: ['https://www.chess.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    let config: CratemateConfig = { ...DEFAULT_CONFIG };
    let lastState: SharedState | null = null;
    let lastCalcStartMs = performance.now();
    let hasActivePremove = false;
    let pendingPremove: Promise<boolean> | null = null;
    let pendingMoveTimer: number | null = null;
    let movingFen: string | null = null;
    let lastRecommendedFen: string | null = null;
    let isOwner = true;

    const overlay = new BoardOverlay();
    const puzzleSolver = new PuzzleSolver();
    const autoQueue = new AutoQueue();

    const cancelPendingMove = () => {
      if (pendingMoveTimer === null) return;
      window.clearTimeout(pendingMoveTimer);
      pendingMoveTimer = null;
    };

    const clearPremove = () => {
      pendingPremove = null;
      if (hasActivePremove) cancelQueuedPremove();
      hasActivePremove = false;
    };

    const emitToIso = (detail: Record<string, unknown>) => {
      window.dispatchEvent(new CustomEvent(MAIN_TO_ISO_EVENT, { detail: encodeBridgeDetail(detail) }));
    };

    const renderCurrentOverlay = () => {
      const board = getBoardElement();
      if (!board?.game) return;
      overlay.attach(board);
      if (config.legitMode) {
        overlay.hide();
        return;
      }

      const snap = readBoardSnapshot(board);
      if (!snap || snap.boardMode === 'passive-observing' || !isOwner || lastState?.fen !== snap.fen) {
        overlay.hide();
        return;
      }

      const overlayState: OverlayState = {
        flipped: snap.flipped,
        primaryColor: config.primaryArrowColor,
        arenaColor: config.arenaArrowColor,
        ponderColor: config.ponderArrowColor,
        bookColor: config.bookArrowColor,
        multiPvArrows: config.multiPvArrows,
        primaryPvs: lastState?.primaryPvs ?? [],
        primaryMove: lastState?.primaryMove ?? null,
        arenaMove: config.arenaEnabled ? lastState?.arenaMove ?? null : null,
        ponderReply: config.ponderPreview ? lastState?.ponderReply ?? null : null,
        premoveApproved: Boolean(lastState?.premoveApproved),
        bookCandidates: lastState?.bookCandidates ?? [],
        threats: config.renderThreats ? computeThreats(board) : null,
        threatColors: {
          pin: config.threatPinColor,
          undefended: config.threatUndefendedColor,
          underdefended: config.threatUnderdefendedColor,
          mate: config.threatMateColor,
        },
        qualityBadge:
          config.moveQualityBadges && lastState?.lastQuality
            ? { uci: lastState.lastQuality.uci, classification: lastState.lastQuality.classification }
            : null,
      };
      overlay.render(overlayState);
    };

    installNetworkHook((puzzles) => {
      if (config.puzzleMode && !config.legitMode) {
        puzzleSolver.enqueue(puzzles, config.puzzleApiMode, config.puzzleTimeMode);
        emitToIso({ type: 'LOG', level: 'info', message: `Intercepted ${puzzles.length} puzzle(s)` });
      } else {
        puzzleSolver.buffer(puzzles);
      }
    });

    const watcher = new BoardWatcher((snap, prevFen) => {
      cancelPendingMove();
      lastRecommendedFen = null;
      lastCalcStartMs = performance.now();
      pendingPremove = null;
      hasActivePremove = false;
      emitToIso({
        type: 'BOARD_STATE',
        payload: {
          fen: snap.fen,
          turn: snap.turn,
          playingAs: snap.playingAs,
          boardMode: snap.boardMode,
          gameOver: snap.gameOver,
          clocks: snap.clocks,
          timeControl: snap.timeControl,
          prevFen,
          lastMoveUci: snap.lastMoveUci,
          plyCount: snap.plyCount,
          legalMoveCount: snap.legalMoves.length,
          historyUci: snap.historyUci,
        } satisfies BoardStatePayload,
      });
      renderCurrentOverlay();
      autoQueue.update(
        config.autoQueue,
        snap.gameOver,
        snap.boardMode,
        config.autoQueueDelaySeconds,
        config.puzzleMode,
        config.legitMode,
      );
      void puzzleSolver.tick(config.puzzleMode && !config.legitMode);
    });

    const canAutoMove = (snap: BoardStatePayload, targetFen?: string) =>
      isOwner && config.autoMove && !config.legitMode && !config.puzzleMode &&
      !snap.gameOver && snap.boardMode !== 'passive-observing' && snap.boardMode !== 'observing' &&
      (targetFen === undefined || snap.fen === targetFen);

    const handleRecommendation = (uciMove: string, targetFen?: string) => {
      if (!uciMove) return;
      const snap = readBoardSnapshot(getBoardElement());
      if (!snap || !canAutoMove(snap, targetFen)) return;
      if (lastRecommendedFen === snap.fen || movingFen === snap.fen) return;
      cancelPendingMove();

      const myClock = snap.turn === 'w' ? snap.clocks?.wtime_ms : snap.clocks?.btime_ms;
      const delayMs = computeHumanDelayMs(config, {
        plyCount: snap.plyCount,
        legalMoveCount: snap.legalMoves.length,
        myClockMs: myClock,
        elapsedCalcMs: performance.now() - lastCalcStartMs,
      });

      pendingMoveTimer = window.setTimeout(async () => {
        pendingMoveTimer = null;
        const latest = readBoardSnapshot(getBoardElement());
        if (!latest || !canAutoMove(latest, snap.fen)) return;
        movingFen = snap.fen;
        try {
          if (await dispatchHumanizedMove(uciMove, config.autoMoveMaxMs === 0)) {
            lastRecommendedFen = snap.fen;
          }
        } finally {
          movingFen = null;
        }
      }, delayMs);
    };

    window.addEventListener(ISO_TO_MAIN_EVENT, (ev: Event) => {
      const detail = decodeBridgeDetail<any>(ev);
      if (!detail) return;

      switch (detail.type) {
        case 'UI_READY': {
          watcher.forceEmit();
          renderCurrentOverlay();
          break;
        }
        case 'STATE_UPDATE': {
          const prevAutoMove = config.autoMove;
          const prevPuzzleMode = config.puzzleMode;
          const analysisCleared = lastState?.primaryMove && !detail.state.primaryMove;
          lastState = detail.state as SharedState;
          config = lastState.config;
          isOwner = detail.isOwner !== false;
          const currentBoard = config.autoQueue && !config.legitMode && !config.puzzleMode
            ? readBoardSnapshot(getBoardElement()) : null;
          if (currentBoard) {
            autoQueue.update(config.autoQueue, currentBoard.gameOver, currentBoard.boardMode, config.autoQueueDelaySeconds, config.puzzleMode, config.legitMode);
          } else {
            autoQueue.reset();
          }
          if (analysisCleared || !isOwner || config.legitMode || !config.autoMove || config.puzzleMode) {
            cancelPendingMove();
          }
          if (!isOwner || config.legitMode || config.premoveMode === 'off') clearPremove();
          if (config.legitMode) {
            overlay.hide();
          } else {
            renderCurrentOverlay();
            if (!prevAutoMove && config.autoMove) {
              lastRecommendedFen = null;
              if (lastState.primaryMove && lastState.fen) {
                handleRecommendation(lastState.primaryMove, lastState.fen);
              }
            }
            if (!prevPuzzleMode && config.puzzleMode) void puzzleSolver.tick(true);
          }
          break;
        }
        case 'RECOMMENDATION': {
          handleRecommendation(String(detail.uciMove ?? ''), detail.fen);
          break;
        }
        case 'LOCAL_STRATEGY': {
          const snap = readBoardSnapshot(getBoardElement());
          if (!snap || (detail.fen !== undefined && detail.fen !== snap.fen)) return;
          const mv =
            detail.kind === 'cccp'
              ? pickLocalCccp(snap.legalMoves)
              : pickLocalRandom(snap.legalMoves);
          if (mv) {
            emitToIso({ type: 'LOG', level: 'info', message: `[local/${detail.kind}] ${mv}` });
            handleRecommendation(mv, snap.fen);
          }
          break;
        }
        case 'PREMOVE_VERDICT': {
          renderCurrentOverlay();
          if (!isOwner || config.legitMode || config.premoveMode === 'off') return;
          const snap = readBoardSnapshot(getBoardElement());
          if (!snap || snap.gameOver || snap.boardMode !== 'playing') return;
          if (detail.fen !== undefined && detail.fen !== snap.fen) return;
          if (snap.playingAs && snap.turn === snap.playingAs) return;
          if (detail.reason === 'bullet_shared_reply') {
            const { clocks } = snap;
            if (!clocks) return;
            const [myClock, opponentClock] = snap.turn === 'w'
              ? [clocks.btime_ms, clocks.wtime_ms]
              : [clocks.wtime_ms, clocks.btime_ms];
            if (!(myClock > 0 && myClock < 20_000 && myClock < opponentClock)) return;
          }
          if (detail.approved && detail.replyMove) {
            const dispatch = dispatchPremove(String(detail.replyMove), snap.fen);
            pendingPremove = dispatch;
            void dispatch.then((queued) => {
              if (pendingPremove !== dispatch) {
                // Panic or a denial may arrive while the pointer is still moving.
                if (queued && !pendingPremove && !hasActivePremove && getBoardElement()?.game?.getFEN() === snap.fen) {
                  cancelQueuedPremove();
                }
                return;
              }
              pendingPremove = null;
              hasActivePremove = queued;
            });
          } else if (!detail.approved) {
            clearPremove();
          }
          break;
        }
        case 'MOVE_QUALITY': {
          renderCurrentOverlay();
          break;
        }
        case 'CLEAR_OVERLAY':
        case 'PANIC_CLEAR': {
          overlay.clear();
          if (detail.type === 'PANIC_CLEAR') {
            cancelPendingMove();
            clearPremove();
            autoQueue.cancel();
            overlay.hide();
          }
          break;
        }
        case 'REFRESH_BOARD': {
          lastRecommendedFen = null;
          watcher.forceEmit();
          break;
        }
        case 'EXPLOIT': {
          const res =
            detail.action === 'scholars_mate' ? forceBotScholarsMate() : forceBotDraw();
          emitToIso({
            type: 'LOG',
            level: res.ok ? 'info' : 'warn',
            message: res.message,
          });
          break;
        }
      }
    });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => watcher.start(), { once: true });
    } else {
      watcher.start();
    }
  },
});
