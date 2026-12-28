import type { PremoveMode, StrategyKind } from './protocol';

export type PlayingAs = 'auto' | 'white' | 'black' | 'both';
export type BackendPreference = 'auto' | 'rust' | 'wasm';
export type PuzzleTimeMode = 'zero' | 'legit' | 'hour';
export type PremoveModeKind = PremoveMode['mode'];
export type UiMode = 'hud' | 'sidepanel';

export interface HotkeyConfig {
  toggleHud: string;
  panic: string;
  clearArrows: string;
  refresh: string;
  toggleConsole: string;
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
  evalBarEnabled: true,
  multiPvArrows: 3,
  primaryArrowColor: '#22c55e',
  arenaArrowColor: '#a855f7',
  ponderArrowColor: '#38bdf8',
  bookArrowColor: '#eab308',
  moveQualityBadges: true,
  renderThreats: true,
  threatPinColor: '#3b82f6',
  threatUndefendedColor: '#facc15',
  threatUnderdefendedColor: '#f87171',
  threatMateColor: '#ef4444',

  puzzleMode: false,
  puzzleApiMode: false,
  puzzleTimeMode: 'legit',

  hotkeys: {
    toggleHud: 'Alt+K',
    panic: 'Alt+Shift+P',
    clearArrows: 'Alt+X',
    refresh: 'Alt+R',
    toggleConsole: 'Alt+C',
  },
};

export function normalizeConfig(raw: Partial<CratemateConfig>): CratemateConfig {
  const config = { ...DEFAULT_CONFIG, ...raw };

  if (config.uiMode !== 'hud' && config.uiMode !== 'sidepanel') {
    config.uiMode = 'hud';
  }

  if (config.strategy === 'drawfish' || config.strategy === 'worst_drawfish') {
    config.primaryEngineId = 'drawfish';
    config.strategy = config.strategy === 'drawfish' ? 'best' : 'worstfish';
  }

  if (config.arenaStrategy === 'drawfish' || config.arenaStrategy === 'worst_drawfish') {
    config.arenaEngineId = 'drawfish';
    config.arenaStrategy = config.arenaStrategy === 'drawfish' ? 'best' : 'worstfish';
  }

  if (!Number.isInteger(config.autoQueueDelaySeconds) || config.autoQueueDelaySeconds < 0 || config.autoQueueDelaySeconds > 60) {
    config.autoQueueDelaySeconds = DEFAULT_CONFIG.autoQueueDelaySeconds;
  }

  for (const [key, min, max] of [
    ['nativeThreads', 1, 256], ['nativeHashMb', 16, 65536], ['nativeMaxMs', 1, 60000],
    ['wasmHashMb', 1, 512], ['wasmMaxMs', 1, 2500],
  ] as const) {
    const value = config[key];
    if (value !== null && (!Number.isInteger(value) || value < min || value > max)) config[key] = null;
  }
  return config;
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
