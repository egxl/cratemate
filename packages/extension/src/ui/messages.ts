//! Shared runtime state & port message types between background, HUD, Side Panel, and MAIN content script.

import {
  DEFAULT_CONFIG,
  resolveEffectiveMode,
  type BookCandidate,
  type CalibrationBucket,
  type ClockState,
  type CratemateConfig,
  type EffectiveModeFlags,
  type EngineSummary,
  type ExerciseAttempt,
  type ExerciseDraft,
  type ExerciseFeedback,
  type ExerciseKind,
  type HintStepResult,
  type LearningGameSummary,
  type LearningPreset,
  type MistakeMotif,
  type PositionRef,
  type PremoveMode,
  type PvSummary,
  type QualityClass,
  type RepertoireLine,
  type ReviewCard,
  type Score,
  type TimeControlCategory,
  type computeLiveLearningSnapshot,
} from '@cratemate/shared';

export type LiveLearningSnapshot = NonNullable<ReturnType<typeof computeLiveLearningSnapshot>>;

export function shouldShowHud(
  config: Pick<CratemateConfig, 'uiMode' | 'hudVisible' | 'legitMode'>,
): boolean {
  return config.uiMode === 'hud' && config.hudVisible && !config.legitMode;
}

export type EngineBackend = 'rust' | 'wasm' | 'offline';

export type BoardMode = 'playing' | 'analysis' | 'observing' | 'passive-observing' | (string & {});

export type BoardEventKind = 'move' | 'load' | 'reset' | 'navigation' | 'flip' | 'sync';

export interface BoardStatePayload {
  fen: string;
  turn: 'w' | 'b';
  playingAs: 'w' | 'b' | null;
  boardMode: BoardMode;
  gameOver: boolean;
  clocks: ClockState | null;
  timeControl: TimeControlCategory;
  prevFen: string | null;
  lastMoveUci: string | null;
  plyCount: number;
  legalMoveCount?: number;
  historyUci: string[];
  gameId?: string;
  boardInstanceId?: string;
  eventKind?: BoardEventKind;
  historyFingerprint?: string;
}

export interface LogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface MistakeEntry {
  reviewId: string;
  gameId: string;
  ply: number;
  prevFen: string;
  afterFen: string;
  playedUci: string;
  playedSan: string;
  bestUci?: string;
  bestSan?: string;
  classification: QualityClass;
  winProbLoss: number;
  motif: MistakeMotif;
  side: 'w' | 'b';
  ts: number;
}

export interface PlayerMoveReview {
  reviewId: string;
  ply: number;
  prevFen: string;
  afterFen: string;
  uci: string;
  san: string;
  bestUci?: string;
  bestSan?: string;
  classification: QualityClass;
  winProbLoss: number;
  motif?: MistakeMotif;
}

export interface EvalSparklinePoint {
  ply: number;
  whitePct: number;
  scoreLabel: string;
}

export interface CoachPromptChip {
  label: string;
  exerciseKind?: ExerciseKind;
  cardId?: string;
  dueCount?: number;
}

export interface LearningRuntimeState {
  effectiveMode: EffectiveModeFlags;
  gameId: string | null;
  boardMode: BoardMode;
  snapshot: LiveLearningSnapshot | null;
  hintStep: 0 | 1 | 2 | 3;
  hintsUsedThisGame: number;
  hintLimit: number;
  hintData: HintStepResult;
  evalHistory: EvalSparklinePoint[];
  accuracyPct: number | null;
  gradedPlies: number;
  qualityCounts: Record<QualityClass, number>;
  mistakes: MistakeEntry[];
  lastPlayerMoveReview: PlayerMoveReview | null;
  previewReviewId: string | null;
  coachPrompt: CoachPromptChip | null;
  activeAttempt: ExerciseAttempt | null;
  activeFeedback: ExerciseFeedback | null;
  checkpoints: ExerciseAttempt[];
  dueCards: ReviewCard[];
  allReviewCards: ReviewCard[];
  calibration: CalibrationBucket[];
  repertoireLines: RepertoireLine[];
  sessionHistory: LearningGameSummary[];
  storageError: string | null;
  audioCueEvent: { kind: 'critical' | 'blunder' | 'brilliant'; dedupeKey: string } | null;
}

