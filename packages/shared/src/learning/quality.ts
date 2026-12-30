import type { QualityClass, Score } from '../protocol';
import {
  applyUciMove, computeSee, computeSquareSee, idxToSq, isSquareAttacked, parseFen, pieceValue,
} from './board';

export type MistakeMotif =
  | 'Hung piece' | 'Missed tactic' | 'Allowed mate' | 'Missed mate' | 'Positional drift' | 'Opening error';

export interface MoveQualityEvaluation {
  classification: QualityClass;
  rawWinProbLoss: number;
  winProbLoss: number;
  bestUci?: string;
  motif?: MistakeMotif;
}

export function scoreWinPercent(score: Score): number {
  return score.type === 'mate'
    ? (score.value > 0 ? 100 : 0)
    : 100 / (1 + Math.exp(-0.00368208 * score.value));
}

export function negateScore(score: Score): Score {
  // Mate 0 is a checkmated side to move. The opposite perspective has a won mate.
  if (score.type === 'mate' && score.value === 0) return { type: 'mate', value: 1 };
  return { type: score.type, value: 0 - score.value };
}

export function scoreApproxCp(score: Score): number {
  if (score.type === 'cp') return score.value;
  return score.value > 0
    ? 30000 - 1000 * Math.min(score.value, 25)
    : -30000 - 1000 * Math.max(score.value, -25);
}

function isMaterialSacrifice(prevFen: string, playedUci: string): boolean {
  const before = parseFen(prevFen);
  const played = before && applyUciMove(before, playedUci);
  if (!played) return false;
  const { board, move } = played;
  const value = move.piece === 'k' ? 0 : pieceValue(move.piece);
  const captured = move.captured ? pieceValue(move.captured) : 0;
  // A legal move cannot decrease the mover's immediate material balance.
  // Match Rust's geometric attack heuristic, including pinned attackers.
  return value >= 3 && value > captured + 1 && isSquareAttacked(board, move.to, board.turn);
}

export function classifyMoveTs(
  prevFen: string,
  playedUci: string,
  bestUci: string | null | undefined,
  pv1ScoreMover: Score,
  pv2ScoreMover: Score | null | undefined,
  playedScoreMover: Score,
): MoveQualityEvaluation {
  const loss = Math.max(0, scoreWinPercent(pv1ScoreMover) - scoreWinPercent(playedScoreMover));
  const gap = pv2ScoreMover ? scoreApproxCp(pv1ScoreMover) - scoreApproxCp(pv2ScoreMover) : 0;
  const matchesBest = bestUci?.toLowerCase() === playedUci.toLowerCase();
  const uniqueBest = gap >= 150 && (matchesBest || loss <= 1.5);

  let classification: QualityClass;
  if (uniqueBest && loss <= 1 && isMaterialSacrifice(prevFen, playedUci)) classification = 'brilliant';
  else if (uniqueBest && loss <= 1.5) classification = 'great';
  else if (matchesBest || loss <= 1.5) classification = 'best';
  else if (loss <= 4) classification = 'excellent';
  else if (loss <= 8) classification = 'good';
  else if (loss <= 15) classification = 'inaccuracy';
  else if (loss <= 25) classification = 'mistake';
  else classification = 'blunder';

  const motif = classification === 'inaccuracy' || classification === 'mistake' || classification === 'blunder'
    ? tagMistakeMotif(prevFen, playedUci, bestUci, pv1ScoreMover, playedScoreMover)
    : undefined;
  return {
    classification,
    rawWinProbLoss: loss,
    winProbLoss: Math.round(loss * 10) / 10,
    bestUci: bestUci ?? undefined,
    motif,
  };
}

/** Mean move accuracy estimate, version 1. Supply raw win probability losses for personal plies. */
export function computeGameAccuracy(rawLosses: readonly number[]): number | null {
  if (!rawLosses.length) return null;
  const total = rawLosses.reduce((sum, loss) => {
    const accuracy = 103.1668 * Math.exp(-0.04354 * loss) - 3.1668;
    return sum + Math.max(0, Math.min(100, accuracy));
  }, 0);
  return total / rawLosses.length;
}

export function tagMistakeMotif(
  prevFen: string,
  playedUci: string,
  bestUci: string | null | undefined,
  pv1ScoreMover: Score,
  playedScoreMover: Score,
): MistakeMotif {
  if (pv1ScoreMover.type === 'mate' && pv1ScoreMover.value > 0
    && (playedScoreMover.type !== 'mate' || playedScoreMover.value <= 0)) return 'Missed mate';
  if (playedScoreMover.type === 'mate' && playedScoreMover.value <= 0
    && (pv1ScoreMover.type !== 'mate' || pv1ScoreMover.value > 0)) return 'Allowed mate';

  const before = parseFen(prevFen);
  const played = before && applyUciMove(before, playedUci);
  if (!before || !played) return 'Positional drift';
  const { board: after, move } = played;
  const captured = move.captured ? pieceValue(move.captured) : 0;
  for (const [idx, piece] of after.squares.entries()) {
    if (!piece || piece.color !== move.color || piece.role === 'k') continue;
    const target = idxToSq(idx);
    const newlyExposed = computeSquareSee(after, target, after.turn);
    if (newlyExposed <= captured) continue;
    const previousTarget = target === move.to ? move.from : target;
    if (newlyExposed > computeSquareSee(before, previousTarget, after.turn)) return 'Hung piece';
  }

  const best = bestUci && applyUciMove(before, bestUci);
  if (best && best.move.uci !== move.uci && computeSee(before, best.move) > Math.max(0, computeSee(before, move))) {
    return 'Missed tactic';
  }
  return before.fullmoveNumber <= 10 ? 'Opening error' : 'Positional drift';
}
