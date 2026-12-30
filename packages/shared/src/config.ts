import type { PremoveMode, StrategyKind } from './protocol';
import { LEARNING_PRESETS } from './learning/presets';

export type PlayingAs = 'auto' | 'white' | 'black' | 'both';
export type BackendPreference = 'auto' | 'rust' | 'wasm';
export type PuzzleTimeMode = 'zero' | 'legit' | 'hour';
export type PremoveModeKind = PremoveMode['mode'];
export type UiMode = 'hud' | 'sidepanel';
export type LearningPreset = 'focused' | 'board_vision' | 'strategic_gm' | 'full_coach' | 'custom';
export type MissedMoveDisplay = 'hover_card' | 'ghost_arrow' | 'text_only';

export interface HotkeyConfig {
  toggleHud: string;
  panic: string;
  clearArrows: string;
  refresh: string;
  toggleConsole: string;
  toggleLearning: string;
  requestHint: string;
}

export interface CratemateConfig {
  bridgeUrl: string;
  bridgeAuthToken: string;
  backendPreference: BackendPreference;
  legitMode: boolean;
  playingAs: PlayingAs;

  // Primary engine & strategy
  primaryEngineId: string;
  strategy: StrategyKind;
  eloCap: number;
  humanizedTopN: number;
  humanizedThresholdCp: number;
  humanizedTemperature: number;
  equalizerMaxMultiPv: number;
  worstfishPerMoveMs: number;
  worstfishMinMs: number;
  worstfishMaxMs: number;
  continuousAnalysis: boolean;
  useBook: boolean;
  useSyzygy: boolean;
  wasmFallbackEnabled: boolean;
  nativeThreads: number | null;
  nativeHashMb: number | null;
  nativeMaxMs: number | null;
  wasmHashMb: number | null;
  wasmMaxMs: number | null;

  // Arena secondary engine
  arenaEnabled: boolean;
  arenaEngineId: string;
  arenaStrategy: StrategyKind;

  // Automation
  autoMove: boolean;
  autoMoveMinMs: number;
  autoMoveMaxMs: number;
  autoMoveOpeningSpeedup: boolean;
  autoMoveComplexityScaling: boolean;
  ponderPreview: boolean;
  premoveMode: PremoveModeKind;
  premoveMinGapCp: number;
  premoveLowTimeMs: number;
  autoQueue: boolean;
  autoQueueDelaySeconds: number;
  profileAutoDetect: boolean;

  // Visuals
  uiMode: UiMode;
  hudVisible: boolean;
  hudCollapsed: boolean;
  evalBarEnabled: boolean;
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

  // Puzzles
  puzzleMode: boolean;
  puzzleApiMode: boolean;
  puzzleTimeMode: PuzzleTimeMode;

  // Learning
  learningMode: boolean;
  learningPreset: LearningPreset;
  learningAutoRelaxAnalysis: boolean;
  learningMissedMoveDisplay: MissedMoveDisplay;
  learningCriticalGapCp: number;
  learningAudioVolume: number;
  learningHintLimit: number;
  learningHudExpandedForDrills: boolean;
  learningMoveQuality: boolean;
  learningCriticalAlert: boolean;
  learningAccuracySparkline: boolean;
  learningMistakeDrill: boolean;
  learningStalemateGuard: boolean;
  learningTheoreticalEndgame: boolean;
  learningOpeningStatus: boolean;
  learningCctCounter: boolean;
  learningDejaVuAlert: boolean;
  learningResilienceStreak: boolean;
  learningClockPacingComplexity: boolean;
  learningMaterialCompensation: boolean;
  learningRepetitionFiftyMove: boolean;
  learningBoardVision: boolean;
  learningControlHeatmap: boolean;
  learningTabooSquares: boolean;
  learningDestinationSee: boolean;
  learningHoverInspector: boolean;
  learningSoleDefenderWarning: boolean;
  learningOverloadAlignment: boolean;
  learningKnightForkMagnets: boolean;
  learningPieceTrapRadar: boolean;
  learningBatteryDiscovery: boolean;
  learningTensionSafeChecks: boolean;
  learningLpdoHarmony: boolean;
  learningOpenHighways: boolean;
  learningCheckmatePatterns: boolean;
  learningEndgameGeometry: boolean;
  learningPositionalRadar: boolean;
  learningZugzwangDetector: boolean;
  learningTarraschBlockade: boolean;
  learningPawnMajorityRace: boolean;
  learningKingZoneMeter: boolean;
  learningCastlingCoach: boolean;
  learningImbalanceStrip: boolean;
  learningAsymmetricMaterial: boolean;
  learningMinorPieceMeter: boolean;
  learningCenterTugOfWar: boolean;
  learningSpaceCrampMeter: boolean;
  learningWeakestTarget: boolean;
  learningPawnStormHooks: boolean;
  learningSleepingPieces: boolean;
  learningPawnBreaks: boolean;
  learningColorComplexHoles: boolean;
  learningPawnStructureCompass: boolean;
  learningOpponentsEyes: boolean;
  learningOpeningTempo: boolean;
  learningTunnelVision: boolean;
  learningAudioCues: boolean;
  learningOpponentIntent: boolean;
  learningOpponentRhythm: boolean;
  learningTimeTiltCoach: boolean;
  learningCoordinateTrainer: boolean;