export interface SharedState {
  wasmHash?: import('../fallback/wasm-engine').WasmHash | null;
  config: CratemateConfig;
  backend: EngineBackend;
  bridgeConnected: boolean;
  bridgeCapabilities: string[];
  engines: EngineSummary[];
  hasBook: boolean;
  hasSyzygy: boolean;
  activeTabId: number | null;
  pinnedTabId: number | null;
  connectedTabs: Array<{ tabId: number; title: string; url: string }>;
  fen: string | null;
  turn: 'w' | 'b';
  boardMode: BoardMode;
  timeControl: TimeControlCategory;
  primaryPvs: PvSummary[];
  primaryMove: string | null;
  primaryScore: Score | null;
  arenaMove: string | null;
  arenaScore: Score | null;
  ponderReply: string | null;
  premoveApproved: boolean;
  premoveReason: string | null;
  bookCandidates: BookCandidate[];
  lastQuality: { uci: string; classification: QualityClass; winProbLoss: number } | null;
  learning: LearningRuntimeState;
  logs: LogEntry[];
}

/** Minimal sanitized projection relayed to the MAIN world (never leaks bridgeAuthToken, private PVs, unrevealed answers, or repertoire). */
export interface MainRenderPayload {
  isOwner: boolean;
  fen: string | null;
  boardMode: BoardMode;
  legitMode: boolean;
  effectiveMode: EffectiveModeFlags;
  config: {
    autoMove: boolean;
    autoMoveMinMs: number;
    autoMoveMaxMs: number;
    autoMoveOpeningSpeedup: boolean;
    autoMoveComplexityScaling: boolean;
    ponderPreview: boolean;
    premoveMode: CratemateConfig['premoveMode'];
    autoQueue: boolean;
    autoQueueDelaySeconds: number;
    puzzleMode: boolean;
    puzzleApiMode: boolean;
    puzzleTimeMode: CratemateConfig['puzzleTimeMode'];
    arenaEnabled: boolean;
    multiPvArrows: number;
    primaryArrowColor: string;
    arenaArrowColor: string;
    ponderArrowColor: string;
    bookArrowColor: string;
    moveQualityBadges: boolean;
    renderThreats: boolean;
    threatPinColor: string;
    threatUndefendedColor: string;
    threatUnderdefendedColor: string;
    threatMateColor: string;
    learningMode: boolean;
    learningMissedMoveDisplay: CratemateConfig['learningMissedMoveDisplay'];
    learningBoardVision: boolean;
    learningControlHeatmap: boolean;
    learningTabooSquares: boolean;
    learningDestinationSee: boolean;
    learningHoverInspector: boolean;
    learningSoleDefenderWarning: boolean;
    learningOpponentIntent: boolean;
    learningOverloadAlignment: boolean;
    learningKnightForkMagnets: boolean;
    learningPieceTrapRadar: boolean;
    learningBatteryDiscovery: boolean;
    learningLpdoHarmony: boolean;
    learningOpenHighways: boolean;
    learningCheckmatePatterns: boolean;
    learningPositionalRadar: boolean;
    learningEndgameGeometry: boolean;
    learningTarraschBlockade: boolean;
    learningWeakestTarget: boolean;
    learningPawnStormHooks: boolean;
    learningSleepingPieces: boolean;
    learningPawnBreaks: boolean;
    learningColorComplexHoles: boolean;
    learningCenterTugOfWar: boolean;
    learningCoordinateTrainer: boolean;
    learningAudioCues: boolean;
    learningAudioVolume: number;
  };
  primaryPvs: PvSummary[];
  primaryMove: string | null;
  arenaMove: string | null;
  ponderReply: string | null;
  premoveApproved: boolean;
  bookCandidates: BookCandidate[];
  lastQuality: { uci: string; classification: QualityClass; winProbLoss: number } | null;
  learningOverlay: {
    snapshot: LiveLearningSnapshot | null;
    hintData: HintStepResult;
    missedMoveGhostUci: string | null;
    missedMoveGhostFen: string | null;
    audioCueEvent: { kind: 'critical' | 'blunder' | 'brilliant'; dedupeKey: string } | null;
  };
}

