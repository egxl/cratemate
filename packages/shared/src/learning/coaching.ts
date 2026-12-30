import type { ClockState, EndgameTbInfo, PvSummary, QualityClass, Score } from '../protocol';
import {
  applyUciMove,
  canonicalPositionKey,
  findPinnedPieces,
  generateLegalMoves,
  parseFen,
  pieceValue,
  rankOf,
  type Color,
  type ParsedBoard,
} from './board';
import type { LearningGameSummary } from './exercises/types';
import { detectOpeningStatus, type OpeningStatus } from './openings';
import {
  analyzePositionalRadar,
  classifyPawnStructureAndPlan,
  computeCastlingCoach,
  computeCenterControlTugOfWar,
  computeEndgameGeometry,
  computeImbalancesAndTradeBias,
  computeKingZoneAndBackRankSafety,
  computeMinorPieceStrength,
  computePassedPawnBlockadeAndTarrasch,
  computePawnMajorityAndPromotionRace,
  computeSpaceAndCrampMeter,
  detectAsymmetricMaterialImbalance,
  detectColorComplexAndHoles,
  detectPawnBreaks,
  detectPawnStormAndHooks,
  detectTheoreticalEndgamePattern,
  detectWeakestTargetCrosshair,
  detectZugzwangAndTempoEndgame,
} from './positional';
import { scoreApproxCp } from './quality';
import {
  analyzeOpponentIntent,
  buildOpponentsEyesSummary,
  computeCctCounts,
  computeQueenKingTabooSquares,
  computeSquareControlHeatmap,
  computeTacticalMotifs,
  detectBatteriesAndDiscoveryTriggers,
  detectCheckmatePatternProximity,
  detectKnightForkMagnets,
  detectLpdoAndHarmony,
  detectOpenHighways,
  detectOverloadedDefendersAndAlignments,
  detectStalemateAndPerpetualGuard,
  detectTensionAndSafeChecks,
  detectTrappedAndSleepingPieces,
  detectTunnelVisionAlert,
} from './tactics';

export type PvCandidate = PvSummary & { is_bound?: boolean };

// ---------------------------------------------------------------------------
// 1. Critical-Moment / Opponent-Blunder Alert
// ---------------------------------------------------------------------------

export interface CriticalMomentAlert {
  kind: 'sharp' | 'opponent_blunder' | 'mate';
  message: string;
  gapCp?: number;
}

