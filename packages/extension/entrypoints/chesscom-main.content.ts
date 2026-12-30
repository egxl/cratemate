import { DEFAULT_CONFIG } from '@cratemate/shared';
import { LearningAudioCues } from '../src/chesscom/audio-cues';
import { BoardInspector, type BoardInspection } from '../src/chesscom/board-inspector';
import { AutoQueue } from '../src/chesscom/autoqueue';
import { BoardWatcher, getBoardElement, readBoardSnapshot } from '../src/chesscom/board-adapter';
import { forceBotDraw, forceBotScholarsMate } from '../src/chesscom/exploits';
import { pickLocalCccp, pickLocalRandom } from '../src/chesscom/local-strategies';
import { installNetworkHook } from '../src/chesscom/network-hook';
import { BoardOverlay, type OverlayState } from '../src/chesscom/overlay-svg';
import {
  abortActiveMoves,
  cancelExtensionPremove,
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
  type MainRenderPayload,
} from '../src/ui/messages';

export default defineContentScript({
  matches: ['https://www.chess.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    let config: MainRenderPayload['config'] & { legitMode: boolean } = { ...DEFAULT_CONFIG };
    let lastState: MainRenderPayload | null = null;
    let panicPending = false;
    let lastCalcStartMs = performance.now();
    let hasActivePremove = false;
    let pendingPremove: Promise<boolean> | null = null;
    let pendingMoveTimer: number | null = null;
    let movingFen: string | null = null;
    let lastRecommendedFen: string | null = null;
    let isOwner = false;
    const documentId = crypto.randomUUID();
    const automationLocked = () => !isOwner || panicPending || !lastState || lastState.effectiveMode.automationLocked;

    const overlay = new BoardOverlay();
    const puzzleSolver = new PuzzleSolver();
    const autoQueue = new AutoQueue();
    const audioCues = new LearningAudioCues();
    let inspection: BoardInspection | null = null;
    let coordinateFlash: string | null = null;
    let flashTimer: number | undefined;
    const inspector = new BoardInspector(next => {
      const selected = next.selectedSq !== inspection?.selectedSq ? next.selectedSq : null;
      inspection = next;
      if (selected && config.learningCoordinateTrainer) {
        coordinateFlash = selected;
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => {
          coordinateFlash = null;
          renderCurrentOverlay();
        }, 750);
      }
      renderCurrentOverlay();
    });
    const updateInspector = () => {
      const board = getBoardElement();
      const snap = readBoardSnapshot(board);
      if (!panicPending && isOwner && lastState?.effectiveMode.learningFeaturesActive && board && snap &&
        (config.learningDestinationSee || config.learningHoverInspector ||
          config.learningSoleDefenderWarning || config.learningCoordinateTrainer)) {
        inspector.attach(board, snap.fen, snap.flipped);
      } else {
        inspector.detach();
        coordinateFlash = null;
      }
    };

    const cancelPendingMove = () => {
      if (pendingMoveTimer === null) return;
      window.clearTimeout(pendingMoveTimer);
      pendingMoveTimer = null;
    };

    const clearPremove = () => {
      pendingPremove = null;
      if (hasActivePremove) cancelExtensionPremove();
      hasActivePremove = false;
    };

    const cancelAutomation = () => {
      cancelPendingMove();
      abortActiveMoves();
      puzzleSolver.cancel();
      clearPremove();
      cancelExtensionPremove();
      autoQueue.cancel();
      movingFen = null;
    };

    const emitToIso = (detail: Record<string, unknown>) => {
      window.dispatchEvent(new CustomEvent(MAIN_TO_ISO_EVENT, { detail: encodeBridgeDetail(detail) }));
    };

    const renderCurrentOverlay = () => {
      const board = getBoardElement();
      if (!board?.game) {
        overlay.detach();
        return;
      }
      overlay.attach(board);
      if (config.legitMode || panicPending) {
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
        currentFen: snap.fen,
        allowSolutionArrows: !lastState.effectiveMode.maskSolutions,
        learningOverlay: lastState.learningOverlay,
        learningConfig: config,
        inspection,
        coordinateFlash,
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
      if (config.puzzleMode && !automationLocked()) {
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
          gameId: `${documentId}:${snap.gameId}`,
          boardInstanceId: snap.boardInstanceId,
          eventKind: snap.eventKind,
          historyFingerprint: snap.historyFingerprint,
        } satisfies BoardStatePayload,
      });
      updateInspector();
      renderCurrentOverlay();
      autoQueue.update(
        config.autoQueue && !automationLocked(),
        snap.gameOver,
        snap.boardMode,
        config.autoQueueDelaySeconds,
        config.puzzleMode,
        automationLocked(),
      );
      void puzzleSolver.tick(config.puzzleMode && !automationLocked());
    });

    const canAutoMove = (snap: BoardStatePayload, targetFen?: string) =>
      !automationLocked() && config.autoMove && !config.puzzleMode &&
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
          if (await dispatchHumanizedMove(uciMove, config.autoMoveMaxMs === 0) && !automationLocked()) {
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
        case 'MAIN_STATE_UPDATE': {
          const next = detail.payload as MainRenderPayload | undefined;
          if (!next?.config || !next.effectiveMode || !next.learningOverlay) return;
          const prevPuzzleMode = config.puzzleMode;
          const wasLocked = automationLocked();
          const lostOwnership = isOwner && !next.isOwner;
          const analysisCleared = lastState?.primaryMove && !next.primaryMove;
          lastState = next;
          config = { ...next.config, legitMode: next.legitMode };
          isOwner = next.isOwner;
          if (next.legitMode) panicPending = false;
          if ((!wasLocked && automationLocked()) || lostOwnership) cancelAutomation();
          if (analysisCleared || !config.autoMove || config.puzzleMode) cancelPendingMove();
          if (config.premoveMode === 'off') clearPremove();
          if (automationLocked() || !config.autoQueue || config.puzzleMode) autoQueue.reset();
          else {
            const board = readBoardSnapshot(getBoardElement());
            if (board) autoQueue.update(config.autoQueue, board.gameOver, board.boardMode,
              config.autoQueueDelaySeconds, config.puzzleMode, automationLocked());
          }
          if (!automationLocked() && (!prevPuzzleMode || wasLocked) && config.puzzleMode) {
            void puzzleSolver.tick(true);
          }
          if (!next.effectiveMode.learningFeaturesActive || !isOwner || panicPending || !config.learningAudioCues) {
            audioCues.silence();
          } else if (next.learningOverlay.audioCueEvent) {
            const { kind, dedupeKey } = next.learningOverlay.audioCueEvent;
            audioCues.play(kind, dedupeKey, config.learningAudioCues, config.learningAudioVolume);
          }
          updateInspector();
          renderCurrentOverlay();
          break;
        }
        case 'RECOMMENDATION': {
          handleRecommendation(String(detail.uciMove ?? ''), detail.fen);
          break;
        }
        case 'LOCAL_STRATEGY': {
          if (automationLocked()) return;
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
          if (automationLocked() || config.premoveMode === 'off') return;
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
              if (automationLocked() || pendingPremove !== dispatch) {
                // Panic or a denial may arrive while the pointer is still moving.
                if (queued && !pendingPremove && !hasActivePremove && getBoardElement()?.game?.getFEN() === snap.fen) {
                  cancelExtensionPremove();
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
        case 'CLEAR_OVERLAY':
        case 'PANIC_CLEAR': {
          overlay.clear();
          if (detail.type === 'PANIC_CLEAR') {
            panicPending = true;
            cancelAutomation();
            audioCues.silence();
            updateInspector();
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
          if (automationLocked()) return;
          if (detail.action !== 'scholars_mate' && detail.action !== 'force_draw') return;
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
