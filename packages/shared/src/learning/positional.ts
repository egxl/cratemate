import type { EndgameTbInfo, Score } from '../protocol';
import {
  fileOf,
  generateLegalMoves,
  getAttackersOf,
  idxToSq,
  isInsufficientMaterial,
  isSquareAttacked,
  oppositeColor,
  parseFen,
  pieceValue,
  rankOf,
  sqToIdx,
  type Color,
  type ParsedBoard,
  type PieceRole,
  type Square,
} from './board';
import { scoreApproxCp } from './quality';

const FILES = 'abcdefgh';
const ORTHOGONAL = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const ADJACENT = [...ORTHOGONAL, [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

function offsetIdx(idx: number, df: number, dr: number): number {
  const f = (idx % 8) + df;
  const r = Math.floor(idx / 8) + dr;
  return f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1;
}

function squareColorParity(idx: number): 0 | 1 {
  return ((fileOf(idx) + rankOf(idx)) % 2) as 0 | 1;
}

function pawnStep(color: Color): number {
  return color === 'w' ? 1 : -1;
}

function findKingIdx(board: ParsedBoard, color: Color): number {
  return board.squares.findIndex((p) => p?.color === color && p.role === 'k');
}

function boardForTurn(board: ParsedBoard, turn: Color): ParsedBoard {
  return board.turn === turn ? board : { ...board, turn, enPassant: null };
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

function countByRole(board: ParsedBoard, color: Color): Record<PieceRole, number> {
  const counts: Record<PieceRole, number> = { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 };
  for (const p of board.squares) {
    if (p?.color === color) counts[p.role]++;
  }
  return counts;
}

function isPassedPawn(board: ParsedBoard, idx: number, color: Color): boolean {
  const f = fileOf(idx);
  const r = rankOf(idx);
  const opp = oppositeColor(color);
  const dir = pawnStep(color);
  for (let i = 0; i < 64; i++) {
    const p = board.squares[i];
    if (p?.color !== opp || p.role !== 'p') continue;
    if (Math.abs(fileOf(i) - f) > 1) continue;
    if ((rankOf(i) - r) * dir > 0) return false;
  }
  return true;
}

function pawnFileCounts(board: ParsedBoard, color: Color): number[] {
  const files = Array<number>(8).fill(0);
  for (let i = 0; i < 64; i++) {
    const p = board.squares[i];
    if (p?.color === color && p.role === 'p') files[fileOf(i)]++;
  }
  return files;
}

function pawnIslandsCount(files: number[]): number {
  let islands = 0;
  let inIsland = false;
  for (let f = 0; f < 8; f++) {
    if (files[f] > 0 && !inIsland) {
      islands++;
      inIsland = true;
    } else if (files[f] === 0) {
      inIsland = false;
    }
  }
  return islands;
}

function canEnemyPawnEverAttack(board: ParsedBoard, idx: number, defenderColor: Color): boolean {
  const f = fileOf(idx);
  const r = rankOf(idx);
  const dir = pawnStep(defenderColor);
  // Friendly pawns that could defend idx must be on adjacent files behind (or on the same rank if not yet moved past).
  for (let i = 0; i < 64; i++) {
    const p = board.squares[i];
    if (p?.color !== defenderColor || p.role !== 'p') continue;
    if (Math.abs(fileOf(i) - f) !== 1) continue;
    const behindDelta = (r - rankOf(i)) * dir;
    if (behindDelta >= 1) return true;
  }
  return false;
}

function detectPhase(board: ParsedBoard, plyCount: number): 'opening' | 'middlegame' | 'endgame' {
  let nonPawnMaterial = 0;
  for (const p of board.squares) {
    if (!p || p.role === 'k' || p.role === 'p') continue;
    nonPawnMaterial += pieceValue(p.role);
  }
  if (nonPawnMaterial <= 26 || (countByRole(board, 'w').q === 0 && countByRole(board, 'b').q === 0 && nonPawnMaterial <= 30)) {
    return 'endgame';
  }
  if (plyCount <= 20) return 'opening';
  return 'middlegame';
}

function badBishopBlockedPawns(board: ParsedBoard, idx: number, color: Color): number {
  const parity = squareColorParity(idx);
  let count = 0;
  for (let i = 0; i < 64; i++) {
    const p = board.squares[i];
    if (p?.color === color && p.role === 'p' && squareColorParity(i) === parity) count++;
  }
  return count;
}

// ---------------------------------------------------------------------------
// 1. Positional & Endgame WDL Radar
// ---------------------------------------------------------------------------

export interface PositionalRadar {
  phase: 'opening' | 'middlegame' | 'endgame';
  passedPawns: { w: Square[]; b: Square[] };
  isolatedPawns: { w: Square[]; b: Square[] };
  doubledPawns: { w: Square[]; b: Square[] };
  outposts: { w: Square[]; b: Square[] };
  openFiles: string[];
  semiOpenFiles: { w: string[]; b: string[] };
  wdlLabel: { status: 'winning' | 'drawn' | 'losing' | null; verified: boolean };
}

export function analyzePositionalRadar(
  board: ParsedBoard,
  plyCount: number,
  score: Score | null,
  tb?: EndgameTbInfo | null,
  myColor?: Color,
): PositionalRadar {
  const phase = detectPhase(board, plyCount);
  const passedPawns = { w: [] as Square[], b: [] as Square[] };
  const isolatedPawns = { w: [] as Square[], b: [] as Square[] };
  const doubledPawns = { w: [] as Square[], b: [] as Square[] };
  const outposts = { w: [] as Square[], b: [] as Square[] };
  const openFiles: string[] = [];
  const semiOpenFiles = { w: [] as string[], b: [] as string[] };

  const wFiles = pawnFileCounts(board, 'w');
  const bFiles = pawnFileCounts(board, 'b');

  for (let f = 0; f < 8; f++) {
    if (wFiles[f] === 0 && bFiles[f] === 0) openFiles.push(FILES[f]);
    else if (wFiles[f] === 0 && bFiles[f] > 0) semiOpenFiles.w.push(FILES[f]);
    else if (bFiles[f] === 0 && wFiles[f] > 0) semiOpenFiles.b.push(FILES[f]);
  }

  for (const color of ['w', 'b'] as const) {
    const ownFiles = color === 'w' ? wFiles : bFiles;
    const opp = oppositeColor(color);
    for (const p of collectPieces(board, color)) {
      if (p.role === 'p') {
        const f = fileOf(p.idx);
        if (isPassedPawn(board, p.idx, color)) passedPawns[color].push(p.sq);
        const left = f > 0 ? ownFiles[f - 1] : 0;
        const right = f < 7 ? ownFiles[f + 1] : 0;
        if (left === 0 && right === 0) isolatedPawns[color].push(p.sq);
        if (ownFiles[f] >= 2) doubledPawns[color].push(p.sq);
      } else if (p.role === 'n' || p.role === 'b') {
        const r = rankOf(p.idx);
        const inEnemyHalf = color === 'w' ? r >= 3 && r <= 6 : r >= 1 && r <= 4;
        if (inEnemyHalf && !canEnemyPawnEverAttack(board, p.idx, opp)) {
          const defendedByPawn = [-1, 1].some((df) => {
            const behind = offsetIdx(p.idx, df, -pawnStep(color));
            return behind >= 0 && board.squares[behind]?.color === color && board.squares[behind]?.role === 'p';
          });
          if (defendedByPawn) outposts[color].push(p.sq);
        }
      }
    }
  }

  const pov = myColor ?? board.turn;
  let status: 'winning' | 'drawn' | 'losing' | null = null;
  let verified = false;

  if (tb) {
    verified = tb.wdl === 'win' || tb.wdl === 'draw' || tb.wdl === 'loss';
    const flip = board.turn !== pov;
    if (tb.wdl === 'win' || tb.wdl === 'maybe_win' || tb.wdl === 'cursed_win') {
      status = tb.wdl === 'cursed_win' ? 'drawn' : (flip ? 'losing' : 'winning');
    } else if (tb.wdl === 'loss' || tb.wdl === 'maybe_loss' || tb.wdl === 'blessed_loss') {
      status = tb.wdl === 'blessed_loss' ? 'drawn' : (flip ? 'winning' : 'losing');
    } else {
      status = 'drawn';
    }
  } else if (score) {
    const cp = board.turn === pov ? scoreApproxCp(score) : -scoreApproxCp(score);
    if (cp >= 200) status = 'winning';
    else if (cp <= -200) status = 'losing';
    else status = 'drawn';
  }

  return {
    phase,
    passedPawns,
    isolatedPawns,
    doubledPawns,
    outposts,
    openFiles,
    semiOpenFiles,
    wdlLabel: { status, verified },
  };
}

// ---------------------------------------------------------------------------
// 2. King Zone & Back-Rank Safety
// ---------------------------------------------------------------------------

export interface KingSafetySide {
  score: number;
  ringAttackers: number;
  backRankWeakness: boolean;
  uncastledInOpenCenter: boolean;
  summary: string | null;
}

export function computeKingZoneAndBackRankSafety(board: ParsedBoard): {
  w: KingSafetySide;
  b: KingSafetySide;
} {
  const evalSide = (color: Color): KingSafetySide => {
    const opp = oppositeColor(color);
    const kIdx = findKingIdx(board, color);
    if (kIdx < 0) {
      return { score: 0, ringAttackers: 0, backRankWeakness: false, uncastledInOpenCenter: false, summary: null };
    }
    const kf = fileOf(kIdx);
    const kr = rankOf(kIdx);
    const backRank = color === 'w' ? 0 : 7;
    const forward = pawnStep(color);

    let ringAttackers = 0;
    for (const [df, dr] of ADJACENT) {
      const n = offsetIdx(kIdx, df, dr);
      if (n < 0) continue;
      ringAttackers += getAttackersOf(board, idxToSq(n), opp).length;
    }

    // Pawn shield check.
    let missingShield = 0;
    for (const df of [-1, 0, 1]) {
      const nf = kf + df;
      if (nf < 0 || nf > 7) continue;
      const ahead1 = offsetIdx(kIdx, df, forward);
      const ahead2 = offsetIdx(kIdx, df, forward * 2);
      const hasPawn =
        (ahead1 >= 0 && board.squares[ahead1]?.color === color && board.squares[ahead1]?.role === 'p') ||
        (ahead2 >= 0 && board.squares[ahead2]?.color === color && board.squares[ahead2]?.role === 'p');
      if (!hasPawn) missingShield++;
    }

    // Back-rank weakness: king on back rank, all forward adjacent squares blocked by own pawns, enemy heavy pieces exist.
    let backRankWeakness = false;
    if (kr === backRank) {
      let forwardSquares = 0;
      let ownPawnsBlocking = 0;
      for (const df of [-1, 0, 1]) {
        const ahead = offsetIdx(kIdx, df, forward);
        if (ahead < 0) continue;
        forwardSquares++;
        if (board.squares[ahead]?.color === color && board.squares[ahead]?.role === 'p') {
          ownPawnsBlocking++;
        }
      }
      const enemyHeavy = collectPieces(board, opp).some((p) => p.role === 'r' || p.role === 'q');
      backRankWeakness = enemyHeavy && forwardSquares >= 2 && ownPawnsBlocking === forwardSquares;
    }

    // Uncastled in open center: king still on e-file back rank while d or e file has no pawns and queens are still on.
    const centerFilesOpen = [3, 4].some((f) => {
      for (let r = 0; r < 8; r++) {
        if (board.squares[r * 8 + f]?.role === 'p') return false;
      }
      return true;
    });
    const queensOn = collectPieces(board, opp).some((p) => p.role === 'q');
    const uncastledInOpenCenter = kr === backRank && kf === 4 && centerFilesOpen && queensOn;

    let score = 100;
    score -= ringAttackers * 12;
    score -= missingShield * 10;
    if (backRankWeakness) score -= 22;
    if (uncastledInOpenCenter) score -= 25;
    score = Math.max(0, Math.min(100, score));

    let summary: string | null = null;
    if (uncastledInOpenCenter) summary = 'King uncastled in an open center';
    else if (backRankWeakness) summary = 'Back-rank weakness — consider making luft';
    else if (ringAttackers >= 3) summary = `Heavy pressure (${ringAttackers} attacks around king)`;

    return { score, ringAttackers, backRankWeakness, uncastledInOpenCenter, summary };
  };

  return { w: evalSide('w'), b: evalSide('b') };
}

// ---------------------------------------------------------------------------
// 3. Castling-Path & Lost-Castling Coach
// ---------------------------------------------------------------------------

export function computeCastlingCoach(
  board: ParsedBoard,
  prevFen: string | null,
  plyCount: number,
  myColor: Color,
): {
  blockedPaths: Array<{ side: 'k' | 'q'; blockerSq: Square }>;
  overdueCastling: boolean;
  opponentLostCastling: boolean;
  message: string | null;
} {
  const opp = oppositeColor(myColor);
  const homeRank = myColor === 'w' ? 0 : 7;
  const kRight = myColor === 'w' ? 'K' : 'k';
  const qRight = myColor === 'w' ? 'Q' : 'q';
  const blockedPaths: Array<{ side: 'k' | 'q'; blockerSq: Square }> = [];

  for (const [side, right, files] of [
    ['k', kRight, [4, 5, 6]],
    ['q', qRight, [4, 3, 2]],
  ] as const) {
    if (!board.castling.includes(right)) continue;
    for (const f of files) {
      const sq = idxToSq(homeRank * 8 + f);
      if (isSquareAttacked(board, sq, opp)) {
        const atk = getAttackersOf(board, sq, opp)[0] ?? sq;
        blockedPaths.push({ side, blockerSq: atk });
        break;
      }
    }
  }

  const kIdx = findKingIdx(board, myColor);
  const kingOnStart = kIdx === homeRank * 8 + 4;
  const canStillCastle = board.castling.includes(kRight) || board.castling.includes(qRight);
  const overdueCastling = kingOnStart && canStillCastle && plyCount >= 18;

  let opponentLostCastling = false;
  if (prevFen) {
    const prev = parseFen(prevFen);
    if (prev) {
      const oppRights = opp === 'w' ? ['K', 'Q'] : ['k', 'q'];
      const hadRights = oppRights.some((r) => prev.castling.includes(r));
      const hasRightsNow = oppRights.some((r) => board.castling.includes(r));
      const oppKIdx = findKingIdx(board, opp);
      const oppCastled = oppKIdx === (opp === 'w' ? 6 : 62) || oppKIdx === (opp === 'w' ? 2 : 58);
      if (hadRights && !hasRightsNow && !oppCastled) {
        opponentLostCastling = true;
      }
    }
  }

  let message: string | null = null;
  if (opponentLostCastling) message = 'Opponent lost castling rights — open the center!';
  else if (blockedPaths.length > 0) message = `Castling ${blockedPaths[0].side === 'k' ? 'kingside' : 'queenside'} blocked by ${blockedPaths[0].blockerSq}`;
  else if (overdueCastling) message = 'Castling is overdue — secure your king soon';

  return { blockedPaths, overdueCastling, opponentLostCastling, message };
}

// ---------------------------------------------------------------------------
// 4. Endgame Geometry (Rule of the Square, Opposition, Key Squares)
// ---------------------------------------------------------------------------

export interface RuleOfSquareBox {
  pawnSq: Square;
  color: Color;
  canCatch: boolean;
  boxSquares: Square[];
}

export function computeEndgameGeometry(
  board: ParsedBoard,
  myColor: Color,
): {
  active: boolean;
  ruleOfSquareBoxes: RuleOfSquareBox[];
  opposition: 'yours' | 'opponent' | 'none';
  keySquares: Square[];
} {
  const nonKingPawns = collectPieces(board).filter((p) => p.role !== 'k' && p.role !== 'p');
  const active = nonKingPawns.length <= 2;
  const ruleOfSquareBoxes: RuleOfSquareBox[] = [];
  const keySquares: Square[] = [];

  if (active) {
    for (const color of ['w', 'b'] as const) {
      const opp = oppositeColor(color);
      const oppKingIdx = findKingIdx(board, opp);
      const promoRank = color === 'w' ? 7 : 0;
      const dir = pawnStep(color);

      for (const p of collectPieces(board, color)) {
        if (p.role !== 'p') continue;
        if (!isPassedPawn(board, p.idx, color)) continue;
        const pf = fileOf(p.idx);
        const pr = rankOf(p.idx);
        // Effective rank accounts for pawns still on their starting rank (double step).
        const startRank = color === 'w' ? 1 : 6;
        const effectiveRank = pr === startRank ? pr + dir : pr;
        let dist = Math.abs(promoRank - effectiveRank);
        if (board.turn !== color && dist > 0) dist += 1; // Opponent moves first and can close the gap by 1 square.
        const boxSquares: Square[] = [];
        for (let f = Math.max(0, pf - dist); f <= Math.min(7, pf + dist); f++) {
          for (let r = Math.min(effectiveRank, promoRank); r <= Math.max(effectiveRank, promoRank); r++) {
            boxSquares.push(idxToSq(r * 8 + f));
          }
        }
        const rawDist = Math.abs(promoRank - effectiveRank);
        let canCatch = false;
        if (oppKingIdx >= 0) {
          const kf = fileOf(oppKingIdx);
          const kr = rankOf(oppKingIdx);
          const movesToPromo = Math.abs(promoRank - effectiveRank);
          const kingDist = Math.max(Math.abs(kf - pf), Math.abs(kr - promoRank));
          // With defender to move, king needs <= movesToPromo + 0? Exact rule:
          // pawn advances on pawn's turn -> defender steps into square of dist = movesToPromo.
          const effectiveKingDist = board.turn === opp ? kingDist - 1 : kingDist;
          canCatch = effectiveKingDist <= movesToPromo && rawDist > 0;
        }
        ruleOfSquareBoxes.push({ pawnSq: p.sq, color, canCatch, boxSquares });

        // Key squares for king+pawn endgame (own pawns).
        if (color === myColor) {
          const advanceRank = color === 'w' ? pr + 1 : pr - 1;
          const onFifthOrBeyond = color === 'w' ? pr >= 4 : pr <= 3;
          const keyRanks = onFifthOrBeyond ? [advanceRank] : [pr + dir * 2];
          for (const kr of keyRanks) {
            if (kr < 0 || kr > 7) continue;
            for (const df of [-1, 0, 1]) {
              const kf = pf + df;
              if (kf >= 0 && kf <= 7) keySquares.push(idxToSq(kr * 8 + kf));
            }
          }
        }
      }
    }
  }

  // Opposition check (direct or distant orthogonal opposition).
  let opposition: 'yours' | 'opponent' | 'none' = 'none';
  const myK = findKingIdx(board, myColor);
  const oppK = findKingIdx(board, oppositeColor(myColor));
  if (active && myK >= 0 && oppK >= 0) {
    const df = Math.abs(fileOf(myK) - fileOf(oppK));
    const dr = Math.abs(rankOf(myK) - rankOf(oppK));
    const isDirectOrDistant =
      (df === 0 && dr >= 2 && dr % 2 === 0) ||
      (dr === 0 && df >= 2 && df % 2 === 0) ||
      (df === 2 && dr === 2);
    if (isDirectOrDistant) {
      // Side that just moved holds the opposition (so side NOT to move holds it).
      opposition = board.turn === myColor ? 'opponent' : 'yours';
    }
  }

  return { active, ruleOfSquareBoxes, opposition, keySquares: [...new Set(keySquares)].sort() };
}

// ---------------------------------------------------------------------------
// 5. Theoretical Endgame Pattern Detector
// ---------------------------------------------------------------------------

export function detectTheoreticalEndgamePattern(
  board: ParsedBoard,
  myColor: Color,
): { pattern: string; rule: string } | null {
  if (isInsufficientMaterial(board)) {
    return { pattern: 'Insufficient Material', rule: 'Automatic draw — neither side has mating material.' };
  }

  const w = countByRole(board, 'w');
  const b = countByRole(board, 'b');
  const noHeavy = w.q === 0 && b.q === 0 && w.r === 0 && b.r === 0;
  const totalPawns = w.p + b.p;

  // Wrong-color rook pawn (one side has only bishop + rook pawn(s) on a/h file, promotion corner != bishop color).
  for (const color of ['w', 'b'] as const) {
    const own = color === 'w' ? w : b;
    const other = color === 'w' ? b : w;
    if (noHeavy && own.b === 1 && own.n === 0 && own.p >= 1 && other.b === 0 && other.n === 0 && other.p === 0) {
      const pawns = collectPieces(board, color).filter((p) => p.role === 'p');
      const bishop = collectPieces(board, color).find((p) => p.role === 'b')!;
      const allSameRookFile = pawns.every((p) => fileOf(p.idx) === 0 || fileOf(p.idx) === 7);
      const uniqueFiles = new Set(pawns.map((p) => fileOf(p.idx)));
      if (allSameRookFile && uniqueFiles.size === 1) {
        const f = fileOf(pawns[0].idx);
        const promoRank = color === 'w' ? 7 : 0;
        const promoColor = (f + promoRank) % 2;
        if (squareColorParity(bishop.idx) !== promoColor) {
          return {
            pattern: 'Wrong-Color Rook Pawn',
            rule: 'Draw if the defending king can reach the promotion corner.',
          };
        }
      }
    }
  }

  // Opposite-colored bishops.
  if (noHeavy && w.b === 1 && b.b === 1 && w.n === 0 && b.n === 0) {
    const wb = collectPieces(board, 'w').find((p) => p.role === 'b')!;
    const bb = collectPieces(board, 'b').find((p) => p.role === 'b')!;
    if (squareColorParity(wb.idx) !== squareColorParity(bb.idx)) {
      return {
        pattern: 'Opposite-Colored Bishops',
        rule: 'Strong drawish tendency — blockade pawns on your bishop color.',
      };
    }
  }

  // K+B+N vs K.
  if (noHeavy && totalPawns === 0) {
    if ((w.b === 1 && w.n === 1 && b.b === 0 && b.n === 0) || (b.b === 1 && b.n === 1 && w.b === 0 && w.n === 0)) {
      return {
        pattern: 'Bishop & Knight Mate',
        rule: 'Drive the defending king to the corner matching the bishop color.',
      };
    }
    if ((w.n === 2 && w.b === 0 && b.n === 0 && b.b === 0) || (b.n === 2 && b.b === 0 && w.n === 0 && w.b === 0)) {
      return {
        pattern: 'Two Knights vs King',
        rule: 'Cannot force checkmate against optimal defense without a pawn.',
      };
    }
  }

  // Philidor / Lucena rook endgame patterns (K+R+P vs K+R).
  if (w.q === 0 && b.q === 0 && w.b === 0 && b.b === 0 && w.n === 0 && b.n === 0 && w.r === 1 && b.r === 1 && totalPawns === 1) {
    const pawn = collectPieces(board).find((p) => p.role === 'p')!;
    const pr = rankOf(pawn.idx);
    const strongColor = pawn.color;
    const isSeventh = (strongColor === 'w' && pr === 6) || (strongColor === 'b' && pr === 1);
    const weakColor = oppositeColor(strongColor);
    const weakK = findKingIdx(board, weakColor);
    const pf = fileOf(pawn.idx);
    const weakKingInFront = weakK >= 0 && Math.abs(fileOf(weakK) - pf) <= 1 &&
      ((strongColor === 'w' && rankOf(weakK) > pr) || (strongColor === 'b' && rankOf(weakK) < pr));
    if (isSeventh && !weakKingInFront) {
      return {
        pattern: 'Lucena Position',
        rule: strongColor === myColor ? 'Cut off the enemy king and build a bridge on the 4th rank.' : 'Keep the enemy king boxed in and avoid passive checks.',
      };
    }
    return {
      pattern: 'Philidor Position',
      rule: 'Defend passively on the 3rd/6th rank, then switch to back-rank checks once the pawn advances.',
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 6. Zugzwang & Tempo-Critical Endgame Detector
// ---------------------------------------------------------------------------

export function detectZugzwangAndTempoEndgame(
  board: ParsedBoard,
  myColor: Color,
  evalStm?: Score | null,
  evalNull?: Score | null,
): { isTempoCritical: boolean; message: string | null } {
  if (evalStm && evalNull) {
    // evalStm and evalNull are both evaluated for the side to move (or passing turn shifts outcome).
    const cpStm = scoreApproxCp(evalStm);
    const cpNull = scoreApproxCp(evalNull);
    const swing = cpNull - cpStm;
    if (swing >= 150) {
      return {
        isTempoCritical: true,
        message: board.turn === myColor
          ? 'Zugzwang alert — moving worsens your position; look for a waiting move.'
          : 'Opponent appears to be in zugzwang!',
      };
    }
  }

  // Structural heuristic: pure king+pawn endgame with direct opposition and few non-pawn moves.
  const pieces = collectPieces(board).filter((p) => p.role !== 'k' && p.role !== 'p');
  if (pieces.length === 0) {
    const geom = computeEndgameGeometry(board, myColor);
    const legal = generateLegalMoves(board);
    if (geom.opposition !== 'none' && legal.length <= 6) {
      return {
        isTempoCritical: true,
        message: geom.opposition === 'yours'
          ? 'Tempo-critical pawn endgame — preserve the opposition.'
          : 'Tempo-critical pawn endgame — opponent holds the opposition.',
      };
    }
  }

  return { isTempoCritical: false, message: null };
}

// ---------------------------------------------------------------------------
// 7. Passed-Pawn Blockade & Tarrasch Rook Radar
// ---------------------------------------------------------------------------

export interface TarraschInfo {
  pawnSq: Square;
  pawnColor: Color;
  rookSq: Square;
  rookColor: Color;
  placement: 'behind' | 'in_front';
  followsRule: boolean;
}

export function computePassedPawnBlockadeAndTarrasch(
  board: ParsedBoard,
  myColor: Color,
): { tarrasch: TarraschInfo[]; blockadeSquares: Square[]; summary: string | null } {
  const tarrasch: TarraschInfo[] = [];
  const blockadeSquares: Square[] = [];
  const opp = oppositeColor(myColor);

  for (const color of ['w', 'b'] as const) {
    const dir = pawnStep(color);
    for (const pawn of collectPieces(board, color)) {
      if (pawn.role !== 'p' || !isPassedPawn(board, pawn.idx, color)) continue;
      const pf = fileOf(pawn.idx);
      const pr = rankOf(pawn.idx);

      if (color === opp) {
        const front = offsetIdx(pawn.idx, 0, dir);
        if (front >= 0) blockadeSquares.push(idxToSq(front));
      }

      for (const rook of collectPieces(board)) {
        if (rook.role !== 'r' || fileOf(rook.idx) !== pf) continue;
        const behind = (rankOf(rook.idx) - pr) * dir < 0;
        tarrasch.push({
          pawnSq: pawn.sq,
          pawnColor: color,
          rookSq: rook.sq,
          rookColor: rook.color,
          placement: behind ? 'behind' : 'in_front',
          followsRule: behind,
        });
      }
    }
  }

  let summary: string | null = null;
  const myViolations = tarrasch.find((t) => t.rookColor === myColor && !t.followsRule);
  const myGood = tarrasch.find((t) => t.rookColor === myColor && t.followsRule);
  if (myViolations) summary = `Tarrasch's Rule: rook on ${myViolations.rookSq} is in front of the passer on ${myViolations.pawnSq}.`;
  else if (myGood) summary = `Good Tarrasch placement: rook on ${myGood.rookSq} stands behind passer on ${myGood.pawnSq}.`;
  else if (blockadeSquares.length > 0) summary = `Ideal blockade square: ${blockadeSquares[0]}.`;

  return { tarrasch, blockadeSquares, summary };
}

// ---------------------------------------------------------------------------
// 8. Pawn Majority & Promotion Race
// ---------------------------------------------------------------------------

export function computePawnMajorityAndPromotionRace(
  board: ParsedBoard,
  myColor: Color,
): {
  queenside: { my: number; opp: number };
  kingside: { my: number; opp: number };
  majorityLabel: string | null;
  promotionRace: { myMoves: number; oppMoves: number; summary: string } | null;
} {
  const opp = oppositeColor(myColor);
  const queenside = { my: 0, opp: 0 };
  const kingside = { my: 0, opp: 0 };
  let myBestMoves = Infinity;
  let oppBestMoves = Infinity;

  for (const p of collectPieces(board)) {
    if (p.role !== 'p') continue;
    const f = fileOf(p.idx);
    const r = rankOf(p.idx);
    if (f <= 2) {
      if (p.color === myColor) queenside.my++;
      else queenside.opp++;
    } else if (f >= 5) {
      if (p.color === myColor) kingside.my++;
      else kingside.opp++;
    }

    if (isPassedPawn(board, p.idx, p.color)) {
      const promoRank = p.color === 'w' ? 7 : 0;
      const startRank = p.color === 'w' ? 1 : 6;
      const moves = Math.abs(promoRank - r) - (r === startRank ? 1 : 0);
      if (p.color === myColor) myBestMoves = Math.min(myBestMoves, moves);
      else oppBestMoves = Math.min(oppBestMoves, moves);
    }
  }

  let majorityLabel: string | null = null;
  if (queenside.my > queenside.opp) majorityLabel = `Queenside majority (${queenside.my} vs ${queenside.opp})`;
  else if (kingside.my > kingside.opp) majorityLabel = `Kingside majority (${kingside.my} vs ${kingside.opp})`;
  else if (queenside.opp > queenside.my) majorityLabel = `Opp. queenside majority (${queenside.opp} vs ${queenside.my})`;
  else if (kingside.opp > kingside.my) majorityLabel = `Opp. kingside majority (${kingside.opp} vs ${kingside.my})`;

  let promotionRace: { myMoves: number; oppMoves: number; summary: string } | null = null;
  if (Number.isFinite(myBestMoves) && Number.isFinite(oppBestMoves)) {
    const summary =
      myBestMoves < oppBestMoves
        ? `You promote ${oppBestMoves - myBestMoves} tempo faster`
        : myBestMoves > oppBestMoves
          ? `Opponent promotes ${myBestMoves - oppBestMoves} tempo faster`
          : 'Dead-even promotion race';
    promotionRace = { myMoves: myBestMoves, oppMoves: oppBestMoves, summary };
  }

  return { queenside, kingside, majorityLabel, promotionRace };
}

// ---------------------------------------------------------------------------
// 9. Imbalances & Trade Bias (Silman-Style)
// ---------------------------------------------------------------------------

export function computeImbalancesAndTradeBias(
  board: ParsedBoard,
  myColor: Color,
): { chips: Array<{ label: string; favors: 'you' | 'opp' | 'even' }>; tradeBias: string | null } {
  const opp = oppositeColor(myColor);
  const my = countByRole(board, myColor);
  const op = countByRole(board, opp);
  const chips: Array<{ label: string; favors: 'you' | 'opp' | 'even' }> = [];

  if (my.b >= 2 && op.b < 2) chips.push({ label: 'Bishop Pair', favors: 'you' });
  else if (op.b >= 2 && my.b < 2) chips.push({ label: 'Bishop Pair', favors: 'opp' });

  const myIslands = pawnIslandsCount(pawnFileCounts(board, myColor));
  const opIslands = pawnIslandsCount(pawnFileCounts(board, opp));
  if (myIslands < opIslands) chips.push({ label: 'Pawn Structure', favors: 'you' });
  else if (opIslands < myIslands) chips.push({ label: 'Pawn Structure', favors: 'opp' });

  const my7 = collectPieces(board, myColor).some((p) => (p.role === 'r' || p.role === 'q') && rankOf(p.idx) === (myColor === 'w' ? 6 : 1));
  const op7 = collectPieces(board, opp).some((p) => (p.role === 'r' || p.role === 'q') && rankOf(p.idx) === (opp === 'w' ? 6 : 1));
  if (my7 && !op7) chips.push({ label: 'Rook on 7th', favors: 'you' });
  else if (op7 && !my7) chips.push({ label: 'Rook on 7th', favors: 'opp' });

  const space = computeSpaceAndCrampMeter(board, myColor);
  if (space.delta >= 4) chips.push({ label: 'Space', favors: 'you' });
  else if (space.delta <= -4) chips.push({ label: 'Space', favors: 'opp' });

  const myMat = my.q * 9 + my.r * 5 + my.b * 3 + my.n * 3 + my.p;
  const opMat = op.q * 9 + op.r * 5 + op.b * 3 + op.n * 3 + op.p;
  const diff = myMat - opMat;
  let tradeBias: string | null = null;
  if (diff >= 2) tradeBias = 'Up material: trade pieces, keep pawns.';
  else if (diff <= -2) tradeBias = 'Down material: keep pieces, trade pawns.';
  else if (space.delta <= -5) tradeBias = 'Cramped: seek piece trades to free up.';
  else if (space.delta >= 5) tradeBias = 'Space edge: avoid unnecessary trades.';

  return { chips, tradeBias };
}

// ---------------------------------------------------------------------------
// 10. Asymmetric Material Imbalance Card
// ---------------------------------------------------------------------------

export function detectAsymmetricMaterialImbalance(
  board: ParsedBoard,
  myColor: Color,
): { title: string; rule: string } | null {
  const opp = oppositeColor(myColor);
  const my = countByRole(board, myColor);
  const op = countByRole(board, opp);
  const myMin = my.b + my.n;
  const opMin = op.b + op.n;

  if (my.q === op.q + 1 && op.r === my.r + 2) {
    return { title: 'Q vs 2 Rooks', rule: 'Favor the queen when the enemy king is exposed; coordinate rooks on open files.' };
  }
  if (op.q === my.q + 1 && my.r === op.r + 2) {
    return { title: '2 Rooks vs Q', rule: 'Connect rooks on open files and keep your king tightly sheltered.' };
  }
  if (my.q === op.q + 1 && opMin >= myMin + 3) {
    return { title: 'Q vs 3 Minors', rule: 'Keep the position open for queen forks and avoid letting minors coordinate.' };
  }
  if (op.q === my.q + 1 && myMin >= opMin + 3) {
    return { title: '3 Minors vs Q', rule: 'Coordinate minor pieces on protected outposts to swarm key targets.' };
  }
  if (my.r === op.r + 1 && opMin >= myMin + 2) {
    return { title: 'R vs 2 Minors', rule: 'Two minors usually outplay a rook in the middlegame; open files for your rook.' };
  }
  if (op.r === my.r + 1 && myMin >= opMin + 2) {
    return { title: '2 Minors vs R', rule: 'Avoid open rook highways and dominate weak squares with your minor pair.' };
  }
  if (my.q === op.q && my.r === op.r && myMin === 1 && opMin === 1 && my.b !== op.b) {
    return {
      title: my.b === 1 ? 'Bishop vs Knight' : 'Knight vs Bishop',
      rule: my.b === 1
        ? 'Bishop thrives in open positions with pawns on both flanks.'
        : 'Knight thrives in closed centers and fixed pawn structures.',
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 11. Good Knight vs. Bad Bishop Dynamic Piece Meter
// ---------------------------------------------------------------------------

export function computeMinorPieceStrength(
  board: ParsedBoard,
  myColor: Color,
): {
  summary: string | null;
  badBishops: Array<{ sq: Square; color: Color; blockedPawns: number }>;
} {
  const badBishops: Array<{ sq: Square; color: Color; blockedPawns: number }> = [];
  for (const p of collectPieces(board)) {
    if (p.role !== 'b') continue;
    const blocked = badBishopBlockedPawns(board, p.idx, p.color);
    if (blocked >= 3) {
      badBishops.push({ sq: p.sq, color: p.color, blockedPawns: blocked });
    }
  }

  let summary: string | null = null;
  const myBad = badBishops.find((b) => b.color === myColor);
  const oppBad = badBishops.find((b) => b.color !== myColor);
  if (oppBad) summary = `Opponent has a bad bishop on ${oppBad.sq} (${oppBad.blockedPawns} own pawns on its color).`;
  else if (myBad) summary = `Your bishop on ${myBad.sq} is restricted by ${myBad.blockedPawns} own pawns.`;

  return { summary, badBishops };
}

// ---------------------------------------------------------------------------
// 12. Center-Control Tug-of-War Bar
// ---------------------------------------------------------------------------

const CORE_CENTER: Square[] = ['d4', 'e4', 'd5', 'e5'];
const EXTENDED_CENTER: Square[] = ['c3', 'd3', 'e3', 'f3', 'c4', 'f4', 'c5', 'f5', 'c6', 'd6', 'e6', 'f6'];

export function computeCenterControlTugOfWar(
  board: ParsedBoard,
  myColor: Color,
): { myCorePct: number; myExtendedPct: number; contestedCenter: Square[]; summary: string } {
  const opp = oppositeColor(myColor);
  const measure = (sqs: Square[]) => {
    let myPts = 0;
    let oppPts = 0;
    const contested: Square[] = [];
    for (const sq of sqs) {
      const m = getAttackersOf(board, sq, myColor).length;
      const o = getAttackersOf(board, sq, opp).length;
      const occ = board.squares[sqToIdx(sq)];
      const mOcc = occ?.color === myColor && occ.role === 'p' ? 1 : 0;
      const oOcc = occ?.color === opp && occ.role === 'p' ? 1 : 0;
      myPts += m + mOcc;
      oppPts += o + oOcc;
      if (m > 0 && o > 0) contested.push(sq);
    }
    const total = myPts + oppPts;
    return { pct: total === 0 ? 50 : Math.round((myPts / total) * 100), contested };
  };

  const core = measure(CORE_CENTER);
  const ext = measure(EXTENDED_CENTER);
  const summary =
    core.pct >= 58 ? `You lead center control (${core.pct}%)`
      : core.pct <= 42 ? `Opponent leads center control (${100 - core.pct}%)`
        : `Balanced center (${core.pct}% vs ${100 - core.pct}%)`;

  return {
    myCorePct: core.pct,
    myExtendedPct: ext.pct,
    contestedCenter: core.contested,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 13. Space & Cramp Prophylaxis Meter
// ---------------------------------------------------------------------------

export function computeSpaceAndCrampMeter(
  board: ParsedBoard,
  myColor: Color,
): { mySpace: number; oppSpace: number; delta: number; cue: string | null } {
  const opp = oppositeColor(myColor);
  const countSpace = (color: Color): number => {
    const enemy = oppositeColor(color);
    let score = 0;
    for (let idx = 0; idx < 64; idx++) {
      const r = rankOf(idx);
      const inOwnHalf = color === 'w' ? r >= 1 && r <= 3 : r >= 4 && r <= 6;
      if (!inOwnHalf) continue;
      const sq = idxToSq(idx);
      if (board.squares[idx]?.color === enemy) continue;
      if (isSquareAttacked(board, sq, color) && !isSquareAttacked(board, sq, enemy)) score++;
    }
    return score;
  };

  const mySpace = countSpace(myColor);
  const oppSpace = countSpace(opp);
  const delta = mySpace - oppSpace;
  let cue: string | null = null;
  if (delta <= -5) cue = 'Cramped — look for a freeing pawn break or piece trade.';
  else if (delta >= 5) cue = 'Strong space edge — avoid trading minor pieces.';

  return { mySpace, oppSpace, delta, cue };
}

// ---------------------------------------------------------------------------
// 14. Weakest-Target Crosshair ("Where to Attack")
// ---------------------------------------------------------------------------

export function detectWeakestTargetCrosshair(
  board: ParsedBoard,
  myColor: Color,
): { square: Square; reason: string } | null {
  const opp = oppositeColor(myColor);
  const oppFiles = pawnFileCounts(board, opp);
  const myFiles = pawnFileCounts(board, myColor);
  const dir = pawnStep(opp);

  let bestSquare: Square | null = null;
  let bestReason = '';
  let bestScore = -1;
  const consider = (square: Square, reason: string, score: number) => {
    if (score > bestScore) {
      bestSquare = square;
      bestReason = reason;
      bestScore = score;
    }
  };

  for (const p of collectPieces(board, opp)) {
    if (p.role === 'p') {
      const f = fileOf(p.idx);
      const r = rankOf(p.idx);
      const isIso = (f === 0 || oppFiles[f - 1] === 0) && (f === 7 || oppFiles[f + 1] === 0);
      const onMySemiOpen = myFiles[f] === 0;
      const defendedByPawn = [-1, 1].some((df) => {
        const back = offsetIdx(p.idx, df, -dir);
        return back >= 0 && board.squares[back]?.color === opp && board.squares[back]?.role === 'p';
      });
      const defendsAhead = [-1, 1].some((df) => {
        const ahead = offsetIdx(p.idx, df, dir);
        return ahead >= 0 && board.squares[ahead]?.color === opp && board.squares[ahead]?.role === 'p';
      });

      if (defendsAhead && !defendedByPawn) {
        consider(p.sq, 'Base of enemy pawn chain', 80 + (onMySemiOpen ? 10 : 0));
      } else if (isIso && onMySemiOpen) {
        consider(p.sq, 'Isolated pawn on a semi-open file', 75);
      } else if (!defendedByPawn && onMySemiOpen && (opp === 'w' ? r <= 2 : r >= 5)) {
        consider(p.sq, 'Backward pawn on a semi-open file', 70);
      }
    } else if (p.role === 'k') {
      const kf = fileOf(p.idx);
      const kr = rankOf(p.idx);
      if (kf === 4 && kr === (opp === 'w' ? 0 : 7)) {
        consider(p.sq, 'Uncastled enemy king in the center', 65);
      }
    }
  }

  return bestSquare ? { square: bestSquare, reason: bestReason } : null;
}

// ---------------------------------------------------------------------------
// 15. Pawn-Storm & Hooks Tracker
// ---------------------------------------------------------------------------

export function detectPawnStormAndHooks(
  board: ParsedBoard,
  myColor: Color,
): { oppositeSideCastling: boolean; hooks: Array<{ sq: Square; color: Color }>; summary: string | null } {
  const opp = oppositeColor(myColor);
  const myK = findKingIdx(board, myColor);
  const oppK = findKingIdx(board, opp);
  let oppositeSideCastling = false;

  if (myK >= 0 && oppK >= 0) {
    const mySide = fileOf(myK) <= 2 ? 'q' : fileOf(myK) >= 5 ? 'k' : 'c';
    const oppSide = fileOf(oppK) <= 2 ? 'q' : fileOf(oppK) >= 5 ? 'k' : 'c';
    oppositeSideCastling = (mySide === 'q' && oppSide === 'k') || (mySide === 'k' && oppSide === 'q');
  }

  const hooks: Array<{ sq: Square; color: Color }> = [];
  for (const color of ['w', 'b'] as const) {
    const hookRanks = color === 'w' ? [2, 3] : [5, 4];
    for (const f of [0, 1, 2, 5, 6, 7]) {
      for (const r of hookRanks) {
        const p = board.squares[r * 8 + f];
        if (p?.color === color && p.role === 'p') {
          hooks.push({ sq: idxToSq(r * 8 + f), color });
        }
      }
    }
  }

  let summary: string | null = null;
  if (oppositeSideCastling) summary = 'Opposite-side castling — launch pawns toward the enemy king!';
  else if (hooks.some((h) => h.color === opp)) {
    const h = hooks.find((x) => x.color === opp)!;
    summary = `Pawn hook on ${h.sq} — potential contact square for opening lines.`;
  }

  return { oppositeSideCastling, hooks, summary };
}

// ---------------------------------------------------------------------------
// 16. Pawn Breaks
// ---------------------------------------------------------------------------

export function detectPawnBreaks(
  board: ParsedBoard,
  myColor: Color,
): Array<{ from: Square; to: Square; targetSq: Square }> {
  const opp = oppositeColor(myColor);
  const turnBoard = boardForTurn(board, myColor);
  const dir = pawnStep(myColor);
  const breaks: Array<{ from: Square; to: Square; targetSq: Square }> = [];

  for (const move of generateLegalMoves(turnBoard)) {
    if (move.piece !== 'p' || move.captured) continue;
    const toIdx = sqToIdx(move.to);
    for (const df of [-1, 1]) {
      const targetIdx = offsetIdx(toIdx, df, dir);
      if (targetIdx < 0) continue;
      const target = board.squares[targetIdx];
      if (target?.color === opp && target.role === 'p') {
        breaks.push({ from: move.from, to: move.to, targetSq: idxToSq(targetIdx) });
      }
    }
  }

  return breaks;
}

// ---------------------------------------------------------------------------
// 17. Color-Complex Weakness & Permanent Holes
// ---------------------------------------------------------------------------

export function detectColorComplexAndHoles(board: ParsedBoard): {
  holes: { w: Square[]; b: Square[] };
  complexWeakness: Array<{ color: Color; shade: 'light' | 'dark'; summary: string }>;
} {
  const holes = { w: [] as Square[], b: [] as Square[] };
  const complexWeakness: Array<{ color: Color; shade: 'light' | 'dark'; summary: string }> = [];

  for (const color of ['w', 'b'] as const) {
    const rankRange = color === 'w' ? [2, 3, 4] : [3, 4, 5];
    let lightHoles = 0;
    let darkHoles = 0;

    for (const r of rankRange) {
      for (let f = 1; f <= 6; f++) {
        const idx = r * 8 + f;
        if (!canEnemyPawnEverAttack(board, idx, color)) {
          const sq = idxToSq(idx);
          holes[color].push(sq);
          if (squareColorParity(idx) === 1) lightHoles++;
          else darkHoles++;
        }
      }
    }

    const opp = oppositeColor(color);
    const hasLightB = collectPieces(board, color).some((p) => p.role === 'b' && squareColorParity(p.idx) === 1);
    const hasDarkB = collectPieces(board, color).some((p) => p.role === 'b' && squareColorParity(p.idx) === 0);
    const oppLightB = collectPieces(board, opp).some((p) => p.role === 'b' && squareColorParity(p.idx) === 1);
    const oppDarkB = collectPieces(board, opp).some((p) => p.role === 'b' && squareColorParity(p.idx) === 0);

    if (lightHoles >= 3 && (!hasLightB || oppLightB)) {
      complexWeakness.push({
        color,
        shade: 'light',
        summary: `${color === 'w' ? 'White' : 'Black'} has ${lightHoles} light-square holes`,
      });
    }
    if (darkHoles >= 3 && (!hasDarkB || oppDarkB)) {
      complexWeakness.push({
        color,
        shade: 'dark',
        summary: `${color === 'w' ? 'White' : 'Black'} has ${darkHoles} dark-square holes`,
      });
    }
  }

  return { holes, complexWeakness };
}

// ---------------------------------------------------------------------------
// 18. Pawn-Structure Archetype & Strategic Compass
// ---------------------------------------------------------------------------

export function classifyPawnStructureAndPlan(
  board: ParsedBoard,
  myColor: Color,
): { archetype: string; planForYou: string; planForOpp: string } | null {
  const wFiles = pawnFileCounts(board, 'w');
  const bFiles = pawnFileCounts(board, 'b');
  const hasPawn = (color: Color, sq: Square) => {
    const p = board.squares[sqToIdx(sq)];
    return p?.color === color && p.role === 'p';
  };
  const opp = oppositeColor(myColor);

  // 1. Opposite-side castling race.
  const storm = detectPawnStormAndHooks(board, myColor);
  if (storm.oppositeSideCastling) {
    return {
      archetype: 'Opposite-Side Castling Race',
      planForYou: 'Push your attacking wing pawns first to open files against the enemy king.',
      planForOpp: 'Race counterplay on the opposite wing before your king shell cracks.',
    };
  }

  // 2. Stonewall (d4 + e3 + f4 for White, or d5 + e6 + f5 for Black).
  const wStonewall = hasPawn('w', 'd4') && hasPawn('w', 'e3') && hasPawn('w', 'f4');
  const bStonewall = hasPawn('b', 'd5') && hasPawn('b', 'e6') && hasPawn('b', 'f5');
  if (wStonewall || bStonewall) {
    const owner: Color = wStonewall ? 'w' : 'b';
    const holeSq = owner === 'w' ? 'e4' : 'e5';
    return {
      archetype: 'Stonewall',
      planForYou: myColor === owner
        ? `Clamp ${owner === 'w' ? 'e5' : 'e4'} with a knight and build a kingside attack.`
        : `Occupy the permanent hole on ${holeSq} and trade off the good opposing pieces.`,
      planForOpp: opp === owner
        ? `Clamp ${owner === 'w' ? 'e5' : 'e4'} with a knight and build a kingside attack.`
        : `Occupy the permanent hole on ${holeSq} and trade off the good opposing pieces.`,
    };
  }

  // 3. IQP (Isolated Queen's Pawn on d-file with no c/e pawns).
  const wIqp = wFiles[3] === 1 && wFiles[2] === 0 && wFiles[4] === 0 && (hasPawn('w', 'd4') || hasPawn('w', 'd5'));
  const bIqp = bFiles[3] === 1 && bFiles[2] === 0 && bFiles[4] === 0 && (hasPawn('b', 'd5') || hasPawn('b', 'd4'));
  if (wIqp || bIqp) {
    const owner: Color = wIqp ? 'w' : 'b';
    const blockSq = owner === 'w' ? 'd5' : 'd4';
    return {
      archetype: 'IQP',
      planForYou: myColor === owner
        ? `Keep pieces active, avoid trades, and prepare the ${blockSq} break.`
        : `Blockade on ${blockSq}, trade pieces, and pressure the isolated pawn in an endgame.`,
      planForOpp: opp === owner
        ? `Keep pieces active, avoid trades, and prepare the ${blockSq} break.`
        : `Blockade on ${blockSq}, trade pieces, and pressure the isolated pawn in an endgame.`,
    };
  }

  // 4. Carlsbad (White d4+c2/c3 vs Black d5+c6+e6, no e-pawns on d/e exchange: c-d-e asymmetry).
  const wCarlsbad = wFiles[2] >= 1 && wFiles[3] === 1 && wFiles[4] === 0 && bFiles[2] === 1 && bFiles[3] === 1 && bFiles[4] === 0;
  const bCarlsbad = wFiles[2] === 0 && wFiles[3] === 1 && wFiles[4] === 1 && bFiles[2] === 0 && bFiles[3] === 1 && bFiles[4] === 1;
  if (wCarlsbad || bCarlsbad) {
    return {
      archetype: 'Carlsbad',
      planForYou: myColor === 'w'
        ? 'Prepare a queenside minority attack (b4-b5) or central break (e4).'
        : 'Counterplay on the kingside or contest the c-file and plant a knight on c4/e4.',
      planForOpp: opp === 'w'
        ? 'Prepare a queenside minority attack (b4-b5) or central break (e4).'
        : 'Counterplay on the kingside or contest the c-file and plant a knight on c4/e4.',
    };
  }

  // 5. Hanging Pawns (c+d pawns on 4th/5th with no b/e neighbors).
  const wHanging = wFiles[2] === 1 && wFiles[3] === 1 && wFiles[1] === 0 && wFiles[4] === 0;
  const bHanging = bFiles[2] === 1 && bFiles[3] === 1 && bFiles[1] === 0 && bFiles[4] === 0;
  if (wHanging || bHanging) {
    const owner: Color = wHanging ? 'w' : 'b';
    return {
      archetype: 'Hanging Pawns',
      planForYou: myColor === owner
        ? 'Maintain piece coordination and look for a timely c/d pawn advance.'
        : 'Provoke a pawn advance to create a fixed weakness and blockade the duo.',
      planForOpp: opp === owner
        ? 'Maintain piece coordination and look for a timely c/d pawn advance.'
        : 'Provoke a pawn advance to create a fixed weakness and blockade the duo.',
    };
  }

  // 6. Closed Chain (locked pawns on d4/d5 or e4/e5 with adjacent chain).
  const lockedD = hasPawn('w', 'd4') && hasPawn('b', 'd5');
  const lockedE = hasPawn('w', 'e4') && hasPawn('b', 'e5');
  const closedE5 = hasPawn('w', 'e5') && hasPawn('b', 'd5') && hasPawn('w', 'd4');
  const closedD5 = hasPawn('w', 'd5') && hasPawn('b', 'e5') && hasPawn('w', 'e4');
  if ((lockedD && lockedE) || closedE5 || closedD5) {
    return {
      archetype: 'Closed Chain',
      planForYou: 'Attack the base of the opposing pawn chain with your flank pawn break.',
      planForOpp: 'Counterattack the base of your pawn chain on the opposite wing.',
    };
  }

  // 7. Symmetrical.
  const symmetrical = wFiles.every((c, i) => c === bFiles[i]);
  if (symmetrical && wFiles.some((c) => c > 0)) {
    return {
      archetype: 'Symmetrical',
      planForYou: 'Improve piece activity and seek an unbalanced pawn break to fight for the initiative.',
      planForOpp: 'Maintain balance and punish any premature weakening break.',
    };
  }

  return null;
}
