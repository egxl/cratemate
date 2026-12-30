export type Color = 'w' | 'b';
export type PieceRole = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export type Piece = { color: Color; role: PieceRole };
export type Square = string;

export interface ParsedBoard {
  /** a1 = 0, h8 = 63. */
  squares: (Piece | null)[];
  turn: Color;
  castling: string;
  enPassant: Square | null;
  halfmoveClock: number;
  fullmoveNumber: number;
}

export interface LegalMove {
  from: Square;
  to: Square;
  uci: string;
  piece: PieceRole;
  color: Color;
  captured?: PieceRole;
  promotion?: PieceRole;
  isEnPassant?: boolean;
  isCastle?: 'k' | 'q';
}

export interface PinnedPiece {
  pinned: Square;
  pinner: Square;
  /** Squares between the king and the pinner, including the pinner. */
  ray: Square[];
}

export const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const FILES = 'abcdefgh';
const CASTLING = 'KQkq';
const ROLES = 'pnbrqk';
const PROMOTIONS = ['q', 'r', 'b', 'n'] as const;
const ORTHOGONAL = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
const ADJACENT = [...ORTHOGONAL, ...DIAGONAL];
const KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]] as const;
const VALUES: Record<PieceRole, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };

export function sqToIdx(sq: Square): number {
  return /^[a-h][1-8]$/.test(sq) ? FILES.indexOf(sq[0]) + (Number(sq[1]) - 1) * 8 : -1;
}

export function idxToSq(idx: number): Square {
  return Number.isInteger(idx) && idx >= 0 && idx < 64 ? FILES[idx % 8] + (Math.floor(idx / 8) + 1) : '';
}

/** Zero-based file and rank. Invalid squares return -1. */
export function fileOf(sq: Square | number): number {
  const idx = typeof sq === 'number' ? sq : sqToIdx(sq);
  return Number.isInteger(idx) && idx >= 0 && idx < 64 ? idx % 8 : -1;
}

export function rankOf(sq: Square | number): number {
  const idx = typeof sq === 'number' ? sq : sqToIdx(sq);
  return Number.isInteger(idx) && idx >= 0 && idx < 64 ? Math.floor(idx / 8) : -1;
}

export function oppositeColor(color: Color): Color {
  return color === 'w' ? 'b' : 'w';
}

export function pieceValue(role: PieceRole): number {
  return VALUES[role];
}

function pawnStep(color: Color): number {
  return color === 'w' ? 1 : -1;
}

function offset(idx: number, file: number, rank: number): number {
  const nextFile = idx % 8 + file;
  const nextRank = Math.floor(idx / 8) + rank;
  return nextFile >= 0 && nextFile < 8 && nextRank >= 0 && nextRank < 8
    ? nextRank * 8 + nextFile : -1;
}

export function parseFen(fen: string): ParsedBoard | null {
  const fields = fen.trim().split(/\s+/);
  if (fields.length !== 6) return null;
  const [placement, turn, rights, ep, halfmove, fullmove] = fields;
  if ((turn !== 'w' && turn !== 'b') || !/^(?:-|[KQkq]{1,4})$/.test(rights)) return null;
  if (new Set(rights).size !== rights.length) return null;
  if (ep !== '-' && (sqToIdx(ep) < 0 || ep[1] !== (turn === 'w' ? '6' : '3'))) return null;
  if (!/^\d+$/.test(halfmove) || !/^\d+$/.test(fullmove)) return null;
  const halfmoveClock = Number(halfmove);
  const fullmoveNumber = Number(fullmove);
  if (!Number.isSafeInteger(halfmoveClock) || !Number.isSafeInteger(fullmoveNumber) || fullmoveNumber < 1) return null;

  const ranks = placement.split('/').reverse();
  if (ranks.length !== 8) return null;
  const squares: ParsedBoard['squares'] = [];
  const kings = { w: 0, b: 0 };
  for (const rank of ranks) {
    const start = squares.length;
    if (/[1-8]{2}/.test(rank)) return null;
    for (const token of rank) {
      if (/^[1-8]$/.test(token)) {
        for (let empty = 0; empty < Number(token); empty++) squares.push(null);
      } else {
        const role = token.toLowerCase() as PieceRole;
        if (!ROLES.includes(role)) return null;
        const color = role === token ? 'b' : 'w';
        squares.push({ color, role });
        if (role === 'k') kings[color]++;
      }
    }
    if (squares.length - start !== 8) return null;
  }
  if (kings.w !== 1 || kings.b !== 1) return null;
  const castling = [...CASTLING].filter(right => rights.includes(right)).join('');
  return { squares, turn, castling, enPassant: ep === '-' ? null : ep, halfmoveClock, fullmoveNumber };
}

