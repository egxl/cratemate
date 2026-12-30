import { canonicalPositionKey, isCheckmate, isStalemate, isInsufficientMaterial } from '../board';
import type { Color, ParsedBoard } from '../board';
import type { ExerciseEvidence } from './types';
import { evidencePercent } from './candidates';
export function determineEndgameTarget(initialEvidence: ExerciseEvidence, viewerSide: Color): 'win' | 'hold' | null {
  const { wdl } = initialEvidence;
  if (wdl === 'draw') return 'hold';
  if (wdl === 'win' || wdl === 'loss') return (wdl === 'win') === (initialEvidence.pov === viewerSide) ? 'win' : null;
  const pct = initialEvidence.source === 'syzygy' ? null : evidencePercent({ ...initialEvidence, wdl: undefined }, viewerSide);
  return pct === null ? null : pct >= 70 ? 'win' : pct >= 45 && pct <= 55 ? 'hold' : null;
}
export function evaluateEndgameTurn(params: { target: 'win' | 'hold'; turnIndex: number; boardAfterMove: ParsedBoard; canonicalHistory: readonly string[]; evidence?: ExerciseEvidence; viewerSide: Color; usedEstimateSoFar: boolean }) {
  const { target, turnIndex, boardAfterMove: board, canonicalHistory, evidence, viewerSide } = params;
  const key = canonicalPositionKey(board);
  const terminal = isCheckmate(board) ? (board.turn === viewerSide ? 'loss' : 'win') : isStalemate(board) || isInsufficientMaterial(board) || board.halfmoveClock >= 100 || canonicalHistory.filter(k => k === key).length >= 3 ? 'draw' : null;
  let result: 'win' | 'draw' | 'loss' | null = terminal;
  let estimate = false; let pct: number | null = null;
  if (!result && evidence) {
    if (evidence.wdl === 'draw') result = 'draw';
    else if (evidence.wdl === 'win' || evidence.wdl === 'loss') result = (evidence.wdl === 'win') === (evidence.pov === viewerSide) ? 'win' : 'loss';
    else { pct = evidence.source === 'syzygy' ? null : evidencePercent({ ...evidence, wdl: undefined }, viewerSide); estimate = pct !== null; if (pct !== null) result = pct >= 70 ? 'win' : pct >= 45 ? 'draw' : 'loss'; }
  }
  const verified = !!result && !params.usedEstimateSoFar && !estimate;
  const source = terminal ? 'terminal' as const : estimate ? 'stockfish_estimate' as const : result ? 'syzygy' as const : 'unavailable' as const;
  if (!result) return { status: 'continue' as const, verified, source, needsReconfirm: false, result: null };
  const fail = result === 'loss' || (target === 'win' && result !== 'win');
  const needsReconfirm = fail && estimate && pct !== null && (target === 'win' ? pct >= 65 : pct >= 40);
  return { status: fail ? 'miss' as const : terminal || turnIndex >= 4 ? 'pass' as const : 'continue' as const, verified, source, needsReconfirm, result };
}
