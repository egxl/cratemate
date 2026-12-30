import type { Score } from '../protocol';
import {
  applyMove,
  applyUciMove,
  computeSee,
  computeSquareSee,
  fileOf,
  findPinnedPieces,
  generateLegalMoves,
  getAttackersOf,
  idxToSq,
  isCheckmate,
  isKingInCheck,
  isSquareAttacked,
  oppositeColor,
  parseFen,
  pieceValue,
  rankOf,
  sqToIdx,
  uciToSan,
  type Color,
  type LegalMove,
  type ParsedBoard,
  type PieceRole,
  type Square,
} from './board';
import type { Uci } from './exercises/types';
import { scoreApproxCp } from './quality';

const FILES = 'abcdefgh';
const ORTHOGONAL = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
const ADJACENT = [...ORTHOGONAL, ...DIAGONAL];
const KNIGHT_DIRS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]] as const;

const PIECE_NAMES: Record<PieceRole, string> = {
  p: 'Pawn',
  n: 'Knight',
  b: 'Bishop',
  r: 'Rook',
  q: 'Queen',
  k: 'King',
};

const ROLE_ORDER: Record<PieceRole, number> = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 };

function offsetIdx(idx: number, df: number, dr: number): number {
  const f = (idx % 8) + df;
  const r = Math.floor(idx / 8) + dr;
  return f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1;
}

function squareColorParity(idx: number): 0 | 1 {
  return ((fileOf(idx) + rankOf(idx)) % 2) as 0 | 1;
}

function findKingIdx(board: ParsedBoard, color: Color): number {
  return board.squares.findIndex((p) => p?.color === color && p.role === 'k');
}

function pawnStep(color: Color): number {
  return color === 'w' ? 1 : -1;
}

function boardForTurn(board: ParsedBoard, turn: Color): ParsedBoard {
  return board.turn === turn ? board : { ...board, turn, enPassant: null };
}

function sliderMatches(role: PieceRole, diagonal: boolean): boolean {
  return role === 'q' || role === (diagonal ? 'b' : 'r');
}

function collectPieces(board: ParsedBoard, color?: Color): Array<{ idx: number; sq: Square; color: Color; role: PieceRole }> {
  const out: Array<{ idx: number; sq: Square; color: Color; role: PieceRole }> = [];
  for (let idx = 0; idx < 64; idx++) {
    const p = board.squares[idx];
    if (!p || (color && p.color !== color)) continue;
    out.push({ idx, sq: idxToSq(idx), color: p.color, role: p.role });
  }
  return out;
}

function isPassedPawnAt(board: ParsedBoard, idx: number, color: Color): boolean {
  const f = fileOf(idx);
  const r = rankOf(idx);
  const opp = oppositeColor(color);
  const dir = pawnStep(color);
  for (let checkIdx = 0; checkIdx < 64; checkIdx++) {
    const p = board.squares[checkIdx];
    if (!p || p.color !== opp || p.role !== 'p') continue;
    if (Math.abs(fileOf(checkIdx) - f) > 1) continue;
    if ((rankOf(checkIdx) - r) * dir > 0) return false;
  }
  return true;
}

function lineSquaresBetween(aIdx: number, bIdx: number): Square[] | null {
  const df = fileOf(bIdx) - fileOf(aIdx);
  const dr = rankOf(bIdx) - rankOf(aIdx);
  const stepF = Math.sign(df);
  const stepR = Math.sign(dr);
  const isOrtho = df === 0 || dr === 0;
  const isDiag = Math.abs(df) === Math.abs(dr);
  if ((!isOrtho && !isDiag) || (df === 0 && dr === 0)) return null;
  const out: Square[] = [];
  let cur = offsetIdx(aIdx, stepF, stepR);
  while (cur >= 0 && cur !== bIdx) {
    out.push(idxToSq(cur));
    cur = offsetIdx(cur, stepF, stepR);
  }
  return out;
}

function isLegalEscapeSafe(board: ParsedBoard, move: LegalMove): boolean {
  const after = applyMove(board, move);
  const opp = oppositeColor(move.color);
  if (!isSquareAttacked(after, move.to, opp)) return true;
  return computeSee(board, move) >= 0;
}

function buildWithoutSqMask(board: ParsedBoard, excludedIdx: number): bigint {
  let mask = 0n;
  for (let idx = 0; idx < 64; idx++) {
    if (idx !== excludedIdx && board.squares[idx]) {
      mask |= 1n << BigInt(idx);
    }
  }
  return mask;
}

function buildWithMovedMask(board: ParsedBoard, fromIdx: number, toIdx: number): bigint {
  let mask = 0n;
  for (let idx = 0; idx < 64; idx++) {
    if (idx !== fromIdx && board.squares[idx]) {
      mask |= 1n << BigInt(idx);
    }
  }
  mask |= 1n << BigInt(toIdx);
  return mask;
}

function isBadBishopAt(board: ParsedBoard, idx: number, color: Color): { bad: boolean; blockedPawns: number } {
  const parity = squareColorParity(idx);
  let blockedPawns = 0;
  for (let pIdx = 0; pIdx < 64; pIdx++) {
    const p = board.squares[pIdx];
    if (p?.color === color && p.role === 'p' && squareColorParity(pIdx) === parity) {
      blockedPawns++;
    }
  }
  return { bad: blockedPawns >= 3, blockedPawns };
}

function hasNeighborFriendlyPawn(board: ParsedBoard, idx: number, color: Color): boolean {
  const f = fileOf(idx);
  const r = rankOf(idx);
  for (const df of [-1, 1]) {
    for (const dr of [-1, 0, 1]) {
      const nf = f + df;
      const nr = r + dr;
      if (nf < 0 || nf > 7 || nr < 0 || nr > 7) continue;
      const p = board.squares[nr * 8 + nf];
      if (p?.color === color && p.role === 'p') return true;
    }
  }
  return false;
}

function lowestAttackerValue(board: ParsedBoard, sq: Square, byColor: Color): number | null {
  const attackers = getAttackersOf(board, sq, byColor);
  if (!attackers.length) return null;
  let min = Infinity;
  for (const a of attackers) {
    const p = board.squares[sqToIdx(a)];
    if (p) min = Math.min(min, pieceValue(p.role));
  }
  return Number.isFinite(min) ? min : null;
}

function movesAttackingTargetFrom(board: ParsedBoard, after: ParsedBoard, move: LegalMove): Square[] {
  const opp = oppositeColor(move.color);
  const targets: Square[] = [];
  for (let idx = 0; idx < 64; idx++) {
    const p = after.squares[idx];
    if (!p || p.color !== opp) continue;
    const sq = idxToSq(idx);
    const attackedAfter = getAttackersOf(after, sq, move.color);
    if (!attackedAfter.includes(move.to)) continue;
    const wasAttacked = isSquareAttacked(board, sq, move.color);
    if (!wasAttacked || pieceValue(p.role) > pieceValue(move.piece)) {
      targets.push(sq);
    }
  }
  return targets;
}

// ---------------------------------------------------------------------------
// 1. Square Control Heatmap
// ---------------------------------------------------------------------------

export interface SquareControlCell {
  sq: Square;
  white: number;
  black: number;
  /** (my - opp), clamped to -3..+3. */
  balance: number;
}

export function computeSquareControlHeatmap(board: ParsedBoard, myColor: Color): SquareControlCell[] {
  const cells: SquareControlCell[] = [];
  for (let idx = 0; idx < 64; idx++) {
    const sq = idxToSq(idx);
    const white = getAttackersOf(board, sq, 'w').length;
    const black = getAttackersOf(board, sq, 'b').length;
    const raw = myColor === 'w' ? white - black : black - white;
    const balance = Math.max(-3, Math.min(3, raw));
    cells.push({ sq, white, black, balance });
  }
  return cells;
}

// ---------------------------------------------------------------------------
// 2. Queen / King Taboo Squares
// ---------------------------------------------------------------------------

export interface TabooSquaresResult {
  kingTaboo: Square[];
  queenTaboo: Square[];
}