function fenPlacement(board: ParsedBoard): string {
  const ranks: string[] = [];
  for (let rank = 7; rank >= 0; rank--) {
    let line = '';
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const piece = board.squares[rank * 8 + file];
      if (!piece) {
        empty++;
        continue;
      }
      if (empty) line += empty;
      empty = 0;
      line += piece.color === 'w' ? piece.role.toUpperCase() : piece.role;
    }
    ranks.push(line + (empty || ''));
  }
  return ranks.join('/');
}

function fenPosition(board: ParsedBoard, ep: Square | null): string {
  const castling = [...CASTLING].filter(right => board.castling.includes(right)).join('');
  return `${fenPlacement(board)} ${board.turn} ${castling || '-'} ${ep ?? '-'}`;
}

export function toFen(board: ParsedBoard): string {
  return `${fenPosition(board, board.enPassant)} ${board.halfmoveClock} ${board.fullmoveNumber}`;
}

export function canonicalPositionKey(board: ParsedBoard): string {
  const ep = board.enPassant && capturesOn(board, sqToIdx(board.enPassant)).some(move => move.isEnPassant);
  return fenPosition(board, ep ? board.enPassant : null);
}

export function boardsMatchNormalized(a: ParsedBoard, b: ParsedBoard): boolean {
  return canonicalPositionKey(a) === canonicalPositionKey(b);
}

type OccupiedMask = bigint | ReadonlySet<number | Square>;

function occupied(board: ParsedBoard, idx: number, mask?: OccupiedMask): boolean {
  if (typeof mask === 'bigint') return (mask & (1n << BigInt(idx))) !== 0n;
  return mask ? mask.has(idx) || mask.has(idxToSq(idx)) : !!board.squares[idx];
}

function sliderMatches(role: PieceRole | undefined, diagonal: boolean): boolean {
  return role === 'q' || role === (diagonal ? 'b' : 'r');
}

function attackerIndices(board: ParsedBoard, target: number, color: Color, mask?: OccupiedMask): number[] {
  const attackers: number[] = [];
  if (target < 0 || target >= 64) return attackers;
  const add = (idx: number, role: PieceRole) => {
    const piece = board.squares[idx];
    if (piece?.color === color && piece.role === role && occupied(board, idx, mask)) attackers.push(idx);
  };
  for (const df of [-1, 1]) add(offset(target, df, -pawnStep(color)), 'p');
  for (const [df, dr] of KNIGHT) add(offset(target, df, dr), 'n');

  for (const [df, dr] of ADJACENT) {
    let idx = offset(target, df, dr);
    add(idx, 'k');
    while (idx >= 0) {
      if (occupied(board, idx, mask)) {
        const piece = board.squares[idx];
        if (piece?.color === color && sliderMatches(piece.role, df !== 0 && dr !== 0)) attackers.push(idx);
        break;
      }
      idx = offset(idx, df, dr);
    }
  }
  return attackers;
}

/** Geometric attacks, including pinned attackers. An override replaces occupancy along each ray. */
export function getAttackersOf(board: ParsedBoard, sq: Square, byColor: Color, mask?: OccupiedMask): Square[] {
  return attackerIndices(board, sqToIdx(sq), byColor, mask).map(idxToSq);
}

export function isSquareAttacked(board: ParsedBoard, sq: Square, byColor: Color): boolean {
  return attackerIndices(board, sqToIdx(sq), byColor).length > 0;
}

export function isKingInCheck(board: ParsedBoard, color: Color): boolean {
  const king = board.squares.findIndex(piece => piece?.color === color && piece.role === 'k');
  return attackerIndices(board, king, oppositeColor(color)).length > 0;
}

function makeMove(
  fromIdx: number, toIdx: number, piece: Piece,
  extras: Pick<LegalMove, 'captured' | 'promotion' | 'isEnPassant' | 'isCastle'> = {},
): LegalMove {
  const from = idxToSq(fromIdx);
  const to = idxToSq(toIdx);
  return { from, to, uci: from + to + (extras.promotion ?? ''), color: piece.color, piece: piece.role, ...extras };
}