export function detectCriticalMoment(
  pv1: PvCandidate | null,
  pv2: PvCandidate | null,
  gapCpThreshold: number,
  opponentLastClass?: QualityClass | null,
): CriticalMomentAlert | null {
  if (opponentLastClass === 'blunder') {
    return {
      kind: 'opponent_blunder',
      message: 'Opponent blundered — slow down and look for the punishing move!',
    };
  }

  if (!pv1 || pv1.is_bound) return null;

  if (pv1.score.type === 'mate' && pv1.score.value > 0) {
    return {
      kind: 'mate',
      message: `Forced mate in ${pv1.score.value} available.`,
    };
  }

  // Sharp gap requires matched-depth, non-bound, distinct moves.
  if (!pv2 || pv2.is_bound) return null;
  if (pv1.depth !== pv2.depth) return null;
  if (pv1.pv[0] && pv2.pv[0] && pv1.pv[0].toLowerCase() === pv2.pv[0].toLowerCase()) return null;

  const gapCp = scoreApproxCp(pv1.score) - scoreApproxCp(pv2.score);
  if (gapCp >= gapCpThreshold) {
    return {
      kind: 'sharp',
      message: `Critical moment — only one move holds the advantage (+${(gapCp / 100).toFixed(1)} gap).`,
      gapCp,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 2. Time-Management & Tilt Coach
// ---------------------------------------------------------------------------

export interface TimeAndTiltAlert {
  kind: 'rushing' | 'overthinking' | 'tilt';
  message: string;
}

export function evaluateTimeAndTiltCoach(params: {
  elapsedMs: number | null;
  isCritical: boolean;
  legalMoveCount: number;
  isBullet: boolean;
  isUntimed: boolean;
  recentPlayerClasses: QualityClass[];
}): TimeAndTiltAlert | null {
  const { elapsedMs, isCritical, legalMoveCount, isBullet, isUntimed, recentPlayerClasses } = params;

  // Tilt detection: >= 2 mistakes/blunders in the last 3 player moves.
  const tail = recentPlayerClasses.slice(-3);
  const badCount = tail.filter((c) => c === 'mistake' || c === 'blunder').length;
  if (tail.length >= 2 && badCount >= 2) {
    return {
      kind: 'tilt',
      message: 'Recent errors stacked up — pause, breathe, and check threats before moving.',
    };
  }

  if (elapsedMs === null || isBullet || isUntimed || legalMoveCount <= 1) return null;

  if (isCritical && elapsedMs < 2500) {
    return {
      kind: 'rushing',
      message: 'Moving fast in a sharp position — double-check candidate moves.',
    };
  }

  if (!isCritical && legalMoveCount >= 2 && elapsedMs >= 45000) {
    return {
      kind: 'overthinking',
      message: 'Long think in a relatively quiet position — trust your instincts to save clock.',
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 3. Complexity & Clock-Pacing Budget
// ---------------------------------------------------------------------------

export interface ComplexityAndClockBudget {
  complexity: 'Quiet' | 'Tactical' | 'Chaotic';
  targetSeconds: number | null;
  paceStatus: 'ahead' | 'on_pace' | 'behind' | null;
  summary: string;
}

export function computeComplexityAndClockBudget(
  board: ParsedBoard,
  pvs: PvSummary[],
  clocks: ClockState | null,
  myColor: Color,
  plyCount: number,
): ComplexityAndClockBudget {
  const motifs = computeTacticalMotifs(board);
  const pv1 = pvs[0] ?? null;
  const pv2 = pvs[1] ?? null;
  const pvGap = pv1 && pv2 && pv1.depth === pv2.depth
    ? Math.abs(scoreApproxCp(pv1.score) - scoreApproxCp(pv2.score))
    : 0;

  let complexityScore = 0;
  complexityScore += motifs.hanging.length * 2;
  complexityScore += motifs.underdefended.length;
  complexityScore += motifs.pins.length;
  complexityScore += motifs.forks.length * 2;
  complexityScore += findPinnedPieces(board, myColor).length;
  if (pvGap >= 150) complexityScore += 2;
  else if (pvGap >= 75) complexityScore += 1;

  const complexity: ComplexityAndClockBudget['complexity'] =
    complexityScore >= 5 ? 'Chaotic' : complexityScore >= 2 ? 'Tactical' : 'Quiet';

  if (!clocks) {
    return { complexity, targetSeconds: null, paceStatus: null, summary: `${complexity} position` };
  }

  const myTimeMs = myColor === 'w' ? clocks.wtime_ms : clocks.btime_ms;
  const myIncMs = (myColor === 'w' ? clocks.winc_ms : clocks.binc_ms) ?? 0;
  const oppTimeMs = myColor === 'w' ? clocks.btime_ms : clocks.wtime_ms;
  const estMovesLeft = Math.max(12, 40 - Math.floor(plyCount / 2));
  const baseSec = (myTimeMs / 1000) / estMovesLeft + (myIncMs / 1000) * 0.8;
  const mult = complexity === 'Chaotic' ? 1.5 : complexity === 'Tactical' ? 1.15 : 0.75;
  const targetSeconds = Math.max(1, Math.round(baseSec * mult));

  const timeDelta = myTimeMs - oppTimeMs;
  const paceStatus: ComplexityAndClockBudget['paceStatus'] =
    timeDelta >= 15000 ? 'ahead' : timeDelta <= -15000 ? 'behind' : 'on_pace';

  return {
    complexity,
    targetSeconds,
    paceStatus,
    summary: `${complexity} · ~${targetSeconds}s budget (${paceStatus === 'ahead' ? 'ahead on clock' : paceStatus === 'behind' ? 'behind on clock' : 'on pace'})`,
  };
}

// ---------------------------------------------------------------------------
// 4. Material vs. Dynamic Compensation Gauge
// ---------------------------------------------------------------------------

export function computeMaterialCompensation(
  board: ParsedBoard,
  score: Score | null,
  myColor: Color,
): { materialDiffPawns: number; evalPawns: number | null; compensationMessage: string | null } {
  let materialDiffPawns = 0;
  for (const p of board.squares) {
    if (!p || p.role === 'k') continue;
    materialDiffPawns += p.color === myColor ? pieceValue(p.role) : -pieceValue(p.role);
  }

  if (!score) {
    return { materialDiffPawns, evalPawns: null, compensationMessage: null };
  }

  const cp = board.turn === myColor ? scoreApproxCp(score) : -scoreApproxCp(score);
  const evalPawns = Math.round((cp / 100) * 10) / 10;

  let compensationMessage: string | null = null;
  if (materialDiffPawns <= -1 && evalPawns >= -0.4) {
    compensationMessage = `Down ${Math.abs(materialDiffPawns)} pawn${Math.abs(materialDiffPawns) === 1 ? '' : 's'} with full dynamic compensation.`;
  } else if (materialDiffPawns >= 1 && evalPawns <= 0.4) {
    compensationMessage = `Up ${materialDiffPawns} pawn${materialDiffPawns === 1 ? '' : 's'}, but opponent has active compensation.`;
  }

  return { materialDiffPawns, evalPawns, compensationMessage };
}

// ---------------------------------------------------------------------------
// 5. Opening Tempo & Development Discipline Coach
// ---------------------------------------------------------------------------

export function computeOpeningTempoDiscipline(
  board: ParsedBoard,
  historyUci: string[],
  myColor: Color,
): { devLead: number; castled: { my: boolean; opp: boolean }; repeatedPieceWarning: string | null } {
  const opp = myColor === 'w' ? 'b' : 'w';
  const countDeveloped = (color: Color): number => {
    const home = color === 'w' ? 0 : 7;
    let dev = 0;
    for (let idx = 0; idx < 64; idx++) {
      const p = board.squares[idx];
      if (p?.color === color && (p.role === 'n' || p.role === 'b') && rankOf(idx) !== home) {
        dev++;
      }
    }
    return dev;
  };

  const isCastled = (color: Color): boolean => {
    const home = color === 'w' ? 0 : 7;
    const kIdx = board.squares.findIndex((p) => p?.color === color && p.role === 'k');
    return kIdx === home * 8 + 6 || kIdx === home * 8 + 2;
  };

  const castled = { my: isCastled(myColor), opp: isCastled(opp) };
  const devLead = (countDeveloped(myColor) + (castled.my ? 1 : 0)) - (countDeveloped(opp) + (castled.opp ? 1 : 0));

  let repeatedPieceWarning: string | null = null;
  if (historyUci.length <= 20 && historyUci.length >= 4) {
    // Replay from start if possible to detect repeated moves by the same piece.
    const start = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    if (start) {
      let cur = start;
      const pieceMoveCounts = new Map<string, number>();
      let ok = true;
      for (const uci of historyUci) {
        const applied = applyUciMove(cur, uci);
        if (!applied) {
          ok = false;
          break;
        }
        const { move } = applied;
        if (move.color === myColor && move.piece !== 'p' && !move.captured && !move.isCastle) {
          const prevCount = pieceMoveCounts.get(move.from) ?? 0;
          const nextCount = prevCount + 1;
          pieceMoveCounts.delete(move.from);
          pieceMoveCounts.set(move.to, nextCount);
          if (nextCount >= 3 && !castled.my) {
            repeatedPieceWarning = `Same piece moved ${nextCount} times in the opening — develop other pieces!`;
          }
        } else if (move.color === myColor) {
          trackPieceMove(pieceMoveCounts, move.from, move.to);
        }
        cur = applied.board;
      }
      if (!ok) repeatedPieceWarning = null;
    }
  }

  return { devLead, castled, repeatedPieceWarning };
}

function trackPieceMove(map: Map<string, number>, from: string, to: string): void {
  const count = map.get(from);
  if (count === undefined) return;
  map.delete(from);
  map.set(to, count);
}

// ---------------------------------------------------------------------------
// 6. 3-Fold Repetition & 50-Move Rule Tracker
// ---------------------------------------------------------------------------

export function computeRepetitionAndFiftyMove(
  canonicalHistory: string[],
  currentKey: string,
  halfmoveClock: number,
): {
  occurrences: number;
  drawWarning: string | null;
  halfmoveClock: number;
  fiftyMoveWarning: string | null;
} {
  let occurrences = 0;
  for (const key of canonicalHistory) {
    if (key === currentKey) occurrences++;
  }

  let drawWarning: string | null = null;
  if (occurrences >= 3) drawWarning = 'Threefold repetition reached — draw can be claimed!';
  else if (occurrences === 2) drawWarning = 'Position repeated twice — one more repeat allows a draw claim.';

  let fiftyMoveWarning: string | null = null;
  if (halfmoveClock >= 100) fiftyMoveWarning = '50-move draw limit reached (100 plies without pawn move or capture)!';
  else if (halfmoveClock >= 80) fiftyMoveWarning = `50-move clock high (${Math.floor(halfmoveClock / 2)}/50 moves).`;
  else if (halfmoveClock >= 60) fiftyMoveWarning = `50-move clock rising (${Math.floor(halfmoveClock / 2)}/50 moves).`;

  return { occurrences, drawWarning, halfmoveClock, fiftyMoveWarning };
}

// ---------------------------------------------------------------------------
// 7. Personalized "Deja Vu" Weakness Alert
// ---------------------------------------------------------------------------

export function detectDejaVuWeaknessAlert(
  sessionHistory: LearningGameSummary[],
  ctx: {
    myClockMs: number | null;
    plyCount: number;
    hasHangingTension: boolean;
    backRankWeak: boolean;
  },
): { motif: string; sharePct: number; message: string } | null {
  if (sessionHistory.length === 0) return null;

  const motifTotals = new Map<string, number>();
  let totalMotifs = 0;
  for (const g of sessionHistory) {
    for (const [motif, count] of Object.entries(g.motifCounts)) {
      if (!count || count <= 0) continue;
      motifTotals.set(motif, (motifTotals.get(motif) ?? 0) + count);
      totalMotifs += count;
    }
  }
  if (totalMotifs < 2) return null;

  let topMotif = '';
  let topCount = 0;
  for (const [motif, count] of motifTotals.entries()) {
    if (count > topCount) {
      topMotif = motif;
      topCount = count;
    }
  }
  const sharePct = Math.round((topCount / totalMotifs) * 100);
  if (sharePct < 30) return null;

  const lowTime = ctx.myClockMs !== null && ctx.myClockMs <= 60000;
  const triggered =
    (topMotif === 'Hung piece' && (ctx.hasHangingTension || lowTime)) ||
    (topMotif === 'Allowed mate' && (ctx.backRankWeak || lowTime)) ||
    (topMotif === 'Missed tactic' && (ctx.hasHangingTension || ctx.plyCount >= 16)) ||
    (topMotif === 'Missed mate' && ctx.plyCount >= 20) ||
    (topMotif === 'Opening error' && ctx.plyCount <= 20) ||
    (topMotif === 'Positional drift' && ctx.plyCount >= 24 && !ctx.hasHangingTension);

  if (!triggered) return null;

  return {
    motif: topMotif,
    sharePct,
    message: `Deja vu: "${topMotif}" accounts for ${sharePct}% of your recent mistakes — stay sharp!`,
  };
}

// ---------------------------------------------------------------------------
// 8. Opponent Rhythm & Clock-Pressure Tracker
// ---------------------------------------------------------------------------

export function trackOpponentRhythmAndClockPressure(
  oppMoveTimesMs: number[],
  oppClockMs: number | null,
): { avgMs: number | null; rushing: boolean; lowTime: boolean; cue: string | null } {
  const valid = oppMoveTimesMs.filter((t) => Number.isFinite(t) && t >= 0);
  const recent = valid.slice(-5);
  const avgMs = recent.length > 0
    ? Math.round(recent.reduce((sum, v) => sum + v, 0) / recent.length)
    : null;
  const rushing = recent.length >= 3 && avgMs !== null && avgMs < 2000;
  const lowTime = oppClockMs !== null && oppClockMs <= 30000;

  let cue: string | null = null;
  if (lowTime && rushing) cue = 'Opponent is low on time and blitzing — stay calm and keep tension.';
  else if (lowTime) cue = `Opponent is under clock pressure (${Math.ceil((oppClockMs ?? 0) / 1000)}s left).`;
  else if (rushing) cue = `Opponent is rushing (${(avgMs! / 1000).toFixed(1)}s avg) — watch for tactical oversights.`;

  return { avgMs, rushing, lowTime, cue };
}

// ---------------------------------------------------------------------------
// 9. Blunder-Recovery & Resilience Streak
// ---------------------------------------------------------------------------

const ACCURATE_CLASSES = new Set<QualityClass>(['brilliant', 'great', 'best', 'excellent', 'good']);

export function trackResilienceStreak(
  playerClasses: QualityClass[],
): { bounceBackStreak: number; message: string | null } {
  let lastBadIdx = -1;
  for (let i = playerClasses.length - 1; i >= 0; i--) {
    if (playerClasses[i] === 'mistake' || playerClasses[i] === 'blunder') {
      lastBadIdx = i;
      break;
    }
  }
  if (lastBadIdx < 0) return { bounceBackStreak: 0, message: null };

  let streak = 0;
  for (let i = lastBadIdx + 1; i < playerClasses.length; i++) {
    if (ACCURATE_CLASSES.has(playerClasses[i])) streak++;
    else break;
  }

  const message = streak >= 3
    ? `Bounce-back streak: ${streak} accurate moves since your last slip!`
    : null;

  return { bounceBackStreak: streak, message };
}

// ---------------------------------------------------------------------------
// 10. 20-Game Session History Summary
// ---------------------------------------------------------------------------

export function summarizeSessionHistory(games: LearningGameSummary[]): {
  totalGames: number;
  avgAccuracyPct: number | null;
  topMotif: string | null;
  topMotifPct: number | null;
  avgHintsPerGame: number | null;
  recentDeltaPct: number | null;
} {
  const totalGames = games.length;
  if (totalGames === 0) {
    return {
      totalGames: 0,
      avgAccuracyPct: null,
      topMotif: null,
      topMotifPct: null,
      avgHintsPerGame: null,
      recentDeltaPct: null,
    };
  }

  const accValues = games.map((g) => g.accuracy).filter((a): a is number => a !== null && Number.isFinite(a));
  const avgAccuracyPct = accValues.length > 0
    ? Math.round((accValues.reduce((s, v) => s + v, 0) / accValues.length) * 10) / 10
    : null;

  const motifCounts = new Map<string, number>();
  let totalMotifs = 0;
  for (const g of games) {
    for (const [m, c] of Object.entries(g.motifCounts)) {
      if (!c || c <= 0) continue;
      motifCounts.set(m, (motifCounts.get(m) ?? 0) + c);
      totalMotifs += c;
    }
  }

  let topMotif: string | null = null;
  let topCount = 0;
  for (const [m, c] of motifCounts.entries()) {
    if (c > topCount) {
      topMotif = m;
      topCount = c;
    }
  }
  const topMotifPct = topMotif && totalMotifs > 0 ? Math.round((topCount / totalMotifs) * 100) : null;

  let recentDeltaPct: number | null = null;
  if (accValues.length >= 6) {
    const recent = accValues.slice(-3);
    const prior = accValues.slice(0, -3);
    const rAvg = recent.reduce((s, v) => s + v, 0) / recent.length;
    const pAvg = prior.reduce((s, v) => s + v, 0) / prior.length;
    recentDeltaPct = Math.round((rAvg - pAvg) * 10) / 10;
  }

  // LearningGameSummary does not currently store hintsUsed; return null cleanly when absent.
  return {
    totalGames,
    avgAccuracyPct,
    topMotif,
    topMotifPct,
    avgHintsPerGame: null,
    recentDeltaPct,
  };
}

// ---------------------------------------------------------------------------
// 11. Composite Aggregator: computeLiveLearningSnapshot
// ---------------------------------------------------------------------------

export interface LiveLearningSnapshotInput {
  fen: string;
  myColor: Color;
  plyCount?: number;
  prevFen?: string | null;
  lastMoveUci?: string | null;
  historyUci?: string[];
  canonicalHistory?: string[];
  pvs?: PvCandidate[];
  score?: Score | null;
  tb?: EndgameTbInfo | null;
  clocks?: ClockState | null;
  criticalGapCp?: number;
  opponentLastClass?: QualityClass | null;
  recentPlayerClasses?: QualityClass[];
  oppMoveTimesMs?: number[];
  elapsedMs?: number | null;
  isBullet?: boolean;
  isUntimed?: boolean;
  sessionHistory?: LearningGameSummary[];
  polyglotBookStatus?: 'hit' | 'miss' | 'unknown';
  prevLeftBookPly?: number | null;
}

export interface LiveCoachStripAlert {
  severity: 'critical' | 'warning' | 'info';
  source: string;
  message: string;
}

export function computeLiveLearningSnapshot(input: LiveLearningSnapshotInput) {
  const board = parseFen(input.fen);
  if (!board) return null;

  const myColor = input.myColor;
  const historyUci = input.historyUci ?? [];
  const plyCount = input.plyCount ?? historyUci.length;
  const pvs = input.pvs ?? [];
  const score = input.score ?? pvs[0]?.score ?? null;
  const currentKey = canonicalPositionKey(board);
  const canonicalHistory = input.canonicalHistory ?? [currentKey];
  const criticalGapCp = input.criticalGapCp ?? 150;
  const recentPlayerClasses = input.recentPlayerClasses ?? [];
  const oppMoveTimesMs = input.oppMoveTimesMs ?? [];
  const sessionHistory = input.sessionHistory ?? [];
  const myClockMs = input.clocks ? (myColor === 'w' ? input.clocks.wtime_ms : input.clocks.btime_ms) : null;
  const oppClockMs = input.clocks ? (myColor === 'w' ? input.clocks.btime_ms : input.clocks.wtime_ms) : null;

  // Tactical & board vision
  const squareControlHeatmap = computeSquareControlHeatmap(board, myColor);
  const tabooSquares = computeQueenKingTabooSquares(board, myColor);
  const tacticalMotifs = computeTacticalMotifs(board);
  const overloadedAndAlignments = detectOverloadedDefendersAndAlignments(board);
  const knightForkMagnets = detectKnightForkMagnets(board);
  const trappedAndSleeping = detectTrappedAndSleepingPieces(board, plyCount);
  const batteriesAndDiscoveries = detectBatteriesAndDiscoveryTriggers(board);
  const tensionAndSafeChecks = detectTensionAndSafeChecks(board, myColor);
  const lpdoAndHarmony = detectLpdoAndHarmony(board);
  const openHighways = detectOpenHighways(board);
  const checkmatePatterns = detectCheckmatePatternProximity(board);
  const stalemateGuard = detectStalemateAndPerpetualGuard(board, score, myColor);
  const cct = computeCctCounts(board, myColor);
  const opponentIntent = analyzeOpponentIntent(input.prevFen ?? null, input.fen, input.lastMoveUci ?? null, myColor);
  const tunnelVision = detectTunnelVisionAlert(board, historyUci, myColor);
  const opponentsEyes = buildOpponentsEyesSummary(board, myColor);

  // Positional, strategic & endgame
  const positionalRadar = analyzePositionalRadar(board, plyCount, score, input.tb ?? null, myColor);
  const kingSafety = computeKingZoneAndBackRankSafety(board);
  const castlingCoach = computeCastlingCoach(board, input.prevFen ?? null, plyCount, myColor);
  const endgameGeometry = computeEndgameGeometry(board, myColor);
  const theoreticalEndgame = detectTheoreticalEndgamePattern(board, myColor);
  const zugzwang = detectZugzwangAndTempoEndgame(board, myColor);
  const tarraschBlockade = computePassedPawnBlockadeAndTarrasch(board, myColor);
  const pawnMajorityRace = computePawnMajorityAndPromotionRace(board, myColor);
  const imbalances = computeImbalancesAndTradeBias(board, myColor);
  const asymmetricMaterial = detectAsymmetricMaterialImbalance(board, myColor);
  const minorPieceStrength = computeMinorPieceStrength(board, myColor);
  const centerControl = computeCenterControlTugOfWar(board, myColor);
  const spaceMeter = computeSpaceAndCrampMeter(board, myColor);
  const weakestTarget = detectWeakestTargetCrosshair(board, myColor);
  const pawnStormHooks = detectPawnStormAndHooks(board, myColor);
  const pawnBreaks = detectPawnBreaks(board, myColor);
  const colorComplexHoles = detectColorComplexAndHoles(board);
  const pawnStructure = classifyPawnStructureAndPlan(board, myColor);

  // Opening
  const openingStatus: OpeningStatus = detectOpeningStatus(
    historyUci,
    myColor,
    input.polyglotBookStatus ?? 'unknown',
    input.prevLeftBookPly ?? null,
  );

  // Coaching, clock & psychology
  const criticalMoment = detectCriticalMoment(
    pvs[0] ?? null,
    pvs[1] ?? null,
    criticalGapCp,
    input.opponentLastClass ?? null,
  );
  const timeAndTilt = evaluateTimeAndTiltCoach({
    elapsedMs: input.elapsedMs ?? null,
    isCritical: criticalMoment !== null,
    legalMoveCount: generateLegalMoves(board).length,
    isBullet: input.isBullet ?? false,
    isUntimed: input.isUntimed ?? false,
    recentPlayerClasses,
  });
  const complexityClock = computeComplexityAndClockBudget(board, pvs, input.clocks ?? null, myColor, plyCount);
  const materialCompensation = computeMaterialCompensation(board, score, myColor);
  const openingTempo = computeOpeningTempoDiscipline(board, historyUci, myColor);
  const repetitionFifty = computeRepetitionAndFiftyMove(canonicalHistory, currentKey, board.halfmoveClock);
  const dejaVu = detectDejaVuWeaknessAlert(sessionHistory, {
    myClockMs,
    plyCount,
    hasHangingTension: tacticalMotifs.hanging.some((h) => h.color === myColor) || tensionAndSafeChecks.tensions.length > 0,
    backRankWeak: kingSafety[myColor].backRankWeakness,
  });
  const opponentRhythm = trackOpponentRhythmAndClockPressure(oppMoveTimesMs, oppClockMs);
  const resilience = trackResilienceStreak(recentPlayerClasses);
  const sessionSummary = summarizeSessionHistory(sessionHistory);

  // Prioritize single top alert for the compact LiveCoachStrip.
  const candidates: LiveCoachStripAlert[] = [];
  if (criticalMoment) {
    candidates.push({
      severity: criticalMoment.kind === 'mate' ? 'critical' : 'warning',
      source: 'criticalMoment',
      message: criticalMoment.message,
    });
  }
  if (stalemateGuard) {
    candidates.push({ severity: 'critical', source: 'stalemateGuard', message: stalemateGuard.message });
  }
  if (repetitionFifty.occurrences >= 3 || repetitionFifty.halfmoveClock >= 100) {
    candidates.push({
      severity: 'critical',
      source: 'repetitionFifty',
      message: repetitionFifty.drawWarning ?? repetitionFifty.fiftyMoveWarning ?? '',
    });
  }
  if (timeAndTilt) {
    candidates.push({ severity: 'warning', source: 'timeAndTilt', message: timeAndTilt.message });
  }
  if (dejaVu) {
    candidates.push({ severity: 'warning', source: 'dejaVu', message: dejaVu.message });
  }
  if (tunnelVision) {
    candidates.push({ severity: 'warning', source: 'tunnelVision', message: tunnelVision.message });
  }
  if (zugzwang.isTempoCritical && zugzwang.message) {
    candidates.push({ severity: 'warning', source: 'zugzwang', message: zugzwang.message });
  }
  if (repetitionFifty.drawWarning) {
    candidates.push({ severity: 'info', source: 'repetitionFifty', message: repetitionFifty.drawWarning });
  }
  if (opponentIntent.summary) {
    candidates.push({ severity: 'info', source: 'opponentIntent', message: opponentIntent.summary });
  }
  if (castlingCoach.message) {
    candidates.push({ severity: 'info', source: 'castlingCoach', message: castlingCoach.message });
  }
  if (resilience.message) {
    candidates.push({ severity: 'info', source: 'resilience', message: resilience.message });
  }

  const order = { critical: 0, warning: 1, info: 2 };
  candidates.sort((a, b) => order[a.severity] - order[b.severity]);
  const topAlert: LiveCoachStripAlert | null = candidates[0] ?? null;

  return {
    fen: input.fen,
    myColor,
    plyCount,
    topAlert,
    tactics: {
      squareControlHeatmap,
      tabooSquares,
      tacticalMotifs,
      overloadedAndAlignments,
      knightForkMagnets,
      trappedAndSleeping,
      batteriesAndDiscoveries,
      tensionAndSafeChecks,
      lpdoAndHarmony,
      openHighways,
      checkmatePatterns,
      stalemateGuard,
      cct,
      opponentIntent,
      tunnelVision,
      opponentsEyes,
    },
    positional: {
      positionalRadar,
      kingSafety,
      castlingCoach,
      endgameGeometry,
      theoreticalEndgame,
      zugzwang,
      tarraschBlockade,
      pawnMajorityRace,
      imbalances,
      asymmetricMaterial,
      minorPieceStrength,
      centerControl,
      spaceMeter,
      weakestTarget,
      pawnStormHooks,
      pawnBreaks,
      colorComplexHoles,
      pawnStructure,
    },
    openingStatus,
    coaching: {
      criticalMoment,
      timeAndTilt,
      complexityClock,
      materialCompensation,
      openingTempo,
      repetitionFifty,
      dejaVu,
      opponentRhythm,
      resilience,
      sessionSummary,
    },
  };
}