export function computeQueenKingTabooSquares(board: ParsedBoard, myColor: Color): TabooSquaresResult {
  const opp = oppositeColor(myColor);
  const kingIdx = findKingIdx(board, myColor);
  const kingTabooSet = new Set<Square>();
  const queenTabooSet = new Set<Square>();
  const kingMask = kingIdx >= 0 ? buildWithoutSqMask(board, kingIdx) : undefined;

  for (let idx = 0; idx < 64; idx++) {
    const sq = idxToSq(idx);
    const p = board.squares[idx];
    // King cannot step onto any square attacked by enemy (even if friendly pieces occupy).
    const oppAttackersForKing = kingMask !== undefined
      ? getAttackersOf(board, sq, opp, kingMask)
      : getAttackersOf(board, sq, opp);
    if (oppAttackersForKing.length > 0 && p?.color !== myColor) {
      kingTabooSet.add(sq);
    } else if (oppAttackersForKing.length > 0 && p?.role === 'k') {
      kingTabooSet.add(sq);
    }

    // Queen cannot safely step onto any square attacked by enemy pawn/minor/rook or undefended by queen-less army.
    if (p?.color === myColor && p.role !== 'q') continue;
    const oppAttackers = getAttackersOf(board, sq, opp);
    if (!oppAttackers.length) continue;
    const lowest = lowestAttackerValue(board, sq, opp);
    const defenders = getAttackersOf(board, sq, myColor).filter((d) => {
      const dp = board.squares[sqToIdx(d)];
      return dp && dp.role !== 'q';
    });
    if ((lowest !== null && lowest < pieceValue('q')) || defenders.length === 0) {
      queenTabooSet.add(sq);
    }
  }

  return {
    kingTaboo: [...kingTabooSet].sort(),
    queenTaboo: [...queenTabooSet].sort(),
  };
}

// ---------------------------------------------------------------------------
// 3. Tactical Motifs (hanging, underdefended, pins, forks, skewers, discovered)
// ---------------------------------------------------------------------------

export interface HangingMotif {
  sq: Square;
  color: Color;
  role: PieceRole;
  attackers: Square[];
}

export interface UnderdefendedMotif {
  sq: Square;
  color: Color;
  role: PieceRole;
  attackers: Square[];
  defenders: Square[];
  seeLoss: number;
}

export interface PinMotif {
  pinned: Square;
  pinner: Square;
  color: Color;
  absolute: boolean;
  target: Square;
  ray: Square[];
}

export interface ForkMotif {
  attacker: Square;
  color: Color;
  role: PieceRole;
  targets: Square[];
}

export interface SkewerMotif {
  attacker: Square;
  front: Square;
  back: Square;
  color: Color;
  line: Square[];
}

export interface DiscoveredSetupMotif {
  blocker: Square;
  slider: Square;
  target: Square;
  color: Color;
}

export interface TacticalMotifs {
  hanging: HangingMotif[];
  underdefended: UnderdefendedMotif[];
  pins: PinMotif[];
  forks: ForkMotif[];
  skewers: SkewerMotif[];
  discoveredSetups: DiscoveredSetupMotif[];
}

export function computeTacticalMotifs(board: ParsedBoard): TacticalMotifs {
  const hanging: HangingMotif[] = [];
  const underdefended: UnderdefendedMotif[] = [];
  const pins: PinMotif[] = [];
  const forks: ForkMotif[] = [];
  const skewers: SkewerMotif[] = [];
  const discoveredSetups: DiscoveredSetupMotif[] = [];

  for (const piece of collectPieces(board)) {
    const opp = oppositeColor(piece.color);
    if (piece.role !== 'k') {
      const attackers = getAttackersOf(board, piece.sq, opp);
      if (attackers.length > 0) {
        const defenders = getAttackersOf(board, piece.sq, piece.color);
        if (defenders.length === 0) {
          hanging.push({ sq: piece.sq, color: piece.color, role: piece.role, attackers });
        } else {
          const seeLoss = computeSquareSee(board, piece.sq, opp);
          if (seeLoss > 0) {
            underdefended.push({
              sq: piece.sq,
              color: piece.color,
              role: piece.role,
              attackers,
              defenders,
              seeLoss,
            });
          }
        }
      }
    }

    // Current geometric forks (piece attacks >= 2 valuable targets: hanging, or higher value than attacker, or king).
    if (piece.role !== 'k') {
      const forkedTargets: Square[] = [];
      for (const target of collectPieces(board, opp)) {
        const isHighTarget = target.role === 'k' || pieceValue(target.role) > pieceValue(piece.role);
        const isTargetHanging = target.role !== 'k' && getAttackersOf(board, target.sq, opp).length === 0;
        if (!isHighTarget && !isTargetHanging) continue;
        if (getAttackersOf(board, target.sq, piece.color).includes(piece.sq)) {
          forkedTargets.push(target.sq);
        }
      }
      if (forkedTargets.length >= 2) {
        forks.push({ attacker: piece.sq, color: piece.color, role: piece.role, targets: forkedTargets });
      }
    }

    // Skewers & discovered setups along slider rays.
    if (piece.role === 'b' || piece.role === 'r' || piece.role === 'q') {
      const dirs = piece.role === 'b' ? DIAGONAL : piece.role === 'r' ? ORTHOGONAL : ADJACENT;
      for (const [df, dr] of dirs) {
        let firstIdx = -1;
        let cur = offsetIdx(piece.idx, df, dr);
        const line: Square[] = [];
        while (cur >= 0) {
          const sq = idxToSq(cur);
          line.push(sq);
          const occ = board.squares[cur];
          if (occ) {
            if (firstIdx < 0) {
              firstIdx = cur;
            } else {
              const first = board.squares[firstIdx]!;
              const second = occ;
              // Skewer: two enemy pieces, front is strictly more valuable than back (or king in front).
              if (
                first.color === opp &&
                second.color === opp &&
                (first.role === 'k' || (pieceValue(first.role) > pieceValue(second.role) && pieceValue(first.role) >= 5))
              ) {
                skewers.push({
                  attacker: piece.sq,
                  front: idxToSq(firstIdx),
                  back: sq,
                  color: piece.color,
                  line: [...line],
                });
              }
              // Discovered setup: own blocker masking slider aimed at enemy king or queen/rook/hanging piece.
              if (
                first.color === piece.color &&
                second.color === opp &&
                (second.role === 'k' || second.role === 'q' || second.role === 'r' ||
                  getAttackersOf(board, sq, opp).length === 0)
              ) {
                discoveredSetups.push({
                  blocker: idxToSq(firstIdx),
                  slider: piece.sq,
                  target: sq,
                  color: piece.color,
                });
              }
              // Relative pin: enemy piece in front of higher-value enemy piece (non-king; king pins come from findPinnedPieces).
              if (
                first.color === opp &&
                second.color === opp &&
                second.role !== 'k' &&
                pieceValue(second.role) >= 5 &&
                pieceValue(first.role) < pieceValue(second.role)
              ) {
                pins.push({
                  pinned: idxToSq(firstIdx),
                  pinner: piece.sq,
                  color: opp,
                  absolute: false,
                  target: sq,
                  ray: [...line],
                });
              }
              break;
            }
          }
          cur = offsetIdx(cur, df, dr);
        }
      }
    }
  }

  // Absolute pins from board.ts.
  for (const color of ['w', 'b'] as const) {
    const kingIdx = findKingIdx(board, color);
    const kingSq = kingIdx >= 0 ? idxToSq(kingIdx) : '';
    for (const p of findPinnedPieces(board, color)) {
      pins.push({
        pinned: p.pinned,
        pinner: p.pinner,
        color,
        absolute: true,
        target: kingSq,
        ray: p.ray,
      });
    }
  }

  return { hanging, underdefended, pins, forks, skewers, discoveredSetups };
}

// ---------------------------------------------------------------------------
// 4. Overloaded Defenders & Dangerous Alignments
// ---------------------------------------------------------------------------

export interface OverloadedDefender {
  sq: Square;
  color: Color;
  role: PieceRole;
  defendedTargets: Square[];
}