function addPawnMove(moves: LegalMove[], from: number, to: number, piece: Piece, captured?: PieceRole): void {
  const capture = captured ? { captured } : {};
  if (rankOf(to) === (piece.color === 'w' ? 7 : 0)) {
    for (const promotion of PROMOTIONS) moves.push(makeMove(from, to, piece, { ...capture, promotion }));
  } else {
    moves.push(makeMove(from, to, piece, capture));
  }
}

function enPassantCapture(board: ParsedBoard, from: number, to: number, pawn: Piece): LegalMove | null {
  if (!board.enPassant || to !== sqToIdx(board.enPassant) || board.squares[to]) return null;
  const victim = board.squares[to - 8 * pawnStep(pawn.color)];
  return victim?.role === 'p' && victim.color !== pawn.color
    ? makeMove(from, to, pawn, { captured: 'p', isEnPassant: true }) : null;
}

function addCastles(board: ParsedBoard, moves: LegalMove[], from: number, king: Piece): void {
  const home = king.color === 'w' ? 0 : 56;
  if (from !== home + 4 || isKingInCheck(board, king.color)) return;
  for (const side of ['k', 'q'] as const) {
    const kingSide = side === 'k';
    const right = king.color === 'w' ? side.toUpperCase() : side;
    if (!board.castling.includes(right)) continue;
    const rook = board.squares[home + (kingSide ? 7 : 0)];
    if (rook?.role !== 'r' || rook.color !== king.color) continue;
    const through = home + (kingSide ? 5 : 3);
    const to = home + (kingSide ? 6 : 2);
    if (board.squares[through] || board.squares[to] || (!kingSide && board.squares[home + 1])) continue;
    const step = makeMove(from, through, king);
    const transit = applyMove(board, step);
    if (!isKingInCheck(transit, king.color)) moves.push(makeMove(from, to, king, { isCastle: side }));
  }
}

function pseudoMovesFrom(board: ParsedBoard, from: number): LegalMove[] {
  const piece = board.squares[from];
  if (!piece || piece.color !== board.turn) return [];
  const moves: LegalMove[] = [];

  if (piece.role === 'p') {
    const dr = pawnStep(piece.color);
    const single = offset(from, 0, dr);
    if (single >= 0 && !board.squares[single]) {
      addPawnMove(moves, from, single, piece);
      const double = offset(from, 0, 2 * dr);
      if (rankOf(from) === (piece.color === 'w' ? 1 : 6) && !board.squares[double]) {
        addPawnMove(moves, from, double, piece);
      }
    }
    for (const df of [-1, 1]) {
      const to = offset(from, df, dr);
      if (to < 0) continue;
      const other = board.squares[to];
      if (other && other.color !== piece.color && other.role !== 'k') {
        addPawnMove(moves, from, to, piece, other.role);
      } else {
        const ep = enPassantCapture(board, from, to, piece);
        if (ep) moves.push(ep);
      }
    }
    return moves;
  }

  const directions = piece.role === 'n' ? KNIGHT
    : piece.role === 'b' ? DIAGONAL : piece.role === 'r' ? ORTHOGONAL : ADJACENT;
  const slide = piece.role !== 'n' && piece.role !== 'k';
  for (const [df, dr] of directions) {
    let to = offset(from, df, dr);
    while (to >= 0) {
      const other = board.squares[to];
      if (other?.color === piece.color || other?.role === 'k') break;
      moves.push(makeMove(from, to, piece, other ? { captured: other.role } : {}));
      if (other || !slide) break;
      to = offset(to, df, dr);
    }
  }
  if (piece.role === 'k') addCastles(board, moves, from, piece);
  return moves;
}

function legalAfterMove(board: ParsedBoard, move: LegalMove): boolean {
  return !isKingInCheck(applyMove(board, move), move.color);
}

export function generateLegalMoves(board: ParsedBoard): LegalMove[] {
  const result: LegalMove[] = [];
  for (let from = 0; from < 64; from++) {
    for (const move of pseudoMovesFrom(board, from)) {
      if (legalAfterMove(board, move)) result.push(move);
    }
  }
  return result;
}

const ROOK_RIGHTS: Readonly<Record<number, string>> = { 0: 'Q', 7: 'K', 56: 'q', 63: 'k' };