  // Hotkeys (zero collisions!)
  hotkeys: HotkeyConfig;
}

export const DEFAULT_CONFIG: CratemateConfig = {
  bridgeUrl: 'ws://127.0.0.1:27182/ws',
  bridgeAuthToken: '',
  backendPreference: 'auto',
  legitMode: false,
  playingAs: 'auto',

  primaryEngineId: 'stockfish',
  strategy: 'best',
  eloCap: 1600,
  humanizedTopN: 4,
  humanizedThresholdCp: 80,
  humanizedTemperature: 1.0,
  equalizerMaxMultiPv: 20,
  worstfishPerMoveMs: 100,
  worstfishMinMs: 250,
  worstfishMaxMs: 4000,
  continuousAnalysis: false,
  useBook: true,
  useSyzygy: true,
  wasmFallbackEnabled: true,
  nativeThreads: null,
  nativeHashMb: null,
  nativeMaxMs: null,
  wasmHashMb: null,
  wasmMaxMs: null,

  arenaEnabled: false,
  arenaEngineId: 'drawfish',
  arenaStrategy: 'best',

  autoMove: false,
  autoMoveMinMs: 400,
  autoMoveMaxMs: 1800,
  autoMoveOpeningSpeedup: true,
  autoMoveComplexityScaling: true,
  ponderPreview: true,
  premoveMode: 'off',
  premoveMinGapCp: 120,
  premoveLowTimeMs: 15000,
  autoQueue: false,
  autoQueueDelaySeconds: 3,
  profileAutoDetect: true,

  uiMode: 'hud',
  hudVisible: true,
  hudCollapsed: false,
  multiPvArrows: 3,
  primaryArrowColor: '#22c55e',
  arenaArrowColor: '#a855f7',
  ponderArrowColor: '#38bdf8',
  bookArrowColor: '#eab308',
  moveQualityBadges: true,
  threatPinColor: '#3b82f6',
  threatUndefendedColor: '#facc15',
  threatUnderdefendedColor: '#f87171',
  threatMateColor: '#ef4444',

  puzzleMode: false,
  puzzleApiMode: false,
  puzzleTimeMode: 'legit',

  ...LEARNING_PRESETS.focused,
  learningMode: false,
  learningAutoRelaxAnalysis: true,
  learningCriticalGapCp: 150,
  learningAudioVolume: 0.25,
  learningHintLimit: 0,
  learningHudExpandedForDrills: false,

  hotkeys: {
    toggleHud: 'Alt+K',
    panic: 'Alt+Shift+P',
    clearArrows: 'Alt+X',
    refresh: 'Alt+R',
    toggleConsole: 'Alt+C',
    toggleLearning: 'Alt+L',
    requestHint: 'Alt+H',
  },
};

type ConfigInput = Partial<Omit<CratemateConfig, 'hotkeys'>> & { hotkeys?: Partial<HotkeyConfig> };

const strategies: readonly StrategyKind[] = [
  'best', 'elo_capped', 'drawfish', 'worstfish', 'worst_drawfish',
  'equalizer', 'humanized_top_n', 'cccp', 'random',
];

const enumValues = {
  backendPreference: ['auto', 'rust', 'wasm'],
  playingAs: ['auto', 'white', 'black', 'both'],
  strategy: strategies,
  arenaStrategy: strategies,
  premoveMode: ['off', 'safe', 'aggressive', 'low_time'],
  uiMode: ['hud', 'sidepanel'],
  puzzleTimeMode: ['zero', 'legit', 'hour'],
  learningPreset: ['focused', 'board_vision', 'strategic_gm', 'full_coach', 'custom'],
  learningMissedMoveDisplay: ['hover_card', 'ghost_arrow', 'text_only'],
} as const;

