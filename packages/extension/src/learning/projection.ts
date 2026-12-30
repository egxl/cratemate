import { resolveEffectiveMode } from '@cratemate/shared';
import type { MainRenderPayload, SharedState } from '../ui/messages';

export function projectUiState(state: SharedState): SharedState {
  const effectiveMode = resolveEffectiveMode(state.config, state.boardMode);
  const learning = state.learning;
  const hidden = effectiveMode.maskSolutions || state.config.legitMode;
  const hintUnlocked = effectiveMode.learningFeaturesActive && learning.hintData?.step === 3 &&
    learning.snapshot?.fen === state.fen;
  const showReview = (review: { reviewId: string; prevFen: string }) => effectiveMode.learningFeaturesActive &&
    (learning.previewReviewId === review.reviewId || review.prevFen !== state.fen ||
      state.config.learningMissedMoveDisplay === 'text_only');
  const stripBest = <T extends { bestUci?: string; bestSan?: string }>(value: T) => {
    const { bestUci, bestSan, ...safe } = value;
    return safe;
  };
  const last = learning.lastPlayerMoveReview;
  const revealed = (learning.activeAttempt?.phase === 'graded' || learning.activeAttempt?.phase === 'skipped') &&
    learning.activeFeedback?.attemptId === learning.activeAttempt?.id;
  return {
    ...state,
    config: { ...state.config, bridgeAuthToken: '' },
    ...(hidden ? {
      primaryMove: hintUnlocked && learning.hintData?.step === 3 ? learning.hintData.bestUci : null,
      primaryPvs: [], arenaMove: null, arenaScore: null, ponderReply: null, bookCandidates: [],
      premoveApproved: false, premoveReason: null, logs: [],
    } : {}),
    learning: {
      ...learning, effectiveMode,
      mistakes: learning.mistakes.map(mistake => showReview(mistake) ? mistake : stripBest(mistake)),
      lastPlayerMoveReview: last && (showReview(last) ? last : stripBest(last)),
      activeFeedback: revealed ? learning.activeFeedback : null,
      hintData: effectiveMode.learningFeaturesActive && learning.snapshot?.fen === state.fen ? learning.hintData : null,
    },
  };
}

const mainConfigKeys = [
  'autoMove', 'autoMoveMinMs', 'autoMoveMaxMs', 'autoMoveOpeningSpeedup', 'autoMoveComplexityScaling',
  'ponderPreview', 'premoveMode', 'autoQueue', 'autoQueueDelaySeconds', 'puzzleMode', 'puzzleApiMode',
  'puzzleTimeMode', 'arenaEnabled', 'multiPvArrows', 'primaryArrowColor', 'arenaArrowColor',
  'ponderArrowColor', 'bookArrowColor', 'moveQualityBadges', 'renderThreats', 'threatPinColor',
  'threatUndefendedColor', 'threatUnderdefendedColor', 'threatMateColor', 'learningMode',
  'learningMissedMoveDisplay', 'learningBoardVision', 'learningControlHeatmap', 'learningTabooSquares',
  'learningDestinationSee', 'learningHoverInspector', 'learningSoleDefenderWarning', 'learningOpponentIntent',
  'learningOverloadAlignment', 'learningKnightForkMagnets', 'learningPieceTrapRadar', 'learningBatteryDiscovery',
  'learningLpdoHarmony', 'learningOpenHighways', 'learningCheckmatePatterns', 'learningPositionalRadar',
  'learningEndgameGeometry', 'learningTarraschBlockade', 'learningWeakestTarget', 'learningPawnStormHooks',
  'learningSleepingPieces', 'learningPawnBreaks', 'learningColorComplexHoles', 'learningCenterTugOfWar',
  'learningCoordinateTrainer', 'learningAudioCues', 'learningAudioVolume',
] as const satisfies readonly (keyof MainRenderPayload['config'])[];

export function projectMainRenderPayload(state: SharedState, isOwner: boolean): MainRenderPayload {
  const effectiveMode = resolveEffectiveMode(state.config, state.boardMode);
  const learning = state.learning;
  const visible = isOwner && !state.config.legitMode;
  const showEngine = visible && !effectiveMode.maskSolutions;
  const showLearning = visible && effectiveMode.learningFeaturesActive && learning.snapshot?.fen === state.fen;
  const ghost = showLearning && (learning.previewReviewId
    ? learning.mistakes.find(entry => entry.reviewId === learning.previewReviewId)
    : state.config.learningMissedMoveDisplay === 'ghost_arrow'
      ? learning.mistakes.find(entry => entry.prevFen === state.fen) : undefined);
  const config = Object.fromEntries(mainConfigKeys.map(key => [key, state.config[key]])) as MainRenderPayload['config'];
  return {
    isOwner, config, effectiveMode, fen: visible ? state.fen : null, boardMode: state.boardMode,
    legitMode: state.config.legitMode,
    primaryMove: showEngine ? state.primaryMove : null,
    primaryPvs: showEngine ? state.primaryPvs.map(pv => ({ ...pv, pv: pv.pv.slice(0, 1) })) : [],
    arenaMove: showEngine ? state.arenaMove : null,
    ponderReply: showEngine && !effectiveMode.automationLocked ? state.ponderReply : null,
    premoveApproved: showEngine && !effectiveMode.automationLocked && state.premoveApproved,
    bookCandidates: showEngine ? state.bookCandidates : [],
    lastQuality: visible ? state.lastQuality : null,
    learningOverlay: {
      snapshot: showLearning ? learning.snapshot : null,
      hintData: showLearning ? learning.hintData : null,
      missedMoveGhostUci: ghost && ghost.prevFen === state.fen ? ghost.bestUci ?? null : null,
      missedMoveGhostFen: ghost && ghost.bestUci && ghost.prevFen === state.fen ? ghost.prevFen : null,
      audioCueEvent: showLearning && state.config.learningAudioCues ? learning.audioCueEvent : null,
    },
  };
}
