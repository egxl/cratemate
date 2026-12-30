import { parseFen, applyUciMove, isCheckmate, isTerminal } from '../board';
import type { ExerciseEvidence } from './types';
import { evidencePercent } from './candidates';
export function evaluateRematchTurn(fenBeforeMove: string, playedUci: string, rootEvidence: ExerciseEvidence | undefined, afterEvidence: ExerciseEvidence | undefined, turnIndex: number) {
  const board = parseFen(fenBeforeMove), played = board && applyUciMove(board, playedUci);
  if (!board || !played) return { status: 'miss' as const, rawLoss: null, nextStepPrompt: 'Play a legal move.' };
  if (isCheckmate(played.board)) return { status: 'pass' as const, rawLoss: 0, nextStepPrompt: 'Checkmate.' };
  const before = evidencePercent(rootEvidence, board.turn), after = isTerminal(played.board) ? 50 : evidencePercent(afterEvidence, board.turn);
  const rawLoss = before === null || after === null ? null : Math.max(0, before - after);
  if (rawLoss === null) return { status: 'continue' as const, rawLoss, nextStepPrompt: 'Evaluation required.' };
  if (rawLoss > 4) return { status: 'miss' as const, rawLoss, nextStepPrompt: 'Review this move.' };
  if (turnIndex >= 2 || isTerminal(played.board)) return { status: 'pass' as const, rawLoss, nextStepPrompt: 'Rematch complete.' };
  return { status: 'continue' as const, rawLoss, nextStepPrompt: 'Play the engine reply, then continue.' };
}
