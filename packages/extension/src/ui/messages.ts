//! Shared runtime state & port message types between background, HUD, and Side Panel.

import type {
  BookCandidate,
  CratemateConfig,
  EngineSummary,
  PremoveMode,
  PvSummary,
  QualityClass,
  Score,
  TimeControlCategory,
} from '@cratemate/shared';

export type EngineBackend = 'rust' | 'wasm' | 'offline';

export interface LogEntry {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface SharedState {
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
