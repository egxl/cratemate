//! Shared runtime state & port message types between background, HUD, and Side Panel.

import type {
  BookCandidate,
  ClockState,
  CratemateConfig,
  EngineSummary,
  PremoveMode,
  PvSummary,
  QualityClass,
  Score,
  TimeControlCategory,
} from '@cratemate/shared';

export function shouldShowHud(
  config: Pick<CratemateConfig, 'uiMode' | 'hudVisible' | 'legitMode'>,
): boolean {
  return config.uiMode === 'hud' && config.hudVisible && !config.legitMode;
}

export type EngineBackend = 'rust' | 'wasm' | 'offline';

export type BoardMode = 'playing' | 'analysis' | 'observing' | 'passive-observing' | (string & {});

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
}

export interface LogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface SharedState {
  wasmHash?: import('../fallback/wasm-engine').WasmHash | null;
  config: CratemateConfig;
  backend: EngineBackend;
  bridgeConnected: boolean;
  engines: EngineSummary[];
  hasBook: boolean;
  hasSyzygy: boolean;
  activeTabId: number | null;
  pinnedTabId: number | null;
  connectedTabs: Array<{ tabId: number; title: string; url: string }>;
  fen: string | null;
  turn: 'w' | 'b';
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
  logs: LogEntry[];
}

export type UiCommand =
  | { type: 'GET_STATE' }
  | { type: 'UPDATE_CONFIG'; patch: Partial<CratemateConfig> }
  | { type: 'PIN_TAB'; tabId: number | null }
  | { type: 'PANIC' }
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