/** Apply a previously validated legal move without mutating the position. */
export function applyMove(board: ParsedBoard, move: LegalMove): ParsedBoard {
  const from = sqToIdx(move.from);
  const to = sqToIdx(move.to);
  const squares = board.squares.slice();
  const pawn = move.piece === 'p';
  const captured = squares[to];
  const capturedIndex = move.isEnPassant ? to - 8 * pawnStep(move.color) : to;
  squares[from] = null;
  squares[capturedIndex] = null;
  squares[to] = { color: move.color, role: move.promotion ?? move.piece };

  if (move.isCastle) {
    const home = move.color === 'w' ? 0 : 56;
    const rookFrom = home + (move.isCastle === 'k' ? 7 : 0);
    const rookTo = home + (move.isCastle === 'k' ? 5 : 3);
    squares[rookTo] = squares[rookFrom];
    squares[rookFrom] = null;
  }

  let castling = board.castling;
  if (move.piece === 'k') castling = castling.replace(move.color === 'w' ? /[KQ]/g : /[kq]/g, '');
  if (move.piece === 'r' && ROOK_RIGHTS[from]) castling = castling.replace(ROOK_RIGHTS[from], '');
  if (captured?.role === 'r' && ROOK_RIGHTS[to]) castling = castling.replace(ROOK_RIGHTS[to], '');

  return {
    squares,
    turn: oppositeColor(move.color),
    castling,
    enPassant: pawn && Math.abs(to - from) === 16 ? idxToSq((to + from) / 2) : null,
    halfmoveClock: pawn || captured ? 0 : board.halfmoveClock + 1,
    fullmoveNumber: board.fullmoveNumber + Number(move.color === 'b'),
  };
}

function findUciMove(board: ParsedBoard, uci: string): LegalMove | null {
  const token = uci.toLowerCase();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(token)) return null;
  const from = sqToIdx(token.slice(0, 2));
  return pseudoMovesFrom(board, from).find(move => move.uci === token && legalAfterMove(board, move)) ?? null;
}

export function applyUciMove(board: ParsedBoard, uci: string): { board: ParsedBoard; move: LegalMove } | null {
  const move = findUciMove(board, uci);
  return move && { board: applyMove(board, move), move };
}

function hasLegalMove(board: ParsedBoard): boolean {
  for (let from = 0; from < 64; from++) {
    if (pseudoMovesFrom(board, from).some(move => legalAfterMove(board, move))) return true;
  }
  return false;
}

export function isCheckmate(board: ParsedBoard): boolean {
  return isKingInCheck(board, board.turn) && !hasLegalMove(board);
}

export function isStalemate(board: ParsedBoard): boolean {
  return !isKingInCheck(board, board.turn) && !hasLegalMove(board);
}

export function isInsufficientMaterial(board: ParsedBoard): boolean {
  const bishops = new Set<number>();
  let knights = 0;
  let minors = 0;
  for (const [idx, piece] of board.squares.entries()) {
    if (!piece || piece.role === 'k') continue;
    if (piece.role === 'n') knights++;
    else if (piece.role === 'b') bishops.add((rankOf(idx) + fileOf(idx)) % 2);
    else return false;
    minors++;
  }
  return minors <= 1 || (knights === 0 && bishops.size === 1);
}

/** Automatic outcomes visible from a single board. Claimable draws and repetitions need game context. */
export function isTerminal(board: ParsedBoard): boolean {
  return board.halfmoveClock >= 150 || isInsufficientMaterial(board) || !hasLegalMove(board);
}

function sanStem(move: LegalMove, legal: LegalMove[]): string {
  if (move.isCastle) return move.isCastle === 'k' ? 'O-O' : 'O-O-O';
  const capture = move.captured ? 'x' : '';
  const promotion = move.promotion ? '=' + move.promotion.toUpperCase() : '';
  if (move.piece === 'p') return (capture ? move.from[0] : '') + capture + move.to + promotion;

  const rivals = legal.filter(other => other.piece === move.piece && other.to === move.to && other.from !== move.from);
  let origin = '';
  if (rivals.length) {
    if (!rivals.some(other => other.from[0] === move.from[0])) origin = move.from[0];
    else if (!rivals.some(other => other.from[1] === move.from[1])) origin = move.from[1];
    else origin = move.from;
  }
  return move.piece.toUpperCase() + origin + capture + move.to;
}

