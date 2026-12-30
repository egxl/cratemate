import { parseFen, parseSanOrUci, applyMove, idxToSq, sqToIdx } from '../board';
import type { LegalMove, ParsedBoard, Piece, Square } from '../board';
type LineResult = { fullyLegal: false; legalPrefixMoves: LegalMove[]; firstErrorIndex: number; firstErrorToken: string } | { fullyLegal: true; legalPrefixMoves: LegalMove[]; finalBoard: ParsedBoard; probeSquare: Square; expectedOccupant: Piece | null };
export function validateCalculationLine(rootFen: string, tokens: string[]): LineResult {
  const root = parseFen(rootFen);
  if (!root || tokens.length < 2 || tokens.length > 6) return { fullyLegal: false, legalPrefixMoves: [], firstErrorIndex: 0, firstErrorToken: tokens[0] ?? '' };
  let board = root; const moves: LegalMove[] = []; const touched = new Set<number>();
  for (const [i, token] of tokens.entries()) {
    const move = parseSanOrUci(board, token);
    if (!move) return { fullyLegal: false, legalPrefixMoves: moves, firstErrorIndex: i, firstErrorToken: token };
    const next = applyMove(board, move);
    for (let j = 0; j < 64; j++) if (JSON.stringify(board.squares[j]) !== JSON.stringify(next.squares[j])) touched.add(j);
    board = next; moves.push(move);
  }
  const changed = [...touched].filter(i => JSON.stringify(root.squares[i]) !== JSON.stringify(board.squares[i]));
  const idx = (changed.length ? changed : [...touched]).sort((a, b) => a - b)[0]!;
  return { fullyLegal: true, legalPrefixMoves: moves, finalBoard: board, probeSquare: idxToSq(idx), expectedOccupant: board.squares[idx] ?? null };
}
export function gradeCalculationAttempt(rootFen: string, tokens: string[], probeAnswer: Piece | null | string) {
  const result = validateCalculationLine(rootFen, tokens);
  if (!result.fullyLegal) return { ...result, legality: false, legalPrefixLength: result.legalPrefixMoves.length, recallCorrect: null, replayIndex: result.firstErrorIndex };
  const expected = result.expectedOccupant;
  const recallCorrect = typeof probeAnswer === 'string' ? probeAnswer.toLowerCase() === (expected ? `${expected.color}${expected.role}` : 'empty') : JSON.stringify(probeAnswer) === JSON.stringify(expected);
  let board = parseFen(rootFen)!; let replayIndex = 0; const idx = sqToIdx(result.probeSquare);
  result.legalPrefixMoves.forEach((move, i) => { const next = applyMove(board, move); if (JSON.stringify(board.squares[idx]) !== JSON.stringify(next.squares[idx])) replayIndex = i; board = next; });
  return { ...result, legality: true, legalPrefixLength: result.legalPrefixMoves.length, recallCorrect, replayIndex };
}