export function createEmptyQualityCounts(): Record<QualityClass, number> {
  return {
    brilliant: 0,
    great: 0,
    best: 0,
    excellent: 0,
    good: 0,
    inaccuracy: 0,
    mistake: 0,
    blunder: 0,
  };
}

export function createInitialLearningState(config: CratemateConfig = DEFAULT_CONFIG): LearningRuntimeState {
  return {
    effectiveMode: resolveEffectiveMode(config, 'playing'),
    gameId: null,
    boardMode: 'playing',
    snapshot: null,
    hintStep: 0,
    hintsUsedThisGame: 0,
    hintLimit: config.learningHintLimit,
    hintData: null,
    evalHistory: [],
    accuracyPct: null,
    gradedPlies: 0,
    qualityCounts: createEmptyQualityCounts(),
    mistakes: [],
    lastPlayerMoveReview: null,
    previewReviewId: null,
    coachPrompt: null,
    activeAttempt: null,
    activeFeedback: null,
    checkpoints: [],
    dueCards: [],
    allReviewCards: [],
    calibration: [],
    repertoireLines: [],
    sessionHistory: [],
    storageError: null,
    audioCueEvent: null,
  };
}

export function createInitialSharedState(config: CratemateConfig = DEFAULT_CONFIG): SharedState {
  return {
    config,
    backend: 'offline',
    bridgeConnected: false,
    bridgeCapabilities: [],
    engines: [],
    hasBook: false,
    hasSyzygy: false,
    activeTabId: null,
    pinnedTabId: null,
    connectedTabs: [],
    fen: null,
    turn: 'w',
    boardMode: 'playing',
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
    learning: createInitialLearningState(config),
    logs: [],
  };
}

export type UiCommand =
  | { type: 'GET_STATE' }
  | { type: 'UPDATE_CONFIG'; patch: Partial<CratemateConfig> }
  | { type: 'PIN_TAB'; tabId: number | null }
  | { type: 'PANIC' }
  | { type: 'EXIT_LEGIT' }
  | { type: 'TOGGLE_LEARNING' }
  | { type: 'APPLY_LEARNING_PRESET'; preset: Exclude<LearningPreset, 'custom'> }
  | { type: 'REQUEST_HINT' }
  | { type: 'PREVIEW_MISSED_MOVE'; reviewId: string | null }
  | { type: 'START_EXERCISE'; kind: ExerciseKind; root?: PositionRef; reviewId?: string; cardId?: string; repertoireId?: string }
  | { type: 'UPDATE_EXERCISE_DRAFT'; attemptId: string; revision: number; draft: ExerciseDraft }
  | { type: 'COMMIT_EXERCISE'; attemptId: string; revision: number }
  | { type: 'RESUME_CHECKPOINT'; attemptId: string }
  | { type: 'DISCARD_CHECKPOINT'; attemptId: string }
  | { type: 'SKIP_EXERCISE'; attemptId: string; revision: number }
  | { type: 'REVEAL_EXERCISE'; attemptId: string; revision: number }
  | { type: 'CLOSE_EXERCISE' }
  | { type: 'SAVE_REPERTOIRE_LINE'; side: 'w' | 'b'; originFen: string; moves: string[]; repertoireId?: string }
  | { type: 'DELETE_REPERTOIRE_LINE'; lineId: string }
  | { type: 'CLEAR_LEARNING_DATA'; scope: 'history' | 'practice' | 'repertoire' }
  | { type: 'CLEAR_OVERLAY' }
  | { type: 'REFRESH_BOARD' }
  | { type: 'EXPLOIT'; action: 'scholars_mate' | 'force_draw' }
  | { type: 'PREMOVE_STOP'; mode?: PremoveMode };

export type UiEvent =
  | { type: 'STATE_UPDATE'; state: SharedState }
  | { type: 'TOAST'; message: string };

export const MAIN_TO_ISO_EVENT = 'cratemate:main-to-iso';
export const ISO_TO_MAIN_EVENT = 'cratemate:iso-to-main';

/** Serialize cross-world CustomEvent payloads as primitive strings so Firefox Xray wrappers never block access. */
export function encodeBridgeDetail(detail: Record<string, unknown>): string {
  return JSON.stringify(detail);
}

export function decodeBridgeDetail<T = any>(ev: Event): T | null {
  const raw = (ev as CustomEvent).detail;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return raw as T;
}