export interface DangerousAlignment {
  squares: Square[];
  roles: PieceRole[];
  color: Color;
  axis: 'file' | 'rank' | 'diagonal';
  threatSlider?: Square;
}

export function detectOverloadedDefendersAndAlignments(board: ParsedBoard): {
  overloaded: OverloadedDefender[];
  alignments: DangerousAlignment[];
} {
  const overloaded: OverloadedDefender[] = [];
  const defenderTargets = new Map<Square, Square[]>();

  for (const target of collectPieces(board)) {
    if (target.role === 'k') continue;
    const opp = oppositeColor(target.color);
    const attackers = getAttackersOf(board, target.sq, opp);
    if (!attackers.length) continue;
    const defenders = getAttackersOf(board, target.sq, target.color);
    // Count only when removing a defender leaves the piece vulnerable (attackers >= defenders).
    if (defenders.length === 0 || attackers.length < defenders.length) continue;
    for (const d of defenders) {
      const list = defenderTargets.get(d) ?? [];
      list.push(target.sq);
      defenderTargets.set(d, list);
    }
  }

  for (const [sq, targets] of defenderTargets.entries()) {
    if (targets.length >= 2) {
      const p = board.squares[sqToIdx(sq)];
      if (p) {
        overloaded.push({ sq, color: p.color, role: p.role, defendedTargets: [...new Set(targets)] });
      }
    }
  }

  const alignments: DangerousAlignment[] = [];
  const seenPairs = new Set<string>();
  for (const color of ['w', 'b'] as const) {
    const opp = oppositeColor(color);
    const highPieces = collectPieces(board, color).filter((p) => p.role === 'k' || p.role === 'q' || p.role === 'r');
    for (let i = 0; i < highPieces.length; i++) {
      for (let j = i + 1; j < highPieces.length; j++) {
        const a = highPieces[i];
        const b = highPieces[j];
        const key = `${a.sq}-${b.sq}`;
        if (seenPairs.has(key)) continue;
        const df = fileOf(b.idx) - fileOf(a.idx);
        const dr = rankOf(b.idx) - rankOf(a.idx);
        const isFile = df === 0;
        const isRank = dr === 0;
        const isDiag = Math.abs(df) === Math.abs(dr);
        if (!isFile && !isRank && !isDiag) continue;
        const axis: DangerousAlignment['axis'] = isFile ? 'file' : isRank ? 'rank' : 'diagonal';
        const stepF = Math.sign(df);
        const stepR = Math.sign(dr);
        // Look in both directions along the axis for an enemy slider capable of exploiting it.
        const diag = axis === 'diagonal';
        let threatSlider: Square | undefined;
        for (const [origin, sf, sr] of [[a.idx, -stepF, -stepR], [b.idx, stepF, stepR]] as const) {
          let cur = offsetIdx(origin, sf, sr);
          let blockers = 0;
          while (cur >= 0) {
            const p = board.squares[cur];
            if (p) {
              if (p.color === opp && sliderMatches(p.role, diag)) {
                threatSlider = idxToSq(cur);
                break;
              }
              blockers++;
              if (blockers > 1) break;
            }
            cur = offsetIdx(cur, sf, sr);
          }
          if (threatSlider) break;
        }
        // Always flag K+Q or K+R alignment, or Q+R aligned with an enemy slider.
        const involvesKing = a.role === 'k' || b.role === 'k';
        if (involvesKing || threatSlider) {
          seenPairs.add(key);
          alignments.push({
            squares: [a.sq, b.sq],
            roles: [a.role, b.role],
            color,
            axis,
            ...(threatSlider ? { threatSlider } : {}),
          });
        }
      }
    }
  }

  return { overloaded, alignments };
}

// ---------------------------------------------------------------------------
// 5. Knight Fork Magnets
// ---------------------------------------------------------------------------

export interface KnightForkMagnet {
  knightSq: Square;
  knightColor: Color;
  forkSq: Square;
  targets: Square[];
  targetRoles: PieceRole[];
  isSafeLanding: boolean;
}

export function detectKnightForkMagnets(board: ParsedBoard): KnightForkMagnet[] {
  const magnets: KnightForkMagnet[] = [];
  for (const knight of collectPieces(board)) {
    if (knight.role !== 'n') continue;
    const opp = oppositeColor(knight.color);
    const highTargets = collectPieces(board, opp).filter((p) => p.role === 'k' || p.role === 'q' || p.role === 'r');
    if (highTargets.length < 2) continue;

    for (const [df, dr] of KNIGHT_DIRS) {
      const landIdx = offsetIdx(knight.idx, df, dr);
      if (landIdx < 0) continue;
      const occupant = board.squares[landIdx];
      if (occupant?.color === knight.color) continue;
      const forkSq = idxToSq(landIdx);

      const hits: Array<{ sq: Square; role: PieceRole }> = [];
      for (const [kdf, kdr] of KNIGHT_DIRS) {
        const hitIdx = offsetIdx(landIdx, kdf, kdr);
        if (hitIdx < 0) continue;
        const hp = board.squares[hitIdx];
        if (hp && hp.color === opp && (hp.role === 'k' || hp.role === 'q' || hp.role === 'r')) {
          hits.push({ sq: idxToSq(hitIdx), role: hp.role });
        }
      }
      if (hits.length >= 2) {
        const lowOpp = lowestAttackerValue(board, forkSq, opp);
        const myDef = getAttackersOf(board, forkSq, knight.color).filter((s) => s !== knight.sq);
        const isSafeLanding = lowOpp === null || (lowOpp >= pieceValue('n') && myDef.length > 0);
        magnets.push({
          knightSq: knight.sq,
          knightColor: knight.color,
          forkSq,
          targets: hits.map((h) => h.sq),
          targetRoles: hits.map((h) => h.role),
          isSafeLanding,
        });
      }
    }
  }
  return magnets;
}

// ---------------------------------------------------------------------------
// 6. Trapped & Sleeping Pieces
// ---------------------------------------------------------------------------

export interface TrappedPieceInfo {
  sq: Square;
  color: Color;
  role: PieceRole;
  safeEscapes: number;
}

export interface SleepingPieceInfo {
  sq: Square;
  color: Color;
  role: PieceRole;
  reason: string;
}

export function detectTrappedAndSleepingPieces(
  board: ParsedBoard,
  plyCount: number,
): { trapped: TrappedPieceInfo[]; sleeping: SleepingPieceInfo[] } {
  const trapped: TrappedPieceInfo[] = [];
  const sleeping: SleepingPieceInfo[] = [];

  for (const color of ['w', 'b'] as const) {
    const turnBoard = boardForTurn(board, color);
    const legal = generateLegalMoves(turnBoard);
    const opp = oppositeColor(color);
    const homeRank = color === 'w' ? 0 : 7;

    for (const piece of collectPieces(board, color)) {
      if (piece.role === 'p' || piece.role === 'k') continue;
      const pieceMoves = legal.filter((m) => m.from === piece.sq);
      const safeMoves = pieceMoves.filter((m) => isLegalEscapeSafe(turnBoard, m));
      const attacked = isSquareAttacked(board, piece.sq, opp);

      // Trapped: Q/R/B/N past move 4 with <= 1 SEE-safe legal square when attacked (or 0 safe squares anytime on active piece).
      if (safeMoves.length === 0 && (attacked || plyCount >= 12)) {
        trapped.push({ sq: piece.sq, color, role: piece.role, safeEscapes: 0 });
      } else if (safeMoves.length === 1 && attacked && plyCount >= 6) {
        trapped.push({ sq: piece.sq, color, role: piece.role, safeEscapes: 1 });
      }

      // Sleeping checks.
      if (plyCount >= 20 && (piece.role === 'n' || piece.role === 'b') && rankOf(piece.idx) === homeRank) {
        sleeping.push({ sq: piece.sq, color, role: piece.role, reason: `Undeveloped ${PIECE_NAMES[piece.role].toLowerCase()} past move 10` });
        continue;
      }
      if (piece.role === 'b') {
        const bb = isBadBishopAt(board, piece.idx, color);
        if (bb.bad && safeMoves.length <= 3) {
          sleeping.push({ sq: piece.sq, color, role: piece.role, reason: `Blocked by ${bb.blockedPawns} own pawns on its color` });
          continue;
        }
      }
      if (plyCount >= 16 && safeMoves.length <= 2 && !attacked) {
        sleeping.push({ sq: piece.sq, color, role: piece.role, reason: `Low mobility (${safeMoves.length} safe move${safeMoves.length === 1 ? '' : 's'})` });
      }
    }
  }

  return { trapped, sleeping };
}