function checkSuffix(board: ParsedBoard, move: LegalMove): string {
  const after = applyMove(board, move);
  if (!isKingInCheck(after, after.turn)) return '';
  return hasLegalMove(after) ? '+' : '#';
}

export function moveToSan(board: ParsedBoard, move: LegalMove): string {
  return sanStem(move, generateLegalMoves(board)) + checkSuffix(board, move);
}

export function uciToSan(board: ParsedBoard, uci: string): string | null {
  const move = findUciMove(board, uci);
  return move && moveToSan(board, move);
}

export function parseSanOrUci(board: ParsedBoard, token: string): LegalMove | null {
  const cleaned = token.trim().replace(/[!?]+$/, '').replace(/^0-0(-0)?/, match => match.replace(/0/g, 'O'));
  const uci = findUciMove(board, cleaned);
  if (uci) return uci;
  const suffix = cleaned.match(/[+#]$/)?.[0];
  const stem = suffix ? cleaned.slice(0, -1) : cleaned;
  const legal = generateLegalMoves(board);
  const matches = legal.filter(move => sanStem(move, legal) === stem);
  if (matches.length !== 1) return null;
  return !suffix || checkSuffix(board, matches[0]) === suffix ? matches[0] : null;
}

export function findPinnedPieces(board: ParsedBoard, color: Color): PinnedPiece[] {
  const king = board.squares.findIndex(piece => piece?.color === color && piece.role === 'k');
  if (king < 0) return [];
  const pins: PinnedPiece[] = [];
  for (const [df, dr] of ADJACENT) {
    let pinned: Square | undefined;
    const ray: Square[] = [];
    for (let idx = offset(king, df, dr); idx >= 0; idx = offset(idx, df, dr)) {
      const sq = idxToSq(idx);
      ray.push(sq);
      const piece = board.squares[idx];
      if (!piece) continue;
      if (!pinned && piece.color === color) {
        pinned = sq;
        continue;
      }
      if (pinned && piece.color !== color && sliderMatches(piece.role, df !== 0 && dr !== 0)) {
        pins.push({ pinned, pinner: sq, ray });
      }
      break;
    }
  }
  return pins;
}

function capturesOn(board: ParsedBoard, to: number): LegalMove[] {
  if (to < 0 || to >= 64) return [];
  const target = board.squares[to];
  if (target?.role === 'k' || target?.color === board.turn) return [];
  const captures: LegalMove[] = [];
  for (const from of attackerIndices(board, to, board.turn)) {
    const piece = board.squares[from]!;
    if (target && piece.role === 'p') addPawnMove(captures, from, to, piece, target.role);
    else if (target) captures.push(makeMove(from, to, piece, { captured: target.role }));
    else if (piece.role === 'p') {
      const move = enPassantCapture(board, from, to, piece);
      if (move) captures.push(move);
    }
  }
  return captures.filter(move => legalAfterMove(board, move));
}

function materialGain(move: LegalMove): number {
  const capture = move.captured ? pieceValue(move.captured) : 0;
  return capture + (move.promotion ? pieceValue(move.promotion) - pieceValue('p') : 0);
}

/** Optimal optional recaptures on one square. Recomputing attacks reveals each slider x-ray. */
function exchangeGain(board: ParsedBoard, target: number): number {
  let best = 0;
  for (const move of capturesOn(board, target)) {
    const gain = materialGain(move);
    if (gain > best) best = Math.max(best, gain - exchangeGain(applyMove(board, move), target));
  }
  return best;
}

/** Material delta, in pawns, after the given move and optimal recaptures on its destination. */
export function computeSee(board: ParsedBoard, move: LegalMove): number {
  return materialGain(move) - exchangeGain(applyMove(board, move), sqToIdx(move.to));
}

/** Material delta after the best legal initial capture, or zero if no capture is legal. */
export function computeSquareSee(board: ParsedBoard, targetSq: Square, attackerColor: Color): number {
  const position = board.turn === attackerColor ? board : { ...board, turn: attackerColor, enPassant: null };
  const target = sqToIdx(targetSq);
  const captures = capturesOn(position, target);
  if (!captures.length) return 0;
  return Math.max(...captures.map(move => materialGain(move) - exchangeGain(applyMove(position, move), target)));
}
