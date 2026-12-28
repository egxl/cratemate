//! Chess.com TCN move decoder and square enum helpers.
//! Ported from 0mlml/chesshook (MIT).

export interface DecodedMove {
  from: string | null;
  to: string;
  promotion: string | null;
  drop: string | null;
}

const TCN_CHARS =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';
const PIECE_CHARS = 'qnrbkp';

export function decodeTCN(tcn: string): DecodedMove[] {
  const moves: DecodedMove[] = [];
  for (let i = 0; i + 1 < tcn.length; i += 2) {
    const move: DecodedMove = {
      from: null,
      to: '',
      promotion: null,
      drop: null,
    };

    const o = TCN_CHARS.indexOf(tcn[i]);
    let s = TCN_CHARS.indexOf(tcn[i + 1]);
    if (o < 0 || s < 0) continue;

    if (s > 63) {
      move.promotion = PIECE_CHARS[Math.floor((s - 64) / 3)] ?? null;
      s = o + (o < 16 ? -8 : 8) + ((s - 1) % 3) - 1;
    }

    if (o > 75) {
      move.drop = PIECE_CHARS[o - 79] ?? null;
    } else {
      move.from = TCN_CHARS[o % 8] + String(Math.floor(o / 8) + 1);
    }

    move.to = TCN_CHARS[s % 8] + String(Math.floor(s / 8) + 1);
    moves.push(move);
  }
  return moves;
}

export function squareEnumToAlgebraic(squareEnum: string): string | null {
  if (typeof squareEnum === 'string' && squareEnum.startsWith('SQUARE_') && squareEnum.length >= 9) {
    return squareEnum.charAt(7).toLowerCase() + squareEnum.charAt(8);
  }
  return null;
}
