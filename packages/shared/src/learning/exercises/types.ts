import type { EndgameWdl, QualityClass, Score } from '../../protocol';
import type { Color, Square } from '../board';
import type { MistakeMotif } from '../quality';

export type Side = Color;
export type Uci = string;

export interface PositionRef {
  gameId: string;
  branch: string;
  ply: number;
  fen: string;
  originFen?: string;
  historyUci: Uci[];
  side: Side;
}

export interface BoardChange {
  kind: 'attack' | 'lost_defender' | 'opened_line';
  square: Square;
  from: Square;
  via?: Square;
}

export type ExerciseDraft =
  | { kind: 'candidates'; pairs: { move: Uci; reply: Uci | null }[]; pick?: 0 | 1 }
  | { kind: 'changes'; beforeFen: string; last: Uci; answer?: Pick<BoardChange, 'kind' | 'square'> }
  | { kind: 'confidence'; band?: 'worse' | 'equal' | 'better'; confidence?: 50 | 75 | 95 }
  | { kind: 'calculation'; tokens: string[]; probe?: Square; answer?: string }
  | { kind: 'rematch' | 'endgame'; line: Uci[]; target?: 'win' | 'hold'; cardId?: string }
  | { kind: 'recall'; repertoireId: string; node: string; line: Uci[]; cardId?: string };

export type ExerciseKind = ExerciseDraft['kind'];

export interface ExerciseAttempt {
  id: string;
  revision: number;
  root: PositionRef;
  draft: ExerciseDraft;
  phase: 'draft' | 'queued' | 'running' | 'paused' | 'graded' | 'skipped';
  clues: string[];
  assisted: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ExerciseEvidence {
  source: 'stockfish_wasm' | 'stockfish_native' | 'syzygy';
  fen: string;
  pov: Side;
  depth?: number;
  score?: Score;
  wdl?: EndgameWdl;
  version: number;
}

export interface ReviewCard {
  id: string;
  kind: 'rematch' | 'recall';
  root: PositionRef;
  node?: string;
  stage: 0 | 1 | 2 | 3 | 4;
  dueAt: number;
  lastAttemptId?: string;
}

export interface CalibrationBucket {
  confidence: 50 | 75 | 95;
  assisted: boolean;
  source: ExerciseEvidence['source'];
  sampleCount: number;
  correctCount: number;
  /** Percent correct and difference from the stated confidence, in percentage points. */
  observedRate: number | null;
  calibrationGap: number | null;
}

export interface RepertoireLine {
  id: string;
  repertoireId: string;
  side: Side;
  originFen: string;
  moves: Uci[];
  createdAt: number;
}

export interface ExerciseFeedback {
  attemptId: string;
  revision: number;
  kind: ExerciseKind;
  assisted: boolean;
  outcome: 'pass' | 'miss' | 'skipped' | 'inconclusive';
  message: string;
  evidence?: ExerciseEvidence[];
  replay?: Uci[];
}

export interface PracticeStoreState {
  version: 1;
  attempts: Record<string, ExerciseAttempt>;
  results: Record<string, ExerciseFeedback>;
  reviewCards: Record<string, ReviewCard>;
  calibration: CalibrationBucket[];
}

export interface RepertoireStoreState {
  version: 1;
  lines: Record<string, RepertoireLine>;
}

export interface LearningGameSummary {
  gameId: string;
  side: Side;
  finishedAt: number;
  accuracyVersion: 1;
  accuracy: number | null;
  gradedPlies: number;
  qualityCounts: Partial<Record<QualityClass, number>>;
  motifCounts: Partial<Record<MistakeMotif, number>>;
  whiteEvalSparkline: { ply: number; score: Score }[];
}