const numericRanges = [
  ['eloCap', 600, 3190], ['humanizedTopN', 2, 10], ['humanizedThresholdCp', 0, 500],
  ['humanizedTemperature', 0, 5, 'decimal'], ['equalizerMaxMultiPv', 1, 256],
  ['worstfishPerMoveMs', 1, 60000], ['worstfishMinMs', 1, 60000], ['worstfishMaxMs', 1, 60000],
  ['nativeThreads', 1, 256], ['nativeHashMb', 16, 65536], ['nativeMaxMs', 1, 60000],
  ['wasmHashMb', 1, 512], ['wasmMaxMs', 1, 2500],
  ['autoMoveMinMs', 0, 10000], ['autoMoveMaxMs', 0, 20000],
  ['premoveMinGapCp', 0, 500], ['premoveLowTimeMs', 1000, 60000],
  ['autoQueueDelaySeconds', 0, 60], ['multiPvArrows', 0, 5],
  ['learningCriticalGapCp', 50, 500], ['learningAudioVolume', 0, 1, 'decimal'], ['learningHintLimit', 0, 20],
] as const;

export function normalizeConfig(raw: ConfigInput): CratemateConfig {
  const hotkeys = { ...DEFAULT_CONFIG.hotkeys, ...raw.hotkeys };
  for (const key of Object.keys(DEFAULT_CONFIG.hotkeys) as (keyof HotkeyConfig)[]) {
    if (typeof hotkeys[key] !== 'string') hotkeys[key] = DEFAULT_CONFIG.hotkeys[key];
  }
  const config = { ...DEFAULT_CONFIG, ...raw, hotkeys };
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof CratemateConfig)[]) {
    const fallback = DEFAULT_CONFIG[key];
    if ((typeof fallback === 'boolean' || typeof fallback === 'string') && typeof config[key] !== typeof fallback) {
      Object.assign(config, { [key]: fallback });
    }
  }
  for (const key of Object.keys(enumValues) as (keyof typeof enumValues)[]) {
    const allowed: readonly string[] = enumValues[key];
    if (!allowed.includes(config[key])) Object.assign(config, { [key]: DEFAULT_CONFIG[key] });
  }
  for (const [key, min, max, precision] of numericRanges) {
    const value = config[key];
    if (value === null && DEFAULT_CONFIG[key] === null) continue;
    const validNumber = precision === 'decimal' ? Number.isFinite(value) : Number.isInteger(value);
    if (value === null || !validNumber || value < min || value > max) {
      Object.assign(config, { [key]: DEFAULT_CONFIG[key] });
    }
  }

  if (config.strategy === 'drawfish' || config.strategy === 'worst_drawfish') {
    config.primaryEngineId = 'drawfish';
    config.strategy = config.strategy === 'drawfish' ? 'best' : 'worstfish';
  }

  if (config.arenaStrategy === 'drawfish' || config.arenaStrategy === 'worst_drawfish') {
    config.arenaEngineId = 'drawfish';
    config.arenaStrategy = config.arenaStrategy === 'drawfish' ? 'best' : 'worstfish';
  }

  return config;
}

export interface EffectiveModeFlags {
  automationLocked: boolean;
  relaxedOnAnalysis: boolean;
  maskSolutions: boolean;
  learningFeaturesActive: boolean;
}

export function resolveEffectiveMode(cfg: CratemateConfig, boardMode: string): EffectiveModeFlags {
  const learningFeaturesActive = cfg.learningMode && !cfg.legitMode;
  const relaxedOnAnalysis = learningFeaturesActive && cfg.learningAutoRelaxAnalysis && boardMode === 'analysis';
  return {
    automationLocked: cfg.learningMode || cfg.legitMode,
    relaxedOnAnalysis,
    maskSolutions: cfg.learningMode && !relaxedOnAnalysis,
    learningFeaturesActive,
  };
}

export function applyLearningPreset(preset: Exclude<LearningPreset, 'custom'>): Partial<CratemateConfig> {
  return { ...LEARNING_PRESETS[preset] };
}

export function resolvePonderEngineId(cfg: CratemateConfig): string | undefined {
  if (cfg.strategy === 'cccp' || cfg.strategy === 'random') {
    return undefined;
  }
  if (cfg.strategy === 'drawfish' || cfg.strategy === 'worst_drawfish') {
    return 'drawfish';
  }
  return cfg.primaryEngineId || undefined;
}

export function toPremoveMode(cfg: CratemateConfig): PremoveMode {
  switch (cfg.premoveMode) {
    case 'safe':
      return { mode: 'safe' };
    case 'aggressive':
      return { mode: 'aggressive', min_gap_cp: cfg.premoveMinGapCp };
    case 'low_time':
      return {
        mode: 'low_time',
        threshold_ms: cfg.premoveLowTimeMs,
        min_gap_cp: cfg.premoveMinGapCp,
      };
    default:
      return { mode: 'off' };
  }
}
