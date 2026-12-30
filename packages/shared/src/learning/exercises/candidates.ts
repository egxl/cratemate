import { parseFen, applyUciMove, isTerminal, toFen } from '../board';
import type { Color } from '../board';
import { negateScore, scoreWinPercent } from '../quality';
import type { ExerciseDraft, ExerciseEvidence } from './types';
type Pair = { move: string; reply: string | null };
type Draft = Extract<ExerciseDraft, { kind: 'candidates' }>;
function branches(rootFen: string, pairs: Pair[]) {
  const root = parseFen(rootFen); if (!root || pairs.length !== 2) throw new Error('Two candidate moves are required');
  const result = pairs.map(pair => {
    const child = applyUciMove(root, pair.move); if (!child) throw new Error('Illegal candidate');
    if (isTerminal(child.board)) { if (pair.reply !== null) throw new Error('Terminal candidate requires null reply'); return { move: child.move.uci, childFen: toFen(child.board), reply: null, replyFen: null }; }
    if (!pair.reply) throw new Error('Reply required');
    const reply = applyUciMove(child.board, pair.reply); if (!reply) throw new Error('Illegal reply');
    return { move: child.move.uci, childFen: toFen(child.board), reply: reply.move.uci, replyFen: toFen(reply.board) };
  });
  if (result[0]!.move === result[1]!.move) throw new Error('Candidates must differ');
  return { root, result };
}
export function getCandidateEvalTargets(rootFen: string, pairs: Pair[]): string[] {
  const { result } = branches(rootFen, pairs);
  return [...new Set([rootFen, ...result.flatMap(b => b.replyFen ? [b.childFen, b.replyFen] : [b.childFen])])];
}
export function evidencePercent(evidence: ExerciseEvidence | undefined, side: Color): number | null {
  if (!evidence) return null;
  if (evidence.wdl === 'draw') return 50;
  if (evidence.wdl === 'win' || evidence.wdl === 'loss') return (evidence.wdl === 'win') === (evidence.pov === side) ? 100 : 0;
  if (!evidence.score) return null;
  return scoreWinPercent(evidence.pov === side ? evidence.score : negateScore(evidence.score));
}
export function gradeCandidateComparison(rootFen: string, draft: Draft, evidenceByFen: Record<string, ExerciseEvidence>) {
  if (draft.pick !== 0 && draft.pick !== 1) throw new Error('Preferred candidate required');
  const { root, result } = branches(rootFen, draft.pairs), opponent = root.turn === 'w' ? 'b' : 'w';
  const rootPct = evidencePercent(evidenceByFen[rootFen], root.turn);
  const candidates = result.map(branch => {
    const childPct = evidencePercent(evidenceByFen[branch.childFen], root.turn);
    const replyPct = branch.replyFen ? evidencePercent(evidenceByFen[branch.replyFen], opponent) : null;
    const childOpponentPct = evidencePercent(evidenceByFen[branch.childFen], opponent);
    const rawLoss = rootPct === null || childPct === null ? null : Math.max(0, rootPct - childPct);
    const replyLoss = branch.replyFen && replyPct !== null && childOpponentPct !== null ? Math.max(0, childOpponentPct - replyPct) : null;
    return { ...branch, rawLoss, pass: rawLoss === null ? null : rawLoss <= 4, replyLoss, replyPass: replyLoss === null ? null : replyLoss <= 4, replay: [branch.move, ...(branch.reply ? [branch.reply] : [])] };
  });
  const a = candidates[0]!.rawLoss, b = candidates[1]!.rawLoss;
  const preferredPass = a === null || b === null ? null : candidates[draft.pick]!.rawLoss! <= Math.min(a, b) + 4;
  return { candidates, preferredPass };
}
