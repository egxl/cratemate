import { describe, expect, it } from 'vitest';
import {
  STARTING_FEN,
  canonicalPositionKey,
  parseFen,
  type ParsedBoard,
} from '../learning/board';
import {
  computeComplexityAndClockBudget,
  computeLiveLearningSnapshot,
  computeMaterialCompensation,
  computeOpeningTempoDiscipline,
  computeRepetitionAndFiftyMove,
  detectCriticalMoment,
  detectDejaVuWeaknessAlert,
  evaluateTimeAndTiltCoach,
  summarizeSessionHistory,
  trackOpponentRhythmAndClockPressure,
  trackResilienceStreak,
} from '../learning/coaching';
import type { LearningGameSummary } from '../learning/exercises/types';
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
} from '../learning/positional';
import {
  analyzeOpponentIntent,
  buildHintStep,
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
  evaluatePieceDestinations,
} from '../learning/tactics';

const board = (fen: string): ParsedBoard => {
  const b = parseFen(fen);
  if (!b) throw new Error(`Invalid test FEN: ${fen}`);
  return b;
};

describe('tactics analyzers', () => {
  it('computes square control heatmap clamped to -3..+3', () => {
    const hm = computeSquareControlHeatmap(board(STARTING_FEN), 'w');
    expect(hm).toHaveLength(64);
    const d3 = hm.find((c) => c.sq === 'd3')!;
    expect(d3.white).toBeGreaterThanOrEqual(2);
    expect(d3.black).toBe(0);
    expect(d3.balance).toBeGreaterThanOrEqual(-3);
    expect(d3.balance).toBeLessThanOrEqual(3);
  });

  it('flags queen and king taboo squares accurately', () => {
    const b = board('4k3/8/8/3p4/8/8/8/4K2Q w - - 0 1');
    const taboo = computeQueenKingTabooSquares(b, 'w');
    // Black pawn d5 attacks c4 and e4 — taboo for both King and Queen.
    expect(taboo.kingTaboo).toContain('c4');
    expect(taboo.kingTaboo).toContain('e4');
    expect(taboo.queenTaboo).toContain('c4');
    expect(taboo.queenTaboo).toContain('e4');
  });

  it('detects hanging pieces, underdefended pieces, pins, forks, skewers, and discovered setups', () => {
    // Hanging black knight on e5 attacked by white rook e1.
    const hang = computeTacticalMotifs(board('4k3/8/8/4n3/8/8/8/4R2K w - - 0 1'));
    expect(hang.hanging.some((h) => h.sq === 'e5' && h.color === 'b')).toBe(true);

    // Underdefended black knight on e5 (attacked by pawn d4, defended by rook e8).
    const under = computeTacticalMotifs(board('4r2k/8/8/4n3/3P4/8/8/4K3 w - - 0 1'));
    expect(under.underdefended.some((u) => u.sq === 'e5' && u.seeLoss > 0)).toBe(true);

    // Absolute pin: black rook e8 pins white rook e4 to white king e1.
    const pin = computeTacticalMotifs(board('4r2k/8/8/8/4R3/8/8/4K3 w - - 0 1'));
    expect(pin.pins.some((p) => p.pinned === 'e4' && p.absolute)).toBe(true);

    // Knight fork: white knight c7 forks black king e8 and rook a8.
    const fork = computeTacticalMotifs(board('r3k3/2N5/8/8/8/8/8/4K3 b - - 0 1'));
    expect(fork.forks.some((f) => f.attacker === 'c7' && f.targets.includes('e8') && f.targets.includes('a8'))).toBe(true);

    // Skewer: white rook a8 skewers black king d8 and queen h8.
    const skewer = computeTacticalMotifs(board('R2k3q/8/8/8/8/8/8/4K3 b - - 0 1'));
    expect(skewer.skewers.some((s) => s.attacker === 'a8' && s.front === 'd8' && s.back === 'h8')).toBe(true);

    // Discovered setup: white knight e4 blocks white rook e1 aimed at black king e8.
    const disc = computeTacticalMotifs(board('4k3/8/8/8/4N3/8/8/4R2K w - - 0 1'));
    expect(disc.discoveredSetups.some((d) => d.blocker === 'e4' && d.slider === 'e1' && d.target === 'e8')).toBe(true);
  });

  it('detects overloaded defenders and dangerous alignments', () => {
    // Black queen d7 is sole defender of rooks on d8? Let's place white rooks attacking a7 and g7, black queen d7 defends both along 7th rank!
    const b = board('4k3/r2q2r1/8/8/8/8/8/R3K1R1 w - - 0 1');
    const res = detectOverloadedDefendersAndAlignments(b);
    expect(res.overloaded.some((o) => o.sq === 'd7' && o.defendedTargets.includes('a7') && o.defendedTargets.includes('g7'))).toBe(true);

    // King and Queen aligned on e-file.
    const align = detectOverloadedDefendersAndAlignments(board('4r2k/8/8/8/4Q3/8/8/4K3 w - - 0 1'));
    expect(align.alignments.some((a) => a.color === 'w' && a.axis === 'file' && a.threatSlider === 'e8')).toBe(true);
  });

  it('detects knight fork magnets', () => {
    // White knight on d5 is 1 hop from c7, which forks black king e8 and rook a8.
    const b = board('r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1');
    const magnets = detectKnightForkMagnets(b);
    expect(magnets.some((m) => m.knightSq === 'd5' && m.forkSq === 'c7' && m.targets.includes('e8') && m.targets.includes('a8'))).toBe(true);
  });

  it('detects trapped and sleeping pieces', () => {
    // White bishop trapped on h7 by black pawns g6, f5? Put black bishop on a2, white pawn b3, white king c1/b1 blocking.
    const trapped = detectTrappedAndSleepingPieces(board('4k3/8/8/8/8/1P6/b1P5/2KR4 w - - 10 20'), 20);
    expect(trapped.trapped.some((t) => t.sq === 'a2' && t.safeEscapes <= 1)).toBe(true);

    // Undeveloped knight past move 10 (ply 24).
    const sleeping = detectTrappedAndSleepingPieces(board('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 13'), 24);
    expect(sleeping.sleeping.some((s) => s.sq === 'b1' && s.color === 'w')).toBe(true);
  });

  it('detects batteries and discovery triggers', () => {
    const b = board('4k3/8/8/8/4N3/8/4R3/4R2K w - - 0 1');
    const res = detectBatteriesAndDiscoveryTriggers(b);
    expect(res.batteries.some((bat) => bat.pieces.includes('e1') && bat.pieces.includes('e2'))).toBe(true);
    expect(res.discoveryTriggers.some((d) => d.blocker === 'e4' && d.target === 'e8')).toBe(true);
  });

  it('detects tension and safe vs risky checks', () => {
    const b = board('4k3/8/8/3p4/4P3/8/8/3QK2R w - - 0 1');
    const res = detectTensionAndSafeChecks(b, 'w');
    expect(res.tensions.some((t) => t.a === 'e4' && t.b === 'd5')).toBe(true);

    // White queen can check safely on h5? No, blocked? Let's test direct check: Qd8+ (safe? hangs to K) vs Qe2+ (safe).
    const checks = detectTensionAndSafeChecks(board('4k3/8/8/8/8/8/8/3QK3 w - - 0 1'), 'w');
    expect(checks.safeChecks).toContain('d1e2');
    expect(checks.riskyChecks).toContain('d1d8');
  });

  it('detects LPDO, connected rooks, and pawn-chain bases', () => {
    const b = board('4k3/8/8/8/3P4/2P5/8/R3RK2 w - - 0 1');
    const res = detectLpdoAndHarmony(b);
    expect(res.connectedRooks.w).toBe(true);
    expect(res.pawnChainBases.w).toContain('c3');
    const lpdo = detectLpdoAndHarmony(board('4k3/8/8/4b3/8/8/8/4K3 w - - 0 1'));
    expect(lpdo.lpdoByColor.b).toContain('e5');
  });

  it('detects open highways (open files, 7th rank, long diagonals)', () => {
    const b = board('4k3/4R3/8/8/8/8/1B6/4K3 w - - 0 1');
    const res = detectOpenHighways(b);
    expect(res.openFiles.some((f) => f.file === 'e' && f.controller === 'w')).toBe(true);
    expect(res.seventhRank.some((s) => s.sq === 'e7' && s.color === 'w')).toBe(true);
    expect(res.longDiagonals.some((d) => d.name === 'a1-h8' && d.controller === 'w')).toBe(true);
  });

  it('detects checkmate pattern proximity (Back-Rank, Smothered)', () => {
    const backRank = detectCheckmatePatternProximity(board('6k1/5ppp/8/8/8/8/8/4R1K1 w - - 0 1'));
    expect(backRank.some((m) => m.pattern === 'Back-Rank' && m.victimColor === 'b')).toBe(true);

    const smothered = detectCheckmatePatternProximity(board('6rk/5Npp/8/8/8/8/8/6K1 b - - 0 1'));
    expect(smothered.some((m) => m.pattern === 'Smothered' && m.victimColor === 'b')).toBe(true);
  });

  it('flags stalemate trap when winning and defensive stalemate when losing', () => {
    const trap = detectStalemateAndPerpetualGuard(
      board('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'),
      { type: 'cp', value: -900 },
      'w',
    );
    expect(trap?.kind).toBe('stalemate_trap');

    const def = detectStalemateAndPerpetualGuard(
      board('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'),
      { type: 'cp', value: -900 },
      'b',
    );
    expect(def?.kind).toBe('defensive_stalemate');
  });

  it('computes CCT counts with distinct legal UCIs', () => {
    const cct = computeCctCounts(board('4k3/3p4/8/8/8/8/8/3QK3 w - - 0 1'), 'w');
    expect(cct.my.checks).toBeGreaterThan(0);
    expect(cct.my.captures).toBeGreaterThan(0);
  });

  it('verifies opponent intent diff without falsely calling defended pieces lost', () => {
    const prev = '4k3/8/8/4r3/8/8/4N3/K7 b - - 0 1';
    const next = '4k3/8/8/4r3/8/8/4N3/K7 w - - 0 1';
    expect(analyzeOpponentIntent(prev, next, 'e5e4', 'w').summary).toBeNull();

    // Rook attacks undefended knight on e2 (white king far away on a1).
    const prev2 = '4k3/8/8/r7/8/8/4N3/K7 b - - 0 1';
    const next2 = '4k3/8/8/4r3/8/8/4N3/K7 w - - 0 1';
    const intent = analyzeOpponentIntent(prev2, next2, 'a5e5', 'w');
    expect(intent.newlyAttacked.some((a) => a.square === 'e2' && !a.defended)).toBe(true);

    // Defended piece stays labeled defended=true (rook on f2 defends knight on e2).
    const prev3 = '4k3/8/8/r7/8/8/4NR2/K7 b - - 0 1';
    const next3 = '4k3/8/8/4r3/8/8/4NR2/K7 w - - 0 1';
    const defIntent = analyzeOpponentIntent(prev3, next3, 'a5e5', 'w');
    expect(defIntent.newlyAttacked.some((a) => a.square === 'e2' && a.defended)).toBe(true);
    expect(defIntent.summary).toContain('(defended)');
  });

  it('evaluates piece destinations and Leaving Behind sole-defender warning', () => {
    // White knight d2 is the sole defender of white bishop e4 attacked by black rook e8.
    const fen = '4r2k/8/8/8/4B3/8/3N4/4K3 w - - 0 1';
    const report = evaluatePieceDestinations(fen, 'd2')!;
    expect(report).not.toBeNull();
    expect(report.soleDefenderOf.some((s) => s.sq === 'e4')).toBe(true);
    expect(report.destinations.length).toBeGreaterThan(0);
    // Check blunder destination exists when piece can step into free capture.
    const qReport = evaluatePieceDestinations('4k3/3p4/8/8/8/8/8/3QK3 w - - 0 1', 'd1')!;
    const qd7 = qReport.destinations.find((d) => d.to === 'd7');
    expect(qd7?.safety).toBe('blunder');
  });

  it('detects tunnel vision after 4 consecutive wing moves while opposite wing has threat', () => {
    const b = board('4k3/7p/8/8/8/8/R6P/4K3 w - - 0 1');
    // White rook a2 is undefended on queenside while last 4 white moves were on kingside.
    const history = ['h2h3', 'e8f8', 'h3h4', 'f8e8', 'g1f3', 'e8f8', 'f3g5', 'f8e8'];
    const alert = detectTunnelVisionAlert(b, history, 'w');
    expect(alert).not.toBeNull();
    expect(alert?.focusedWing).toBe('kingside');
    expect(alert?.neglectedWing).toBe('queenside');
  });

  it('builds opponents eyes summary', () => {
    const summary = buildOpponentsEyesSummary(board('4k3/8/8/4r3/8/8/4N3/4K3 w - - 0 1'), 'w');
    expect(summary.topActivePieces[0]?.sq).toBe('e5');
    expect(summary.mostUrgentTarget?.sq).toBe('e2');
  });

  it('strictly gates progressive hint steps so Step 1 and 2 never leak bestUci', () => {
    const fen = '4k3/8/8/8/8/8/4Q3/4K3 w - - 0 1';
    expect(buildHintStep(fen, 'e2e7', { type: 'mate', value: 1 }, { type: 'cp', value: 500 }, 0)).toBeNull();

    const s1 = buildHintStep(fen, 'e2e7', { type: 'mate', value: 1 }, { type: 'cp', value: 500 }, 1)!;
    expect(s1.step).toBe(1);
    expect(s1.fromSq).toBe('e2');
    expect('bestUci' in s1).toBe(false);
    expect('bestSan' in s1).toBe(false);
    expect('reasonTag' in s1).toBe(false);

    const s2 = buildHintStep(fen, 'e2e7', { type: 'mate', value: 1 }, { type: 'cp', value: 500 }, 2)!;
    expect(s2.step).toBe(2);
    expect('targetZoneSquares' in s2 && s2.targetZoneSquares.length).toBeGreaterThan(0);
    expect('bestUci' in s2).toBe(false);
    expect('bestSan' in s2).toBe(false);

    const s3 = buildHintStep(fen, 'e2e7', { type: 'mate', value: 1 }, { type: 'cp', value: 500 }, 3)!;
    expect(s3.step).toBe(3);
    expect('bestUci' in s3 && s3.bestUci).toBe('e2e7');
    expect('bestSan' in s3 && s3.bestSan).toContain('Q');
  });
});