// ---------------------------------------------------------------------------
// 7. Batteries & Discovery Triggers
// ---------------------------------------------------------------------------

export interface BatteryInfo {
  pieces: Square[];
  color: Color;
  target?: Square;
  lineSquares: Square[];
}

export interface DiscoveryTriggerInfo {
  blocker: Square;
  slider: Square;
  target: Square;
  color: Color;
}

export function detectBatteriesAndDiscoveryTriggers(board: ParsedBoard): {
  batteries: BatteryInfo[];
  discoveryTriggers: DiscoveryTriggerInfo[];
} {
  const batteries: BatteryInfo[] = [];
  const discoveryTriggers: DiscoveryTriggerInfo[] = [];
  const seenBatteries = new Set<string>();

  for (const piece of collectPieces(board)) {
    if (piece.role !== 'b' && piece.role !== 'r' && piece.role !== 'q') continue;
    const dirs = piece.role === 'b' ? DIAGONAL : piece.role === 'r' ? ORTHOGONAL : ADJACENT;
    const opp = oppositeColor(piece.color);

    for (const [df, dr] of dirs) {
      const diag = df !== 0 && dr !== 0;
      const lineSquares: Square[] = [];
      let cur = offsetIdx(piece.idx, df, dr);
      let firstFriend: { idx: number; sq: Square; role: PieceRole } | null = null;
      let firstEnemy: { idx: number; sq: Square; role: PieceRole } | null = null;

      while (cur >= 0) {
        const sq = idxToSq(cur);
        lineSquares.push(sq);
        const occ = board.squares[cur];
        if (occ) {
          if (occ.color === piece.color && !firstEnemy) {
            if (!firstFriend) {
              firstFriend = { idx: cur, sq, role: occ.role };
            } else {
              break;
            }
          } else if (occ.color === opp) {
            firstEnemy = { idx: cur, sq, role: occ.role };
            break;
          }
        }
        cur = offsetIdx(cur, df, dr);
      }

      if (firstFriend && sliderMatches(firstFriend.role, diag)) {
        const key = [piece.sq, firstFriend.sq].sort().join('-');
        if (!seenBatteries.has(key)) {
          seenBatteries.add(key);
          batteries.push({
            pieces: [piece.sq, firstFriend.sq],
            color: piece.color,
            ...(firstEnemy ? { target: firstEnemy.sq } : {}),
            lineSquares,
          });
        }
      }

      if (firstFriend && firstEnemy && !sliderMatches(firstFriend.role, diag) &&
        (firstEnemy.role === 'k' || firstEnemy.role === 'q' || firstEnemy.role === 'r')) {
        discoveryTriggers.push({
          blocker: firstFriend.sq,
          slider: piece.sq,
          target: firstEnemy.sq,
          color: piece.color,
        });
      }
    }
  }

  return { batteries, discoveryTriggers };
}

// ---------------------------------------------------------------------------
// 8. Unresolved Tension & Safe Checks
// ---------------------------------------------------------------------------

export interface TensionPair {
  a: Square;
  b: Square;
  label: string;
}

export function detectTensionAndSafeChecks(
  board: ParsedBoard,
  myColor: Color,
): { tensions: TensionPair[]; safeChecks: Uci[]; riskyChecks: Uci[] } {
  const tensions: TensionPair[] = [];
  const seen = new Set<string>();
  const opp = oppositeColor(myColor);

  for (const a of collectPieces(board, myColor)) {
    if (a.role === 'k') continue;
    for (const b of collectPieces(board, opp)) {
      if (b.role === 'k') continue;
      if (
        getAttackersOf(board, b.sq, myColor).includes(a.sq) &&
        getAttackersOf(board, a.sq, opp).includes(b.sq)
      ) {
        const key = `${a.sq}-${b.sq}`;
        if (!seen.has(key)) {
          seen.add(key);
          tensions.push({
            a: a.sq,
            b: b.sq,
            label: `${PIECE_NAMES[a.role]} (${a.sq}) ↔ ${PIECE_NAMES[b.role]} (${b.sq})`,
          });
        }
      }
    }
  }

  const safeChecks: Uci[] = [];
  const riskyChecks: Uci[] = [];
  const turnBoard = boardForTurn(board, myColor);
  for (const move of generateLegalMoves(turnBoard)) {
    const after = applyMove(turnBoard, move);
    if (!isKingInCheck(after, opp)) continue;
    if (isCheckmate(after) || computeSee(turnBoard, move) >= 0) {
      safeChecks.push(move.uci);
    } else {
      riskyChecks.push(move.uci);
    }
  }

  return { tensions, safeChecks, riskyChecks };
}

// ---------------------------------------------------------------------------
// 9. LPDO (Loose Pieces Drop Off) & Harmony
// ---------------------------------------------------------------------------

export function detectLpdoAndHarmony(board: ParsedBoard): {
  lpdoByColor: { w: Square[]; b: Square[] };
  connectedRooks: { w: boolean; b: boolean };
  pawnChainBases: { w: Square[]; b: Square[] };
} {
  const lpdoByColor: { w: Square[]; b: Square[] } = { w: [], b: [] };
  const connectedRooks = { w: false, b: false };
  const pawnChainBases: { w: Square[]; b: Square[] } = { w: [], b: [] };

  for (const color of ['w', 'b'] as const) {
    const pieces = collectPieces(board, color);
    const rooks: number[] = [];
    const dir = pawnStep(color);

    for (const p of pieces) {
      if (p.role === 'r') rooks.push(p.idx);
      if (p.role !== 'k' && p.role !== 'p') {
        const defenders = getAttackersOf(board, p.sq, color);
        if (defenders.length === 0) {
          lpdoByColor[color].push(p.sq);
        }
      }
      if (p.role === 'p') {
        // Pawn-chain base: supports another friendly pawn diagonally ahead, not itself defended by a friendly pawn.
        const defendsAhead = [-1, 1].some((df) => {
          const ahead = offsetIdx(p.idx, df, dir);
          return ahead >= 0 && board.squares[ahead]?.color === color && board.squares[ahead]?.role === 'p';
        });
        const defendedByPawn = [-1, 1].some((df) => {
          const behind = offsetIdx(p.idx, df, -dir);
          return behind >= 0 && board.squares[behind]?.color === color && board.squares[behind]?.role === 'p';
        });
        if (defendsAhead && !defendedByPawn) {
          pawnChainBases[color].push(p.sq);
        }
      }
    }

    if (rooks.length >= 2) {
      for (let i = 0; i < rooks.length; i++) {
        for (let j = i + 1; j < rooks.length; j++) {
          const r1 = rooks[i];
          const r2 = rooks[j];
          const between = lineSquaresBetween(r1, r2);
          if (!between) continue;
          const sameLine = fileOf(r1) === fileOf(r2) || rankOf(r1) === rankOf(r2);
          if (sameLine && between.every((sq) => !board.squares[sqToIdx(sq)])) {
            connectedRooks[color] = true;
          }
        }
      }
    }
  }

  return { lpdoByColor, connectedRooks, pawnChainBases };
}

// ---------------------------------------------------------------------------
// 10. Open Highways (Open Files, 7th/2nd Rank, Long Diagonals)
// ---------------------------------------------------------------------------

