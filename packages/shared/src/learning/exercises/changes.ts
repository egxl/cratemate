import { parseFen, applyUciMove, toFen, idxToSq, sqToIdx, getAttackersOf, oppositeColor, findPinnedPieces } from '../board';
import type { Color, Square } from '../board';
import type { BoardChange } from './types';
export function extractVerifiedBoardChanges(beforeFen: string, afterFen: string, lastMoveUci: string, viewerSide: Color): BoardChange[] {
  const before = parseFen(beforeFen), after = parseFen(afterFen); if (!before || !after) return [];
  const applied = applyUciMove(before, lastMoveUci); if (!applied || before.turn === viewerSide || toFen(applied.board) !== toFen(after)) return [];
  const move = applied.move, enemy = oppositeColor(viewerSide), changes: BoardChange[] = [], seen = new Set<string>();
  const add = (change: BoardChange) => { const key = `${change.kind}:${change.square}`; if (!seen.has(key)) { seen.add(key); changes.push(change); } };
  const prior = (sq: Square): Square | null => {
    if (sq === move.to) return move.from;
    if (move.isCastle) { const rank = move.color === 'w' ? '1' : '8'; if (sq === (move.isCastle === 'k' ? 'f' : 'd') + rank) return (move.isCastle === 'k' ? 'h' : 'a') + rank; }
    const piece = before.squares[sqToIdx(sq)], current = after.squares[sqToIdx(sq)];
    return piece && current && piece.color === current.color && piece.role === current.role ? sq : null;
  };
  const oldPins = new Map(findPinnedPieces(before, viewerSide).map(p => [p.pinned, p]));
  const newPins = new Map(findPinnedPieces(after, viewerSide).map(p => [p.pinned, p]));
  for (let i = 0; i < 64; i++) {
    const target = after.squares[i]; if (!target || target.color !== viewerSide) continue;
    const square = idxToSq(i), oldSquare = prior(square);
    const oldEnemy = oldSquare ? getAttackersOf(before, oldSquare, enemy) : [];
    const oldFriendly = oldSquare ? getAttackersOf(before, oldSquare, viewerSide) : [];
    for (const from of getAttackersOf(after, square, enemy)) {
      const oldFrom = prior(from);
      if (!oldFrom || !oldEnemy.includes(oldFrom)) {
        add({ kind: 'attack', square, from });
        const role = after.squares[sqToIdx(from)]?.role;
        if (oldFrom && (role === 'r' || role === 'b' || role === 'q')) {
          const start = sqToIdx(from), end = sqToIdx(square), df = Math.sign(end % 8 - start % 8), dr = Math.sign(Math.floor(end / 8) - Math.floor(start / 8));
          let cursor = start + df + 8 * dr; let via: Square | undefined;
          while (cursor !== end && cursor >= 0 && cursor < 64) { if (before.squares[cursor] && !after.squares[cursor]) { via = idxToSq(cursor); break; } cursor += df + 8 * dr; }
          if (via) add({ kind: 'opened_line', square, from, via });
        }
      }
    }
    const newFriendly = getAttackersOf(after, square, viewerSide);
    for (const from of oldFriendly) {
      const mapped = from === move.from ? move.to : from;
      const oldPin = oldPins.get(from), newPin = newPins.get(mapped);
      const previouslySupported = !oldPin || (!!oldSquare && oldPin.ray.includes(oldSquare));
      const stillSupported = newFriendly.includes(mapped) && (!newPin || newPin.ray.includes(square));
      if (previouslySupported && !stillSupported) add({ kind: 'lost_defender', square, from: mapped });
    }
  }
  return changes;
}
export function gradeWhatChanged(beforeFen: string, afterFen: string, lastMoveUci: string, viewerSide: Color, answer: Pick<BoardChange, 'kind' | 'square'>) {
  const changes = extractVerifiedBoardChanges(beforeFen, afterFen, lastMoveUci, viewerSide);
  return { correct: changes.some(c => c.kind === answer.kind && c.square === answer.square), changes };
}
