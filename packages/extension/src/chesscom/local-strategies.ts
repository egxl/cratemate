//! Lightweight local CCCP & Random move selectors used when running offline without Rust bridge.

import type { ChesscomLegalMove } from './board-adapter';

const pieceVal = (p: string | undefined, activity = false): number => {
  switch ((p ?? '').toLowerCase()) {
    case 'p':
      return 1;
    case 'n':
    case 'b':
      return 3;
    case 'r':
      return 5;
    case 'q':
      return 9;
    case 'k':
      return activity ? -3 : 99;
    default:
      return 0;
  }
};

const toUci = (m: ChesscomLegalMove) => `${m.from}${m.to}${m.promotion ?? ''}`;

export function pickLocalRandom(legalMoves: ChesscomLegalMove[]): string | null {
  if (legalMoves.length === 0) return null;
  return toUci(legalMoves[Math.floor(Math.random() * legalMoves.length)]);
}

/** Fixed Tom7 CCCP heuristic (corrects Chesshook's b.piece capture-sort typo). */
export function pickLocalCccp(legalMoves: ChesscomLegalMove[]): string | null {
  if (legalMoves.length === 0) return null;

  const mates = legalMoves.filter((m) => m.san.includes('#'));
  if (mates.length > 0) return toUci(mates[0]);

  const checks = legalMoves.filter((m) => m.san.includes('+'));
  const captures = legalMoves.filter((m) => m.san.includes('x'));
  const goodCaptureExists = captures.some((m) => {
    const cap = pieceVal(m.captured, true);
    return cap > 4 || pieceVal(m.piece, true) < cap;
  });

  if (checks.length > 0 && !goodCaptureExists) return toUci(checks[0]);

  if (captures.length > 0) {
    const best = [...captures].sort((a, b) => {
      const score = (m: ChesscomLegalMove) => {
        const cap = pieceVal(m.captured);
        return cap - pieceVal(m.piece) + cap * 0.1;
      };
      return score(b) - score(a);
    })[0];
    return toUci(best);
  }

  const colScore: Record<string, number> = { a: -1, b: 0, c: 1, d: 3, e: 3, f: 1, g: 0, h: -1 };
  const bestPush = [...legalMoves].sort((a, b) => {
    const score = (m: ChesscomLegalMove) => {
      const rank = parseInt(m.to[1], 10) || 1;
      const adv = m.color === 1 ? rank : 9 - rank;
      return pieceVal(m.piece, true) + (colScore[m.to[0]] ?? 0) + adv;
    };
    return score(b) - score(a);
  })[0];
  return toUci(bestPush);
}