describe('positional & endgame analyzers', () => {
  it('analyzes positional radar and normalizes WDL label', () => {
    const b = board('4k3/8/8/3P4/8/8/P2P4/4K3 w - - 0 30');
    const radar = analyzePositionalRadar(b, 60, { type: 'cp', value: 300 }, { wdl: 'win', pov: 'stm' }, 'w');
    expect(radar.phase).toBe('endgame');
    expect(radar.passedPawns.w).toContain('d5');
    expect(radar.doubledPawns.w).toContain('d2');
    expect(radar.wdlLabel).toEqual({ status: 'winning', verified: true });
  });

  it('scores king zone safety and detects back-rank weakness', () => {
    const res = computeKingZoneAndBackRankSafety(board('r5k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1'));
    expect(res.b.backRankWeakness).toBe(true);
    expect(res.w.backRankWeakness).toBe(true);
    expect(res.b.score).toBeLessThan(100);
  });

  it('coaches castling paths, overdue castling, and opponent lost rights', () => {
    const prev = 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1';
    const cur = 'r4k1r/8/8/8/8/8/8/R3K2R w KQ - 1 2';
    const lost = computeCastlingCoach(board(cur), prev, 20, 'w');
    expect(lost.opponentLostCastling).toBe(true);
    expect(lost.overdueCastling).toBe(true);

    // Enemy bishop attacking f1 blocks white kingside castling.
    const blocked = computeCastlingCoach(board('4k3/8/8/8/2b5/8/8/R3K2R w KQ - 0 1'), null, 10, 'w');
    expect(blocked.blockedPaths.some((p) => p.side === 'k' && p.blockerSq === 'c4')).toBe(true);
  });

  it('computes Rule of the Square (catchable vs uncatchable) and opposition', () => {
    // White pawn a5, Black king e4. White to move -> uncatchable; Black to move -> catchable.
    const wMove = computeEndgameGeometry(board('8/8/8/P7/4k3/8/8/7K w - - 0 1'), 'w');
    expect(wMove.active).toBe(true);
    expect(wMove.ruleOfSquareBoxes[0]?.canCatch).toBe(false);

    const bMove = computeEndgameGeometry(board('8/8/8/P7/4k3/8/8/7K b - - 0 1'), 'w');
    expect(bMove.ruleOfSquareBoxes[0]?.canCatch).toBe(true);

    // Direct opposition: White king e4, Black king e6, Black to move => White holds opposition.
    const opp = computeEndgameGeometry(board('8/8/4k3/8/4K3/8/4P3/8 b - - 0 1'), 'w');
    expect(opp.opposition).toBe('yours');
  });

  it('detects theoretical endgame patterns (OCB, wrong-color rook pawn, Lucena/Philidor, insufficient)', () => {
    const ocb = detectTheoreticalEndgamePattern(board('4k3/8/8/3b4/8/8/3B1P2/4K3 w - - 0 1'), 'w');
    expect(ocb?.pattern).toBe('Opposite-Colored Bishops');

    // Wrong-color rook pawn: a-pawn promotes on a8 (light), bishop on c1 (dark).
    const wrong = detectTheoreticalEndgamePattern(board('k7/8/8/P7/8/8/8/K1B5 w - - 0 1'), 'w');
    expect(wrong?.pattern).toBe('Wrong-Color Rook Pawn');

    const lucena = detectTheoreticalEndgamePattern(board('4K3/3Pk3/8/8/8/8/r7/3R4 w - - 0 1'), 'w');
    expect(lucena?.pattern).toBe('Lucena Position');

    const insuf = detectTheoreticalEndgamePattern(board('4k3/8/8/8/8/8/8/4KB2 w - - 0 1'), 'w');
    expect(insuf?.pattern).toBe('Insufficient Material');
  });

  it('detects zugzwang from evalStm vs evalNull swing', () => {
    const z = detectZugzwangAndTempoEndgame(
      board('8/8/4k3/8/4K3/8/4P3/8 w - - 0 1'),
      'w',
      { type: 'cp', value: 0 },
      { type: 'cp', value: 300 },
    );
    expect(z.isTempoCritical).toBe(true);
  });

  it('checks Tarrasch rule (rook behind passer vs in front)', () => {
    const good = computePassedPawnBlockadeAndTarrasch(board('4k3/8/8/4P3/8/8/8/4R2K w - - 0 1'), 'w');
    expect(good.tarrasch.some((t) => t.rookSq === 'e1' && t.followsRule)).toBe(true);

    const bad = computePassedPawnBlockadeAndTarrasch(board('4k3/4R3/8/4P3/8/8/8/7K w - - 0 1'), 'w');
    expect(bad.tarrasch.some((t) => t.rookSq === 'e7' && !t.followsRule)).toBe(true);
  });

  it('computes pawn majority, imbalances, asymmetric material, minor piece strength, center, space, target, hooks, breaks, holes', () => {
    const maj = computePawnMajorityAndPromotionRace(board('4k3/p4ppp/8/1P6/8/8/PPP5/4K3 w - - 0 1'), 'w');
    expect(maj.queenside.my).toBe(4);
    expect(maj.queenside.opp).toBe(1);
    expect(maj.majorityLabel).toContain('Queenside');

    const imb = computeImbalancesAndTradeBias(board('4k3/8/8/8/8/8/P7/BB2K3 w - - 0 1'), 'w');
    expect(imb.chips.some((c) => c.label === 'Bishop Pair' && c.favors === 'you')).toBe(true);
    expect(imb.tradeBias).toContain('Up material');

    const asym = detectAsymmetricMaterialImbalance(board('r3kr2/8/8/8/8/8/8/3QK3 w - - 0 1'), 'w');
    expect(asym?.title).toBe('Q vs 2 Rooks');

    const minor = computeMinorPieceStrength(board('4k3/8/8/2p5/3p4/4p3/8/2b1K3 w - - 0 1'), 'w');
    expect(minor.badBishops.some((b) => b.sq === 'c1' && b.blockedPawns >= 3)).toBe(true);

    const center = computeCenterControlTugOfWar(board(STARTING_FEN), 'w');
    expect(center.myCorePct).toBe(50);

    const space = computeSpaceAndCrampMeter(board('rnbqkbnr/pppppppp/8/8/3PP3/8/PPP2PPP/RNBQKBNR b KQkq - 0 1'), 'w');
    expect(space.delta).toBeGreaterThanOrEqual(0);

    const target = detectWeakestTargetCrosshair(board('4k3/8/3p4/2p5/8/8/8/4K3 w - - 0 1'), 'w');
    expect(target).not.toBeNull();

    const hooks = detectPawnStormAndHooks(board('6k1/5ppp/8/8/8/6P1/PP3P1P/2K5 w - - 0 1'), 'w');
    expect(hooks.oppositeSideCastling).toBe(true);

    const breaks = detectPawnBreaks(board('4k3/8/8/3p4/4P3/2P5/8/4K3 w - - 0 1'), 'w');
    expect(breaks.some((br) => br.from === 'c3' && br.to === 'c4' && br.targetSq === 'd5')).toBe(true);

    const holes = detectColorComplexAndHoles(board('4k3/8/8/3p4/2P1P3/8/P4P2/4K3 w - - 0 1'));
    expect(holes.holes.w.length).toBeGreaterThan(0);
  });

  it('classifies IQP, Carlsbad, and Stonewall pawn structures', () => {
    const iqp = classifyPawnStructureAndPlan(board('4k3/pp3ppp/8/8/3P4/8/PP3PPP/4K3 w - - 0 1'), 'w');
    expect(iqp?.archetype).toBe('IQP');

    const carlsbad = classifyPawnStructureAndPlan(board('4k3/pp3ppp/2p5/3p4/3P4/2P5/PP3PPP/4K3 w - - 0 1'), 'w');
    expect(carlsbad?.archetype).toBe('Carlsbad');

    const stonewall = classifyPawnStructureAndPlan(board('4k3/ppp3pp/8/8/3P1P2/4P3/PPP3PP/4K3 w - - 0 1'), 'w');
    expect(stonewall?.archetype).toBe('Stonewall');
  });
});