export function detectOpenHighways(board: ParsedBoard): {
  openFiles: Array<{ file: string; controller: Color | 'contested' }>;
  seventhRank: Array<{ sq: Square; color: Color }>;
  longDiagonals: Array<{ name: 'a1-h8' | 'h1-a8'; controller: Color }>;
} {
  const openFiles: Array<{ file: string; controller: Color | 'contested' }> = [];
  for (let f = 0; f < 8; f++) {
    let hasPawn = false;
    let wMajor = 0;
    let bMajor = 0;
    for (let r = 0; r < 8; r++) {
      const p = board.squares[r * 8 + f];
      if (!p) continue;
      if (p.role === 'p') {
        hasPawn = true;
        break;
      }
      if (p.role === 'r' || p.role === 'q') {
        if (p.color === 'w') wMajor++;
        else bMajor++;
      }
    }
    if (!hasPawn) {
      const controller: Color | 'contested' =
        wMajor > bMajor ? 'w' : bMajor > wMajor ? 'b' : 'contested';
      openFiles.push({ file: FILES[f], controller });
    }
  }

  const seventhRank: Array<{ sq: Square; color: Color }> = [];
  for (let f = 0; f < 8; f++) {
    const wPiece = board.squares[6 * 8 + f];
    if (wPiece?.color === 'w' && (wPiece.role === 'r' || wPiece.role === 'q')) {
      seventhRank.push({ sq: idxToSq(6 * 8 + f), color: 'w' });
    }
    const bPiece = board.squares[1 * 8 + f];
    if (bPiece?.color === 'b' && (bPiece.role === 'r' || bPiece.role === 'q')) {
      seventhRank.push({ sq: idxToSq(1 * 8 + f), color: 'b' });
    }
  }

  const longDiagonals: Array<{ name: 'a1-h8' | 'h1-a8'; controller: Color }> = [];
  const diagDefs: Array<{ name: 'a1-h8' | 'h1-a8'; idxs: number[] }> = [
    { name: 'a1-h8', idxs: [0, 9, 18, 27, 36, 45, 54, 63] },
    { name: 'h1-a8', idxs: [7, 14, 21, 28, 35, 42, 49, 56] },
  ];
  for (const diag of diagDefs) {
    let wCount = 0;
    let bCount = 0;
    let pawns = 0;
    for (const idx of diag.idxs) {
      const p = board.squares[idx];
      if (!p) continue;
      if (p.role === 'p') pawns++;
      if (p.role === 'b' || p.role === 'q') {
        if (p.color === 'w') wCount++;
        else bCount++;
      }
    }
    if (pawns <= 1 && wCount !== bCount) {
      longDiagonals.push({ name: diag.name, controller: wCount > bCount ? 'w' : 'b' });
    }
  }

  return { openFiles, seventhRank, longDiagonals };
}

// ---------------------------------------------------------------------------
// 11. Checkmate Pattern Proximity
// ---------------------------------------------------------------------------

export interface CheckmatePatternMatch {
  pattern: string;
  victimColor: Color;
  kingSq: Square;
  summary: string;
}

export function detectCheckmatePatternProximity(board: ParsedBoard): CheckmatePatternMatch[] {
  const matches: CheckmatePatternMatch[] = [];

  for (const victim of ['w', 'b'] as const) {
    const atk = oppositeColor(victim);
    const kIdx = findKingIdx(board, victim);
    if (kIdx < 0) continue;
    const kf = fileOf(kIdx);
    const kr = rankOf(kIdx);
    const kSq = idxToSq(kIdx);
    const backRank = victim === 'w' ? 0 : 7;
    const forward = victim === 'w' ? 1 : -1;

    // 1. Back-Rank threat: king on back rank, trapped by own pawns in front, enemy rook/queen on board.
    if (kr === backRank) {
      let trappedByPawns = 0;
      let checkedFiles = 0;
      for (const df of [-1, 0, 1]) {
        const nf = kf + df;
        if (nf < 0 || nf > 7) continue;
        checkedFiles++;
        const front = board.squares[(kr + forward) * 8 + nf];
        if (front?.color === victim && front.role === 'p') trappedByPawns++;
      }
      const enemyHeavy = collectPieces(board, atk).some((p) => p.role === 'r' || p.role === 'q');
      if (enemyHeavy && trappedByPawns === checkedFiles && checkedFiles >= 2) {
        matches.push({
          pattern: 'Back-Rank',
          victimColor: victim,
          kingSq: kSq,
          summary: `${victim === 'w' ? 'White' : 'Black'} king lacks luft on the back rank`,
        });
      }
    }

    // 2. Smothered: king in corner or edge box surrounded on all adjacent squares by own pieces while enemy knight exists nearby.
    const isCorner = (kf === 0 || kf === 7) && (kr === 0 || kr === 7);
    if (isCorner) {
      let adjTotal = 0;
      let ownBlocking = 0;
      for (const [df, dr] of ADJACENT) {
        const n = offsetIdx(kIdx, df, dr);
        if (n < 0) continue;
        adjTotal++;
        if (board.squares[n]?.color === victim) ownBlocking++;
      }
      const nearKnight = collectPieces(board, atk).some(
        (p) => p.role === 'n' && Math.abs(fileOf(p.idx) - kf) <= 3 && Math.abs(rankOf(p.idx) - kr) <= 3,
      );
      if (nearKnight && ownBlocking === adjTotal) {
        matches.push({
          pattern: 'Smothered',
          victimColor: victim,
          kingSq: kSq,
          summary: `Cornered king boxed by own pieces near an enemy knight`,
        });
      }
    }

    // 3. Arabian: corner king + enemy rook + enemy knight within tight distance covering corner.
    if (isCorner) {
      const hasRook = collectPieces(board, atk).some(
        (p) => p.role === 'r' && (Math.abs(fileOf(p.idx) - kf) <= 2 || Math.abs(rankOf(p.idx) - kr) <= 2),
      );
      const hasKnight = collectPieces(board, atk).some(
        (p) => p.role === 'n' && Math.abs(fileOf(p.idx) - kf) === 2 && Math.abs(rankOf(p.idx) - kr) === 2,
      );
      if (hasRook && hasKnight) {
        matches.push({
          pattern: 'Arabian',
          victimColor: victim,
          kingSq: kSq,
          summary: `Rook + knight closing on cornered king`,
        });
      }
    }

    // 4. Anastasia: king on a/h file, enemy knight 2 files inward same rank, enemy rook/queen aligned on h/a file.
    if (kf === 0 || kf === 7) {
      const inward = kf === 0 ? 2 : -2;
      const knightNear = board.squares[kr * 8 + (kf + inward)];
      const hasOpenHeavy = collectPieces(board, atk).some(
        (p) => (p.role === 'r' || p.role === 'q') && fileOf(p.idx) === kf,
      );
      if (knightNear?.color === atk && knightNear.role === 'n' && hasOpenHeavy) {
        matches.push({
          pattern: 'Anastasia',
          victimColor: victim,
          kingSq: kSq,
          summary: `Knight + rook/queen box forming on the edge file`,
        });
      }
    }

    // 5. Boden: king on back rank flanked by own piece, enemy bishop pair attacking intersecting diagonals around king.
    if (kr === backRank) {
      const atkBishops = collectPieces(board, atk).filter((p) => p.role === 'b');
      if (atkBishops.length >= 2) {
        const colors = new Set(atkBishops.map((b) => squareColorParity(b.idx)));
        const nearBishops = atkBishops.filter(
          (b) => Math.abs(fileOf(b.idx) - kf) <= 4 && Math.abs(rankOf(b.idx) - kr) <= 4,
        );
        if (colors.size === 2 && nearBishops.length >= 2) {
          const ownFlank = [-1, 1].some((df) => {
            const adj = offsetIdx(kIdx, df, 0);
            return adj >= 0 && board.squares[adj]?.color === victim;
          });
          if (ownFlank) {
            matches.push({
              pattern: 'Boden',
              victimColor: victim,
              kingSq: kSq,
              summary: `Criss-crossing enemy bishops targeting boxed king`,
            });
          }
        }
      }
    }

    // 6. Epaulette: own pieces occupy both squares flanking king on the same rank.
    const left = offsetIdx(kIdx, -1, 0);
    const right = offsetIdx(kIdx, 1, 0);
    if (
      left >= 0 && right >= 0 &&
      board.squares[left]?.color === victim &&
      board.squares[right]?.color === victim &&
      collectPieces(board, atk).some((p) => p.role === 'q' || p.role === 'r') &&
      isKingInCheck(board, victim)
    ) {
      matches.push({
        pattern: 'Epaulette',
        victimColor: victim,
        kingSq: kSq,
        summary: `King flanked by own pieces under frontal check`,
      });
    }
  }

  return matches;
}

