export const PROTOCOL_VERSION = 1;

export type Score =
  | { type: 'cp'; value: number }
  | { type: 'mate'; value: number };

export type EngineRole = 'primary' | 'arena' | 'ponder';
export type RecommendationSource = 'engine' | 'book' | 'syzygy' | 'heuristic';

export type QualityClass =
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'blunder';

export interface ClockState {
  wtime_ms: number;
  btime_ms: number;
  winc_ms?: number;
  binc_ms?: number;
}

export interface SearchLimits {
  depth?: number;
  movetime_ms?: number;
  multipv?: number;
}

export type StrategySpec =
  | { kind: 'best'; engine_id?: string; limits?: SearchLimits }
  | { kind: 'elo_capped'; engine_id?: string; elo: number; limits?: SearchLimits }
  | { kind: 'drawfish'; engine_id?: string; limits?: SearchLimits }
  | { kind: 'worstfish'; engine_id?: string; per_move_ms?: number; min_ms?: number; max_ms?: number }
  | { kind: 'worst_drawfish'; engine_id?: string; per_move_ms?: number; min_ms?: number; max_ms?: number }
  | { kind: 'equalizer'; engine_id?: string; max_multipv?: number; limits?: SearchLimits }
  | {
      kind: 'humanized_top_n';
      engine_id?: string;
      top_n?: number;
      threshold_cp?: number;
      temperature?: number;
      limits?: SearchLimits;
    }
  | { kind: 'cccp' }
  | { kind: 'random' };

export type StrategyKind = StrategySpec['kind'];

export type PremoveMode =
  | { mode: 'off' }
  | { mode: 'safe' }
  | { mode: 'aggressive'; min_gap_cp?: number }
  | { mode: 'low_time'; threshold_ms?: number; min_gap_cp?: number; bullet_defense?: boolean };

export interface LastMoveInfo {
  prev_fen: string;
  played_uci: string;
}

export type ClientMessage =
  | { type: 'hello'; auth_token?: string; client_version: string }
  | {
      type: 'analyze';
      threads?: number;
      hash_mb?: number;
      max_movetime_ms?: number;
      request_id: number;
      tab_id: number;
      fen: string;
      history_uci: string[];
      strategy: StrategySpec;
      arena?: StrategySpec;
      clocks?: ClockState;
      continuous?: boolean;
      use_book?: boolean;
      use_syzygy?: boolean;
      premove_mode?: PremoveMode;
      quality_enabled?: boolean;
      last_move?: LastMoveInfo;
    }
  | {
      type: 'ponder';
      threads?: number;
      hash_mb?: number;
      max_movetime_ms?: number;
      request_id: number;
      tab_id: number;
      fen: string;
      clocks?: ClockState;
      premove_mode: PremoveMode;
    }
  | { type: 'stop'; tab_id?: number }
  | { type: 'list_engines' };

export interface EngineSummary {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  threads: number;
  hash_mb: number;
  max_threads?: number;
  max_hash_mb?: number;
}

export interface BookCandidate {
  uci: string;
  weight: number;
  probability: number;
}

export interface PvSummary {
  multipv: number;
  depth: number;
  score: Score;
  pv: string[];
}

export type ServerMessage =
  | {
      type: 'ready';
      protocol_version: number;
      engines: EngineSummary[];
      has_book: boolean;
      has_syzygy: boolean;
    }
  | {
      type: 'engine_info';
      request_id: number;
      role: EngineRole;
      engine_id: string;
      depth: number;
      multipv: number;
      score: Score;
      nps?: number;
      time_ms?: number;
      pv: string[];
    }
  | {
      type: 'recommendation';
      request_id: number;
      role: EngineRole;
      engine_id: string;
      strategy: string;
      uci_move: string;
      score?: Score;
      source: RecommendationSource;
      book_candidates?: BookCandidate[];
      top_pvs?: PvSummary[];
    }
  | {
      type: 'premove_verdict';
      request_id: number;
      opp_expected: string;
      reply_move: string;
      approved: boolean;
      reason: string;
      mode: PremoveMode;
    }
  | {
      type: 'move_quality';
      ply_fen: string;
      played_uci: string;
      classification: QualityClass;
      win_prob_loss: number;
      best_uci?: string;
    }
  | { type: 'engines'; engines: EngineSummary[] }
  | { type: 'error'; request_id?: number; code: string; message: string };

export function formatScore(score: Score | undefined): string {
  if (!score) return '—';
  if (score.type === 'mate') {
    return score.value > 0 ? `#${score.value}` : `#-${Math.abs(score.value)}`;
  }
  const pawns = score.value / 100;
  return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

/** Normalized white-perspective win bar percentage in [0, 100]. */
export function scoreToEvalBarPercent(score: Score | undefined, turn: 'w' | 'b'): number {
  if (!score) return 50;
  const whiteScore: Score =
    turn === 'w' ? score : { type: score.type, value: -score.value };
  if (whiteScore.type === 'mate') {
    return whiteScore.value > 0 ? 100 : 0;
  }
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * whiteScore.value)) - 1);
}