describe('coaching & live snapshot analyzers', () => {
  it('requires matched-depth non-bound PVs for critical moment alerts and never fakes mate', () => {
    // Mismatched depths -> null.
    expect(
      detectCriticalMoment(
        { multipv: 1, depth: 14, score: { type: 'cp', value: 300 }, pv: ['e2e4'] },
        { multipv: 2, depth: 12, score: { type: 'cp', value: 50 }, pv: ['d2d4'] },
        150,
      ),
    ).toBeNull();

    // Bound line -> null.
    expect(
      detectCriticalMoment(
        { multipv: 1, depth: 14, score: { type: 'cp', value: 300 }, pv: ['e2e4'], is_bound: true },
        { multipv: 2, depth: 14, score: { type: 'cp', value: 50 }, pv: ['d2d4'] },
        150,
      ),
    ).toBeNull();

    // Matched non-bound -> sharp (NOT mate).
    const sharp = detectCriticalMoment(
      { multipv: 1, depth: 14, score: { type: 'cp', value: 300 }, pv: ['e2e4'] },
      { multipv: 2, depth: 14, score: { type: 'cp', value: 50 }, pv: ['d2d4'] },
      150,
    );
    expect(sharp?.kind).toBe('sharp');
    expect(sharp?.gapCp).toBe(250);

    // Opponent blunder alert.
    const blunder = detectCriticalMoment(null, null, 150, 'blunder');
    expect(blunder?.kind).toBe('opponent_blunder');
  });

  it('evaluates time/tilt coach, complexity clock budget, material compensation, and tempo discipline', () => {
    const tilt = evaluateTimeAndTiltCoach({
      elapsedMs: 5000,
      isCritical: false,
      legalMoveCount: 20,
      isBullet: false,
      isUntimed: false,
      recentPlayerClasses: ['best', 'mistake', 'blunder'],
    });
    expect(tilt?.kind).toBe('tilt');

    const rush = evaluateTimeAndTiltCoach({
      elapsedMs: 1200,
      isCritical: true,
      legalMoveCount: 25,
      isBullet: false,
      isUntimed: false,
      recentPlayerClasses: ['best'],
    });
    expect(rush?.kind).toBe('rushing');

    const comp = computeMaterialCompensation(
      board('4k3/8/8/8/8/8/PPP5/R3K3 w - - 0 1'),
      { type: 'cp', value: -50 },
      'w',
    );
    expect(comp.materialDiffPawns).toBe(8);
    expect(comp.compensationMessage).toContain('compensation');

    const cc = computeComplexityAndClockBudget(
      board('4k3/8/8/4n3/8/8/8/4R2K w - - 0 1'),
      [
        { multipv: 1, depth: 12, score: { type: 'cp', value: 350 }, pv: ['e1e5'] },
        { multipv: 2, depth: 12, score: { type: 'cp', value: 100 }, pv: ['h1g2'] },
      ],
      { wtime_ms: 180000, btime_ms: 120000, winc_ms: 2000 },
      'w',
      20,
    );
    expect(cc.paceStatus).toBe('ahead');
    expect(cc.targetSeconds).toBeGreaterThan(0);

    const tempo = computeOpeningTempoDiscipline(
      board('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'),
      ['e2e4', 'e7e5', 'g1f3'],
      'w',
    );
    expect(tempo.devLead).toBe(1);
  });

  it('tracks 2x repetition and 50-move rule', () => {
    const key = canonicalPositionKey(board(STARTING_FEN));
    const rep2 = computeRepetitionAndFiftyMove([key, 'other', key], key, 84);
    expect(rep2.occurrences).toBe(2);
    expect(rep2.drawWarning).toContain('twice');
    expect(rep2.fiftyMoveWarning).toContain('42/50');
  });

  it('triggers Deja Vu weakness alert from session history and tracks rhythm, resilience, summary', () => {
    const history: LearningGameSummary[] = [
      {
        gameId: 'g1',
        side: 'w',
        finishedAt: 1,
        accuracyVersion: 1,
        accuracy: 70,
        gradedPlies: 20,
        qualityCounts: {},
        motifCounts: { 'Hung piece': 4, 'Positional drift': 1 },
        whiteEvalSparkline: [],
      },
      {
        gameId: 'g2',
        side: 'b',
        finishedAt: 2,
        accuracyVersion: 1,
        accuracy: 80,
        gradedPlies: 20,
        qualityCounts: {},
        motifCounts: { 'Hung piece': 2 },
        whiteEvalSparkline: [],
      },
    ];

    const dv = detectDejaVuWeaknessAlert(history, {
      myClockMs: 45000,
      plyCount: 18,
      hasHangingTension: true,
      backRankWeak: false,
    });
    expect(dv?.motif).toBe('Hung piece');
    expect(dv?.sharePct).toBeGreaterThan(70);

    const rhythm = trackOpponentRhythmAndClockPressure([1000, 900, 1200, 1100], 20000);
    expect(rhythm.rushing).toBe(true);
    expect(rhythm.lowTime).toBe(true);

    const res = trackResilienceStreak(['blunder', 'good', 'best', 'excellent']);
    expect(res.bounceBackStreak).toBe(3);
    expect(res.message).toContain('3');

    const sum = summarizeSessionHistory(history);
    expect(sum.totalGames).toBe(2);
    expect(sum.avgAccuracyPct).toBe(75);
    expect(sum.topMotif).toBe('Hung piece');
  });

  it('computes composite live learning snapshot with prioritized top alert', () => {
    const snap = computeLiveLearningSnapshot({
      fen: '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 1',
      myColor: 'w',
      pvs: [
        { multipv: 1, depth: 12, score: { type: 'mate', value: 1 }, pv: ['e1e8'] },
        { multipv: 2, depth: 12, score: { type: 'cp', value: 0 }, pv: ['g1f1'] },
      ],
      clocks: { wtime_ms: 120000, btime_ms: 120000 },
    });
    expect(snap).not.toBeNull();
    expect(snap?.topAlert?.severity).toBe('critical');
    expect(snap?.tactics.checkmatePatterns.some((m) => m.pattern === 'Back-Rank')).toBe(true);
    expect(snap?.positional.kingSafety.b.backRankWeakness).toBe(true);
    expect(snap?.coaching.criticalMoment?.kind).toBe('mate');
  });
});