// ---------------------------------------------------------------------------
// 12. Stalemate & Perpetual-Check Trap Guard
// ---------------------------------------------------------------------------

export interface StalemateGuardAlert {
  kind: 'stalemate_trap' | 'defensive_stalemate' | 'perpetual_risk';
  message: string;
}

export function detectStalemateAndPerpetualGuard(
  board: ParsedBoard,
  score: Score | null,
  myColor: Color,
): StalemateGuardAlert | null {
  const opp = oppositeColor(myColor);
  const myScoreCp = score
    ? (board.turn === myColor ? scoreApproxCp(score) : -scoreApproxCp(score))
    : 0;

  const oppLegal = generateLegalMoves(boardForTurn(board, opp));
  const oppInCheck = isKingInCheck(board, opp);

  if (myScoreCp >= 300) {
    if (!oppInCheck && oppLegal.length === 0) {
      return { kind: 'stalemate_trap', message: 'Stalemate! Opponent has zero legal moves.' };
    }
    if (!oppInCheck && oppLegal.length <= 2) {
      const oppKingIdx = findKingIdx(board, opp);
      const onlyKingLeft = collectPieces(board, opp).every((p) => p.role === 'k' || p.role === 'p');
      if (oppKingIdx >= 0 && onlyKingLeft) {
        return {
          kind: 'stalemate_trap',
          message: `Watch for stalemate — opponent has only ${oppLegal.length} legal move${oppLegal.length === 1 ? '' : 's'}.`,
        };
      }
    }
    // Perpetual check risk when winning side's king has few safe squares and opponent has a queen.
    const myKingIdx = findKingIdx(board, myColor);
    const oppHasQueen = collectPieces(board, opp).some((p) => p.role === 'q');
    if (myKingIdx >= 0 && oppHasQueen) {
      let safeKingAdj = 0;
      for (const [df, dr] of ADJACENT) {
        const n = offsetIdx(myKingIdx, df, dr);
        if (n < 0) continue;
        if (!board.squares[n] && !isSquareAttacked(board, idxToSq(n), opp)) safeKingAdj++;
      }
      if (safeKingAdj === 0 && isKingInCheck(board, myColor)) {
        return {
          kind: 'perpetual_risk',
          message: 'King is boxed in under check — watch for perpetual-check draw.',
        };
      }
    }
  }

  // Defensive stalemate opportunity when losing.
  if (myScoreCp <= -300) {
    const myLegal = generateLegalMoves(boardForTurn(board, myColor));
    if (!isKingInCheck(board, myColor) && myLegal.length <= 2) {
      return {
        kind: 'defensive_stalemate',
        message: 'King is nearly trapped — look for a stalemate defense.',
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 13. CCT Counts (Distinct Legal UCI Sets for Checks / Captures / Threats)
// ---------------------------------------------------------------------------

export interface CctSideCounts {
  checks: number;
  captures: number;
  threats: number;
}

function computeCctForColor(board: ParsedBoard, color: Color): CctSideCounts {
  const turnBoard = boardForTurn(board, color);
  const opp = oppositeColor(color);
  const checks = new Set<Uci>();
  const captures = new Set<Uci>();
  const threats = new Set<Uci>();

  for (const move of generateLegalMoves(turnBoard)) {
    const after = applyMove(turnBoard, move);
    if (isKingInCheck(after, opp)) checks.add(move.uci);
    if (move.captured) captures.add(move.uci);
    const created = movesAttackingTargetFrom(turnBoard, after, move);
    if (created.length > 0 && !isKingInCheck(after, opp)) {
      threats.add(move.uci);
    }
  }

  return { checks: checks.size, captures: captures.size, threats: threats.size };
}

export function computeCctCounts(
  board: ParsedBoard,
  myColor: Color,
): { my: CctSideCounts; opp: CctSideCounts } {
  return {
    my: computeCctForColor(board, myColor),
    opp: computeCctForColor(board, oppositeColor(myColor)),
  };
}

// ---------------------------------------------------------------------------
// 14. Opponent Intent Radar (Verified Before/After Diff)
// ---------------------------------------------------------------------------

export interface OpponentIntentItem {
  kind: 'attack' | 'lost_defender' | 'opened_line';
  square: Square;
  from: Square;
  via?: Square;
  defended: boolean;
  label: string;
}

export interface OpponentIntentReport {
  lastMoveUci: string | null;
  newlyAttacked: OpponentIntentItem[];
  lostDefenders: OpponentIntentItem[];
  openedLines: OpponentIntentItem[];
  summary: string | null;
}

export function analyzeOpponentIntent(
  prevFen: string | null,
  fen: string,
  lastMoveUci: string | null,
  myColor: Color,
): OpponentIntentReport {
  const empty: OpponentIntentReport = {
    lastMoveUci,
    newlyAttacked: [],
    lostDefenders: [],
    openedLines: [],
    summary: null,
  };
  if (!prevFen || !lastMoveUci) return empty;
  const before = parseFen(prevFen);
  const after = parseFen(fen);
  if (!before || !after) return empty;
  const played = applyUciMove(before, lastMoveUci);
  if (!played) return empty;

  const opp = oppositeColor(myColor);
  const { move } = played;
  const newlyAttacked: OpponentIntentItem[] = [];
  const lostDefenders: OpponentIntentItem[] = [];
  const openedLines: OpponentIntentItem[] = [];

  for (let idx = 0; idx < 64; idx++) {
    const pieceAfter = after.squares[idx];
    if (!pieceAfter || pieceAfter.color !== myColor || pieceAfter.role === 'k') continue;
    const sq = idxToSq(idx);
    const defendersAfter = getAttackersOf(after, sq, myColor);
    const defended = defendersAfter.length > 0;
    const attackersAfter = getAttackersOf(after, sq, opp);
    const attackersBefore = getAttackersOf(before, sq, opp);

    // 1. Newly attacked friendly pieces (distinguish defended vs undefended!).
    for (const aSq of attackersAfter) {
      const wasSameAttacker = attackersBefore.includes(aSq) && aSq !== move.to;
      if (wasSameAttacker) continue;
      // Check if an intervening square became empty (discovered / opened line).
      const between = lineSquaresBetween(sqToIdx(aSq), idx);
      const via = between?.find((bSq) => before.squares[sqToIdx(bSq)] && !after.squares[sqToIdx(bSq)]);
      if (via && aSq !== move.to) {
        openedLines.push({
          kind: 'opened_line',
          square: sq,
          from: aSq,
          via,
          defended,
          label: `Opened line from ${aSq} to ${sq} via ${via}${defended ? ' (defended)' : ' (undefended)'}`,
        });
      } else {
        newlyAttacked.push({
          kind: 'attack',
          square: sq,
          from: aSq,
          defended,
          label: `${PIECE_NAMES[pieceAfter.role]} on ${sq} attacked by ${aSq}${defended ? ' (defended)' : ' (undefended)'}`,
        });
      }
    }

    // 2. Lost defenders (a friendly defender stopped protecting `sq`).
    const defendersBefore = getAttackersOf(before, sq, myColor);
    for (const dSq of defendersBefore) {
      if (!defendersAfter.includes(dSq) && attackersAfter.length > 0) {
        lostDefenders.push({
          kind: 'lost_defender',
          square: sq,
          from: dSq,
          defended,
          label: `${PIECE_NAMES[pieceAfter.role]} on ${sq} lost defender from ${dSq}${defended ? ' (still defended)' : ' (now undefended)'}`,
        });
      }
    }
  }

  // Also check opened slider lines aimed at our King.
  const myKingIdx = findKingIdx(after, myColor);
  if (myKingIdx >= 0) {
    const kSq = idxToSq(myKingIdx);
    const kAttackersAfter = getAttackersOf(after, kSq, opp);
    const kAttackersBefore = getAttackersOf(before, kSq, opp);
    for (const aSq of kAttackersAfter) {
      if (kAttackersBefore.includes(aSq) || aSq === move.to) continue;
      const between = lineSquaresBetween(sqToIdx(aSq), myKingIdx);
      const via = between?.find((bSq) => before.squares[sqToIdx(bSq)] && !after.squares[sqToIdx(bSq)]);
      if (via) {
        openedLines.push({
          kind: 'opened_line',
          square: kSq,
          from: aSq,
          via,
          defended: false,
          label: `Discovered check line from ${aSq} to king on ${kSq} via ${via}`,
        });
      }
    }
  }

  let summary: string | null = null;
  const urgentHanging = newlyAttacked.find((x) => !x.defended) ?? lostDefenders.find((x) => !x.defended);
  if (urgentHanging) {
    summary = urgentHanging.label;
  } else if (openedLines.length > 0) {
    summary = openedLines[0].label;
  } else if (newlyAttacked.length > 0) {
    summary = newlyAttacked[0].label;
  } else if (lostDefenders.length > 0) {
    summary = lostDefenders[0].label;
  }

  return { lastMoveUci, newlyAttacked, lostDefenders, openedLines, summary };
}

// ---------------------------------------------------------------------------
// 15. Piece Destination SEE Coloring, Hover Inspector & Sole-Defender Warning
// ---------------------------------------------------------------------------

export interface PieceDestinationEntry {
  to: Square;
  uci: Uci;
  safety: 'safe' | 'risky' | 'blunder';
  seeDelta: number;
  reason: string;
}

export interface PieceDestinationReport {
  fromSq: Square;
  piece: { color: Color; role: PieceRole };
  destinations: PieceDestinationEntry[];
  inspector: { attackers: Square[]; defenders: Square[]; netStatus: string };
  soleDefenderOf: Array<{ sq: Square; label: string }>;
}

export function evaluatePieceDestinations(fen: string, fromSq: Square): PieceDestinationReport | null {
  const board = parseFen(fen);
  if (!board) return null;
  const fromIdx = sqToIdx(fromSq);
  if (fromIdx < 0) return null;
  const piece = board.squares[fromIdx];
  if (!piece) return null;

  const opp = oppositeColor(piece.color);
  const attackers = getAttackersOf(board, fromSq, opp);
  const defenders = getAttackersOf(board, fromSq, piece.color);

  let netStatus = 'Uncontested';
  if (attackers.length > 0) {
    if (defenders.length === 0) {
      netStatus = piece.role === 'k' ? 'In check' : 'Hanging (undefended)';
    } else {
      const seeLoss = computeSquareSee(board, fromSq, opp);
      netStatus = seeLoss > 0 ? `Underdefended (risks ${seeLoss})` : 'Defended';
    }
  } else if (defenders.length > 0) {
    netStatus = 'Protected';
  }

  // Sole-Defender ("Leaving Behind") warning:
  // friendly pieces or king-ring squares exclusively guarded by fromSq while attacked by enemy.
  const soleDefenderOf: Array<{ sq: Square; label: string }> = [];
  for (let idx = 0; idx < 64; idx++) {
    if (idx === fromIdx) continue;
    const p = board.squares[idx];
    if (!p || p.color !== piece.color || p.role === 'k') continue;
    const sq = idxToSq(idx);
    const curDef = getAttackersOf(board, sq, piece.color);
    const curAtk = getAttackersOf(board, sq, opp);
    if (curAtk.length > 0 && curDef.length === 1 && curDef[0] === fromSq) {
      soleDefenderOf.push({ sq, label: `Sole defender of ${PIECE_NAMES[p.role]} on ${sq}` });
    }
  }

  const kingIdx = findKingIdx(board, piece.color);
  if (kingIdx >= 0) {
    for (const [df, dr] of ADJACENT) {
      const ringIdx = offsetIdx(kingIdx, df, dr);
      if (ringIdx < 0 || ringIdx === fromIdx) continue;
      const ringSq = idxToSq(ringIdx);
      const occupant = board.squares[ringIdx];
      if (occupant?.color === piece.color) continue;
      const curAtk = getAttackersOf(board, ringSq, opp);
      const curDef = getAttackersOf(board, ringSq, piece.color);
      if (curAtk.length > 0 && curDef.length === 1 && curDef[0] === fromSq) {
        soleDefenderOf.push({ sq: ringSq, label: `Sole defender of king-ring square ${ringSq}` });
      }
    }
  }

  const turnBoard = boardForTurn(board, piece.color);
  const legalFromHere = generateLegalMoves(turnBoard).filter((m) => m.from === fromSq);
  const destinations: PieceDestinationEntry[] = legalFromHere.map((move) => {
    const after = applyMove(turnBoard, move);
    if (isCheckmate(after)) {
      return { to: move.to, uci: move.uci, safety: 'safe', seeDelta: 100, reason: 'Checkmate' };
    }
    const seeDelta = computeSee(turnBoard, move);
    let safety: 'safe' | 'risky' | 'blunder';
    let reason: string;
    if (seeDelta <= -2) {
      safety = 'blunder';
      reason = `Loses ~${Math.abs(seeDelta)} pawn${Math.abs(seeDelta) === 1 ? '' : 's'} by exchange`;
    } else if (seeDelta < 0) {
      safety = 'risky';
      reason = `Loses ~${Math.abs(seeDelta)} pawn by exchange`;
    } else {
      safety = 'safe';
      reason = move.captured
        ? (seeDelta > 0 ? `Wins ~${seeDelta}` : 'Equal trade')
        : 'Safe square';
    }
    // Note leaving behind a sole defender (ignoring captures that eliminate the attacker itself).
    if (safety === 'safe' && soleDefenderOf.length > 0) {
      const movedMask = buildWithMovedMask(turnBoard, fromIdx, sqToIdx(move.to));
      const stillDefended = getAttackersOf(after, soleDefenderOf[0].sq, piece.color).includes(move.to);
      if (!stillDefended && movedMask !== 0n && isSquareAttacked(after, soleDefenderOf[0].sq, opp)) {
        reason = `Leaves ${soleDefenderOf[0].sq} undefended`;
      }
    }
    return { to: move.to, uci: move.uci, safety, seeDelta, reason };
  });

  return {
    fromSq,
    piece: { color: piece.color, role: piece.role },
    destinations,
    inspector: { attackers, defenders, netStatus },
    soleDefenderOf,
  };
}

// ---------------------------------------------------------------------------
// 16. Whole-Board Tunnel-Vision Breaker
// ---------------------------------------------------------------------------

export interface TunnelVisionAlert {
  focusedWing: 'queenside' | 'kingside';
  neglectedWing: 'queenside' | 'kingside';
  threatSq: Square;
  message: string;
}

function wingOfSquare(sq: Square): 'queenside' | 'kingside' | null {
  const f = fileOf(sq);
  if (f >= 0 && f <= 2) return 'queenside';
  if (f >= 5 && f <= 7) return 'kingside';
  return null;
}

export function detectTunnelVisionAlert(
  board: ParsedBoard,
  historyUci: string[],
  myColor: Color,
): TunnelVisionAlert | null {
  if (historyUci.length < 4) return null;

  // Determine the color of the last move from board.turn.
  const lastMover = oppositeColor(board.turn);
  const myRecentWings: Array<'queenside' | 'kingside' | null> = [];
  const allRecentWings: Array<'queenside' | 'kingside' | null> = [];

  for (let i = historyUci.length - 1; i >= 0; i--) {
    const uci = historyUci[i];
    const to = uci.slice(2, 4);
    const wing = wingOfSquare(to);
    if (allRecentWings.length < 4) allRecentWings.push(wing);
    const pliesBack = historyUci.length - 1 - i;
    const mover = pliesBack % 2 === 0 ? lastMover : oppositeColor(lastMover);
    if (mover === myColor && myRecentWings.length < 4) {
      myRecentWings.push(wing);
    }
    if (myRecentWings.length >= 4 && allRecentWings.length >= 4) break;
  }

  let focusedWing: 'queenside' | 'kingside' | null = null;
  if (myRecentWings.length === 4 && myRecentWings[0] && myRecentWings.every((w) => w === myRecentWings[0])) {
    focusedWing = myRecentWings[0];
  } else if (allRecentWings.length === 4 && allRecentWings[0] && allRecentWings.every((w) => w === allRecentWings[0])) {
    focusedWing = allRecentWings[0];
  }
  if (!focusedWing) return null;

  const neglectedWing: 'queenside' | 'kingside' = focusedWing === 'queenside' ? 'kingside' : 'queenside';
  const opp = oppositeColor(myColor);
  const inNeglected = (sq: Square) => wingOfSquare(sq) === neglectedWing;

  // Check for active undefended friendly piece on the neglected wing.
  for (const p of collectPieces(board, myColor)) {
    if (p.role === 'k' || p.role === 'p' || !inNeglected(p.sq)) continue;
    if (getAttackersOf(board, p.sq, myColor).length === 0 &&
      (isSquareAttacked(board, p.sq, opp) || !hasNeighborFriendlyPawn(board, p.idx, myColor))) {
      return {
        focusedWing,
        neglectedWing,
        threatSq: p.sq,
        message: `4 straight moves on the ${focusedWing} — check undefended ${PIECE_NAMES[p.role].toLowerCase()} on ${p.sq}.`,
      };
    }
  }

  // Check for enemy passed pawn on the neglected wing.
  for (const p of collectPieces(board, opp)) {
    if (p.role !== 'p' || !inNeglected(p.sq)) continue;
    if (isPassedPawnAt(board, p.idx, opp)) {
      return {
        focusedWing,
        neglectedWing,
        threatSq: p.sq,
        message: `4 straight moves on the ${focusedWing} — watch enemy passed pawn on ${p.sq}.`,
      };
    }
  }

  // Check for long-range enemy sniper bishop targeting the neglected wing or from it.
  for (const p of collectPieces(board, opp)) {
    if (p.role !== 'b' || !inNeglected(p.sq)) continue;
    const rays = DIAGONAL.some(([df, dr]) => {
      let cur = offsetIdx(p.idx, df, dr);
      let steps = 0;
      while (cur >= 0) {
        steps++;
        const occ = board.squares[cur];
        if (occ) return steps >= 3 && occ.color === myColor;
        cur = offsetIdx(cur, df, dr);
      }
      return steps >= 4;
    });
    if (rays) {
      return {
        focusedWing,
        neglectedWing,
        threatSq: p.sq,
        message: `4 straight moves on the ${focusedWing} — enemy bishop on ${p.sq} eyes the board.`,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 17. "Opponent's Eyes" Perspective Summary
// ---------------------------------------------------------------------------

export interface OpponentsEyesSummary {
  topActivePieces: Array<{ sq: Square; role: PieceRole; mobility: number }>;
  cct: CctSideCounts;
  mostUrgentTarget: { sq: Square; role: PieceRole; reason: string } | null;
}

export function buildOpponentsEyesSummary(board: ParsedBoard, myColor: Color): OpponentsEyesSummary {
  const opp = oppositeColor(myColor);
  const oppBoard = boardForTurn(board, opp);
  const oppMoves = generateLegalMoves(oppBoard);
  const mobBySq = new Map<Square, { role: PieceRole; mobility: number }>();

  for (const m of oppMoves) {
    if (m.piece === 'p' || m.piece === 'k') continue;
    const cur = mobBySq.get(m.from);
    if (cur) cur.mobility++;
    else mobBySq.set(m.from, { role: m.piece, mobility: 1 });
  }

  const topActivePieces = [...mobBySq.entries()]
    .map(([sq, info]) => ({ sq, ...info }))
    .sort((a, b) => b.mobility - a.mobility || ROLE_ORDER[b.role] - ROLE_ORDER[a.role])
    .slice(0, 2);

  const cct = computeCctForColor(board, opp);

  let mostUrgentTarget: OpponentsEyesSummary['mostUrgentTarget'] = null;
  let bestUrgency = -1;
  for (const p of collectPieces(board, myColor)) {
    if (p.role === 'k') continue;
    const atk = getAttackersOf(board, p.sq, opp);
    if (!atk.length) continue;
    const def = getAttackersOf(board, p.sq, myColor);
    const val = pieceValue(p.role);
    if (def.length === 0 && val * 10 > bestUrgency) {
      bestUrgency = val * 10;
      mostUrgentTarget = { sq: p.sq, role: p.role, reason: `Undefended ${PIECE_NAMES[p.role].toLowerCase()}` };
    } else {
      const see = computeSquareSee(board, p.sq, opp);
      if (see > 0 && see * 8 > bestUrgency) {
        bestUrgency = see * 8;
        mostUrgentTarget = { sq: p.sq, role: p.role, reason: `Underdefended (risks ${see})` };
      } else if (bestUrgency < 0) {
        bestUrgency = val;
        mostUrgentTarget = { sq: p.sq, role: p.role, reason: `Attacked (currently defended)` };
      }
    }
  }

  return { topActivePieces, cct, mostUrgentTarget };
}

// ---------------------------------------------------------------------------
// 18. 3-Step Progressive Hint Ladder (Strict Step Gating)
// ---------------------------------------------------------------------------

export type HintStepResult =
  | null
  | { step: 1; fromSq: Square; pieceName: string }
  | { step: 2; fromSq: Square; pieceName: string; reasonTag: string; targetZoneSquares: Square[] }
  | { step: 3; fromSq: Square; pieceName: string; reasonTag: string; targetZoneSquares: Square[]; bestUci: Uci; bestSan: string };

export function buildHintStep(
  fen: string,
  bestUci: string,
  score: Score | null,
  secondScore: Score | null,
  step: 0 | 1 | 2 | 3,
): HintStepResult {
  if (step === 0) return null;
  const board = parseFen(fen);
  if (!board) return null;
  const applied = applyUciMove(board, bestUci);
  if (!applied) return null;

  const { move, board: after } = applied;
  const fromSq = move.from;
  const pieceName = PIECE_NAMES[move.piece];

  if (step === 1) {
    return { step: 1, fromSq, pieceName };
  }

  const opp = oppositeColor(move.color);
  const gap = score && secondScore ? scoreApproxCp(score) - scoreApproxCp(secondScore) : 0;
  let reasonTag = 'Best positional move';
  if (isCheckmate(after)) {
    reasonTag = 'Checkmate';
  } else if (score?.type === 'mate' && score.value > 0) {
    reasonTag = 'Forcing mate';
  } else if (isKingInCheck(after, opp)) {
    reasonTag = 'Forcing check';
  } else if (move.captured) {
    reasonTag = computeSee(board, move) > 0 ? 'Wins material' : 'Key exchange';
  } else if (move.promotion) {
    reasonTag = 'Pawn promotion';
  } else if (move.isCastle) {
    reasonTag = 'King safety';
  } else if (gap >= 150) {
    reasonTag = 'Tactical resource';
  } else if (move.piece === 'p') {
    reasonTag = 'Pawn structure / space';
  } else if (rankOf(move.from) === (move.color === 'w' ? 0 : 7) && (move.piece === 'n' || move.piece === 'b')) {
    reasonTag = 'Development';
  }

  // Target zone: destination square plus adjacent squares to avoid leaking the exact landing square trivially when possible.
  const toIdx = sqToIdx(move.to);
  const zoneSet = new Set<Square>([move.to]);
  for (const [df, dr] of ORTHOGONAL) {
    const n = offsetIdx(toIdx, df, dr);
    if (n >= 0 && zoneSet.size < 4) zoneSet.add(idxToSq(n));
  }
  const targetZoneSquares = [...zoneSet].sort();

  if (step === 2) {
    return { step: 2, fromSq, pieceName, reasonTag, targetZoneSquares };
  }

  const bestSan = uciToSan(board, bestUci) ?? bestUci;
  return { step: 3, fromSq, pieceName, reasonTag, targetZoneSquares, bestUci: move.uci, bestSan };
}
