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
} from '../src/chesscom/pointer-driver';
import { PuzzleSolver } from '../src/chesscom/puzzles';
import { computeThreats } from '../src/chesscom/threats';
import { ISO_TO_MAIN_EVENT, MAIN_TO_ISO_EVENT, type SharedState } from '../src/ui/messages';

export default defineContentScript({
  matches: ['https://www.chess.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    let config: CratemateConfig = { ...DEFAULT_CONFIG };
    let lastState: SharedState | null = null;
    let lastCalcStartMs = performance.now();
    let hasActivePremove = false;
    let lastRecommendedFen: string | null = null;

    const overlay = new BoardOverlay();
    const puzzleSolver = new PuzzleSolver();
    const autoQueue = new AutoQueue();

    const emitToIso = (detail: Record<string, unknown>) => {
      window.dispatchEvent(new CustomEvent(MAIN_TO_ISO_EVENT, { detail }));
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
      if (!snap) return;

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
      if (config.legitMode || !config.puzzleMode) return;
      puzzleSolver.enqueue(puzzles, config.puzzleApiMode, config.puzzleTimeMode);
      emitToIso({ type: 'LOG', level: 'info', message: `Intercepted ${puzzles.length} puzzle(s)` });
    });

    const watcher = new BoardWatcher((snap, prevFen) => {
      lastCalcStartMs = performance.now();
      hasActivePremove = false;
      emitToIso({
        type: 'BOARD_STATE',
        payload: {
          fen: snap.fen,
          turn: snap.turn,
          playingAs: snap.playingAs,
          gameOver: snap.gameOver,
          clocks: snap.clocks,
          timeControl: snap.timeControl,
          prevFen,
          lastMoveUci: snap.lastMoveUci,
          plyCount: snap.plyCount,
        },
      });
      renderCurrentOverlay();
      autoQueue.tryRequeue(config.autoQueue && !config.legitMode, snap.gameOver);
      void puzzleSolver.tick(config.puzzleMode && !config.legitMode);
    });

    const handleRecommendation = async (uciMove: string) => {
      if (!uciMove || config.legitMode) return;
      renderCurrentOverlay();
      if (!config.autoMove || config.puzzleMode) return;

      const board = getBoardElement();
      const snap = readBoardSnapshot(board);
      if (!snap || snap.gameOver) return;
      if (lastRecommendedFen === snap.fen) return;
      lastRecommendedFen = snap.fen;

      const myClock = snap.turn === 'w' ? snap.clocks?.wtime_ms : snap.clocks?.btime_ms;
      const delayMs = computeHumanDelayMs(config, {
        plyCount: snap.plyCount,
        legalMoveCount: snap.legalMoves.length,
        myClockMs: myClock,
        elapsedCalcMs: performance.now() - lastCalcStartMs,
      });

      const targetFen = snap.fen;
      window.setTimeout(() => {
        if (config.legitMode || !config.autoMove) return;
        const latest = readBoardSnapshot(getBoardElement());
        if (!latest || latest.fen !== targetFen || latest.gameOver) return;
        void dispatchHumanizedMove(uciMove, config.autoMoveMaxMs === 0);
      }, delayMs);
    };

    window.addEventListener(ISO_TO_MAIN_EVENT, (ev: Event) => {
      const detail = (ev as CustomEvent<any>).detail;
      if (!detail) return;

      switch (detail.type) {
        case 'STATE_UPDATE': {
          lastState = detail.state as SharedState;
          config = lastState.config;
          if (config.legitMode) {
            overlay.hide();
          } else {
            renderCurrentOverlay();
          }
          break;
        }
        case 'RECOMMENDATION': {
          void handleRecommendation(String(detail.uciMove ?? ''));
          break;
        }
        case 'LOCAL_STRATEGY': {
          const snap = readBoardSnapshot(getBoardElement());
          if (!snap) return;
          const mv =
            detail.kind === 'cccp'
              ? pickLocalCccp(snap.legalMoves)
              : pickLocalRandom(snap.legalMoves);
          if (mv) {
            emitToIso({ type: 'LOG', level: 'info', message: `[local/${detail.kind}] ${mv}` });
            void handleRecommendation(mv);
          }
          break;
        }
        case 'PREMOVE_VERDICT': {
          renderCurrentOverlay();
          if (config.legitMode || config.premoveMode === 'off') return;
          if (detail.approved && detail.replyMove) {
            hasActivePremove = true;
            void dispatchHumanizedMove(String(detail.replyMove), true);
          } else if (!detail.approved && hasActivePremove) {
            cancelQueuedPremove();
            hasActivePremove = false;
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
            overlay.hide();
            if (hasActivePremove) {
              cancelQueuedPremove();
              hasActivePremove = false;
            }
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
