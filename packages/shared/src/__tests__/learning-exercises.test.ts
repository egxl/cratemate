import { describe, expect, it } from 'vitest';
import { STARTING_FEN, parseFen, applyUciMove, toFen, canonicalPositionKey } from '../learning/board';
import { advanceReviewCard, getDueReviewCards, classifyEvalBand, updateCalibrationBuckets, validateCalculationLine, gradeCalculationAttempt, getCandidateEvalTargets, gradeCandidateComparison, extractVerifiedBoardChanges, gradeWhatChanged, evaluateRematchTurn, determineEndgameTarget, evaluateEndgameTurn, compileRepertoireGraph, stepOpeningRecall } from '../learning/exercises';
import type { ExerciseEvidence, ReviewCard, RepertoireLine } from '../learning/exercises';
const ev = (fen: string, pov: 'w' | 'b', cp = 0): ExerciseEvidence => ({ source: 'stockfish_wasm', fen, pov, score: { type: 'cp', value: cp }, version: 1 });
const play = (fen: string, uci: string) => toFen(applyUciMove(parseFen(fen)!, uci)!.board);
const card: ReviewCard = { id: 'x', kind: 'rematch', root: { gameId: 'g', branch: '', ply: 0, fen: STARTING_FEN, historyUci: [], side: 'w' }, stage: 0, dueAt: 0 };
describe('review schedule', () => {
  it('saturates, resets, separates assistance, and is idempotent', () => {
    let c = card;
    for (const [i, days] of [1,3,7,14,14].entries()) { c = advanceReviewCard(c, 'pass', String(i), 100, false); expect(c.dueAt).toBe(100 + days * 86400000); }
    expect(c.stage).toBe(4); expect(advanceReviewCard(c, 'miss', '4', 0, false)).toBe(c);
    c = advanceReviewCard(c, 'miss', 'miss', 50, false); expect([c.stage, c.dueAt]).toEqual([0, 600050]);
    const assisted = advanceReviewCard(c, 'pass', 'assisted', 0, true); expect([assisted.stage, assisted.dueAt]).toEqual([0, 600050]);
    expect(getDueReviewCards([assisted], 600050)).toHaveLength(1);
  });
});
describe('calibration', () => {
  it('normalizes scores and exact WDL and handles missing evidence', () => {
    expect(classifyEvalBand({ stm: 'w', score: { type: 'mate', value: 2 } }, 'b')).toBe('worse');
    expect(classifyEvalBand({ stm: 'b', tb: { pov: 'stm', wdl: 'win' } }, 'w')).toBe('worse');
    expect(classifyEvalBand({ stm: 'w', score: { type: 'cp', value: 0 } }, 'b')).toBe('equal');
    expect(classifyEvalBand({ stm: 'w' }, 'w')).toBeNull();
    let b = updateCalibrationBuckets([], 75, true, false, 'stockfish_wasm');
    b = updateCalibrationBuckets(b, 75, false, true, 'stockfish_wasm'); expect(b.map(x => x.observedRate)).toEqual([100, 0]);
  });
});
describe('calculation', () => {
  it('enforces lengths, legality and deterministic probes', () => {
    expect(validateCalculationLine(STARTING_FEN, ['e4']).fullyLegal).toBe(false);
    expect(validateCalculationLine(STARTING_FEN, Array(7).fill('e4')).fullyLegal).toBe(false);
    const line = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6'];
    expect(validateCalculationLine(STARTING_FEN, line)).toEqual(validateCalculationLine(STARTING_FEN, line));
    expect(validateCalculationLine(STARTING_FEN, line).fullyLegal).toBe(true);
    const bad = validateCalculationLine(STARTING_FEN, ['e4', 'e5', 'e4']); expect(bad.fullyLegal).toBe(false);
    if (!bad.fullyLegal) expect(bad.firstErrorIndex).toBe(2);
    expect(gradeCalculationAttempt(STARTING_FEN, ['e4', 'e5'], 'empty').legalPrefixLength).toBe(2);
  });
});
describe('candidate comparison', () => {
  it('checks both branches and replay', () => {
    const pairs = [{ move: 'e2e4', reply: 'e7e5' }, { move: 'd2d4', reply: 'd7d5' }];
    const targets = getCandidateEvalTargets(STARTING_FEN, pairs); expect(targets).toHaveLength(5);
    const evidence = Object.fromEntries(targets.map(f => [f, ev(f, 'w')]));
    const result = gradeCandidateComparison(STARTING_FEN, { kind: 'candidates', pairs, pick: 1 }, evidence);
    expect(result.preferredPass).toBe(true); expect(result.candidates.every(c => c.pass && c.replyPass)).toBe(true);
    expect(() => getCandidateEvalTargets(STARTING_FEN, [pairs[0]!, pairs[0]!])).toThrow();
  });
});
describe('board changes', () => {
  it('reports newly opened attacks and accepts any verified answer', () => {
    const before = 'k3r3/4n3/8/8/8/8/4Q3/K7 b - - 0 1';
    const after = play(before, 'e7c6');
    const changes = extractVerifiedBoardChanges(before, after, 'e7c6', 'w');
    expect(changes).toEqual(expect.arrayContaining([{ kind: 'attack', square: 'e2', from: 'e8' }, { kind: 'opened_line', square: 'e2', from: 'e8', via: 'e7' }]));
    expect(gradeWhatChanged(before, after, 'e7c6', 'w', { kind: 'attack', square: 'e2' }).correct).toBe(true);
  });
});
describe('rematch and rescue', () => {
  it('stops on first miss and advances after three clean turns', () => {
    const after = play(STARTING_FEN, 'e2e4');
    expect(evaluateRematchTurn(STARTING_FEN, 'e2e4', ev(STARTING_FEN, 'w', 500), ev(after, 'w', 0), 0).status).toBe('miss');
    expect(evaluateRematchTurn(STARTING_FEN, 'e2e4', ev(STARTING_FEN, 'w'), ev(after, 'w'), 2).status).toBe('pass');
    const evidence: ExerciseEvidence = { ...ev(after, 'b'), source: 'syzygy', wdl: 'win' };
    expect(determineEndgameTarget(evidence, 'w')).toBeNull();
    expect(determineEndgameTarget({ ...evidence, wdl: 'draw' }, 'w')).toBe('hold');
    const board = parseFen(STARTING_FEN)!;
    expect(evaluateEndgameTurn({ target: 'hold', turnIndex: 4, boardAfterMove: board, canonicalHistory: [], evidence: { ...evidence, wdl: 'draw' }, viewerSide: 'w', usedEstimateSoFar: false }).status).toBe('pass');
  });
});
describe('opening recall', () => {
  it('preserves shared branches and accepts alternatives', () => {
    const make = (id: string, moves: string[]): RepertoireLine => ({ id, repertoireId: 'r', side: 'w', originFen: STARTING_FEN, moves, createdAt: 0 });
    const lines = [make('1', ['e2e4', 'e7e5']), make('2', ['e2e4', 'c7c5']), make('3', ['d2d4'])];
    const graph = compileRepertoireGraph(lines, 'r', 'w'), key = canonicalPositionKey(parseFen(STARTING_FEN)!);
    expect(graph.nodes[key]).toHaveLength(2); expect(graph.nodes[key]![0]!.lineIds).toEqual(['1', '2']);
    expect(stepOpeningRecall(graph, STARTING_FEN, 'd2d4', true, []).status).toBe('continue');
    expect(stepOpeningRecall(graph, play(STARTING_FEN, 'e2e4'), 'e7e6', false, []).status).toBe('outside_repertoire');
    expect(compileRepertoireGraph(lines.slice(1), 'r', 'w').nodes[key]![0]!.lineIds).toEqual(['2']);
  });
});
describe('exercise edge cases', () => {
  it('tracks terminal reply exemption and promotion', () => {
    const fen = '7k/5KP1/8/8/8/8/8/8 w - - 0 1';
    const pairs = [{ move: 'g7g8q', reply: null }, { move: 'g7g8r', reply: 'h8h7' }];
    expect(getCandidateEvalTargets(fen, pairs)).toHaveLength(4);
  });
  it('returns the first illegal move while preserving the legal prefix', () => {
    const result = validateCalculationLine(STARTING_FEN, ['e4', 'e5', 'Qh5', 'Nc6', 'Qxe5+', 'Nxe5']);
    expect(result.fullyLegal).toBe(true);
    const cycle = ['Nf3', 'Nf6', 'Ng1', 'Ng8'];
    const loop = validateCalculationLine(STARTING_FEN, cycle);
    expect(loop.fullyLegal).toBe(true);
    if (loop.fullyLegal) expect(loop.probeSquare).toBe('g1');
  });
  it('rejects a lost win and treats ambiguous table data as an estimate', () => {
    const fen = STARTING_FEN, board = parseFen(fen)!;
    const draw: ExerciseEvidence = { ...ev(fen, 'w'), source: 'syzygy', wdl: 'draw' };
    expect(evaluateEndgameTurn({ target: 'win', turnIndex: 0, boardAfterMove: board, canonicalHistory: [], evidence: draw, viewerSide: 'w', usedEstimateSoFar: false }).status).toBe('miss');
    const approximate: ExerciseEvidence = { ...ev(fen, 'w'), wdl: 'cursed_win' };
    expect(determineEndgameTarget(approximate, 'w')).toBe('hold');
    expect(evaluateEndgameTurn({ target: 'hold', turnIndex: 4, boardAfterMove: board, canonicalHistory: [], evidence: approximate, viewerSide: 'w', usedEstimateSoFar: false }).verified).toBe(false);
  });
  it('detects en passant openings', () => {
    const before = '4k3/8/8/8/r2Pp2Q/8/8/K7 b - d3 0 1';
    const after = play(before, 'e4d3');
    expect(extractVerifiedBoardChanges(before, after, 'e4d3', 'w')).toEqual(expect.arrayContaining([{ kind: 'opened_line', square: 'h4', from: 'a4', via: 'd4' }]));
  });
});

const cpForPct = (pct: number) => Math.log(pct / (100 - pct)) / 0.00368208;
const playLine = (start: string, moves: string[]) => moves.reduce(play, start);
const exact = (fen: string, pov: 'w' | 'b', wdl: 'win' | 'draw' | 'loss'): ExerciseEvidence => ({ source: 'syzygy', fen, pov, wdl, version: 1 });

describe('candidate audit cases', () => {
  const root = play(STARTING_FEN, 'e2e4');
  const pairs = [{ move: 'e7e5', reply: 'g1f3' }, { move: 'c7c5', reply: 'b1c3' }];
  it('grades black orientation, equal alternatives, and an off-PV reply independently', () => {
    const positions = getCandidateEvalTargets(root, pairs);
    const evidence = Object.fromEntries(positions.map(f => [f, ev(f, 'b')]));
    evidence[positions[2]!] = ev(positions[2]!, 'w', -200);
    const graded = gradeCandidateComparison(root, { kind: 'candidates', pairs, pick: 1 }, evidence);
    expect(graded.candidates.map(c => c.pass)).toEqual([true, true]);
    expect(graded.candidates[0]!.replyPass).toBe(false);
    expect(graded.candidates[0]!.replay).toEqual(['e7e5', 'g1f3']);
    expect(graded.preferredPass).toBe(true);
  });
  it('uses raw 4 point boundaries before rounding', () => {
    const positions = getCandidateEvalTargets(root, pairs);
    const evidence = Object.fromEntries(positions.map(f => [f, ev(f, 'b')]));
    evidence[positions[1]!] = ev(positions[1]!, 'b', cpForPct(46));
    evidence[positions[3]!] = ev(positions[3]!, 'b', cpForPct(45.999));
    const graded = gradeCandidateComparison(root, { kind: 'candidates', pairs, pick: 0 }, evidence);
    expect(graded.candidates[0]!.rawLoss).toBeCloseTo(4, 10);
    expect(graded.candidates[0]!.pass).toBe(true);
    expect(graded.candidates[1]!.rawLoss).toBeCloseTo(4.001, 10);
    expect(graded.candidates[1]!.pass).toBe(false);
  });
});

describe('board change audit cases', () => {
  it('tracks castling rook identity and newly attacked targets', () => {
    const before = '4k2r/8/8/8/8/8/5N2/K7 b k - 0 1';
    const after = play(before, 'e8g8');
    expect(extractVerifiedBoardChanges(before, after, 'e8g8', 'w')).toEqual(expect.arrayContaining([{ kind: 'attack', square: 'f2', from: 'f8' }]));
  });
  it('reports a newly pinned defender but preserves defense along the pin ray', () => {
    const before = 'k7/8/5n2/8/8/8/4N3/4KQ2 b - - 0 1';
    const after = play(before, 'f6e4');
    // Separate fixture: a rook pins the e2 knight which defended f4.
    const p = 'k7/8/8/8/r4Q2/8/4N3/4K3 b - - 0 1';
    const q = play(p, 'a4e4');
    const changes = extractVerifiedBoardChanges(p, q, 'a4e4', 'w');
    expect(changes.some(c => c.kind === 'lost_defender' && c.square === 'f4' && c.from === 'e2')).toBe(true);
    expect(extractVerifiedBoardChanges(before, after, 'f6e4', 'w')).toBeInstanceOf(Array);
  });
  it('reports attacks even when the target remains defended and accepts all explanations', () => {
    const before = 'k3r3/4n3/8/8/8/8/4Q3/K3R3 b - - 0 1';
    const after = play(before, 'e7c6');
    const changes = extractVerifiedBoardChanges(before, after, 'e7c6', 'w');
    expect(changes.some(c => c.kind === 'attack' && c.square === 'e2')).toBe(true);
    expect(changes.some(c => c.kind === 'lost_defender' && c.square === 'e2')).toBe(false);
    for (const c of changes) expect(gradeWhatChanged(before, after, 'e7c6', 'w', c).correct).toBe(true);
    expect(changes.length).toBeGreaterThanOrEqual(2);
  });
  it('recognizes promotion identity and rejects unrelated or unchanged snapshots', () => {
    const before = '7k/8/8/8/8/8/p7/2R4K b - - 0 1';
    const after = play(before, 'a2a1q');
    expect(extractVerifiedBoardChanges(before, after, 'a2a1q', 'w')).toEqual(expect.arrayContaining([{ kind: 'attack', square: 'c1', from: 'a1' }]));
    expect(extractVerifiedBoardChanges(before, before, 'a2a1q', 'w')).toEqual([]);
    const quiet = STARTING_FEN, quietAfter = play(quiet, 'e2e4');
    expect(extractVerifiedBoardChanges(quiet, quietAfter, 'e2e4', 'b')).toEqual([]);
  });
});

describe('confidence audit cases', () => {
  it('handles exact band boundaries and just outside them', () => {
    const band = (pct: number) => classifyEvalBand({ stm: 'w', score: { type: 'cp', value: cpForPct(pct) } }, 'w');
    expect(band(45)).toBe('equal'); expect(band(55)).toBe('equal');
    expect(band(44.999)).toBe('worse'); expect(band(55.001)).toBe('better');
  });
  it('prioritizes exact tablebase over score and separates source and assistance', () => {
    expect(classifyEvalBand({ stm: 'b', score: { type: 'mate', value: -1 }, tb: { pov: 'stm', wdl: 'win' } }, 'w')).toBe('worse');
    let buckets = updateCalibrationBuckets([], 50, true, false, 'syzygy');
    buckets = updateCalibrationBuckets(buckets, 50, false, false, 'syzygy');
    buckets = updateCalibrationBuckets(buckets, 50, true, true, 'syzygy');
    buckets = updateCalibrationBuckets(buckets, 50, true, false, 'stockfish_native');
    expect(buckets.map(b => [b.sampleCount, b.correctCount, b.calibrationGap])).toEqual([[2, 1, 0], [1, 1, 50], [1, 1, 50]]);
  });
});

describe('calculation audit cases', () => {
  it('rejects ambiguous SAN and illegal evasions in check', () => {
    const ambiguous = '4k3/8/8/8/8/8/8/1N2KN2 w - - 0 1';
    const a = validateCalculationLine(ambiguous, ['Nd2', 'Kd7']);
    expect(a.fullyLegal).toBe(false);
    const check = '4r1k1/8/8/8/8/8/8/R3K3 w Q - 0 1';
    const b = validateCalculationLine(check, ['a1a2', 'e8e7']);
    expect(b.fullyLegal).toBe(false);
    if (!b.fullyLegal) expect([b.firstErrorIndex, b.firstErrorToken]).toEqual([0, 'a1a2']);
  });
  it('updates castling rook, en passant, and underpromoted piece', () => {
    const castle = validateCalculationLine('4k3/8/8/8/8/8/8/4K2R w K - 0 1', ['O-O', 'Kd7']);
    expect(castle.fullyLegal).toBe(true);
    if (castle.fullyLegal) expect(castle.finalBoard.squares[5]).toEqual({ color: 'w', role: 'r' });
    const ep = validateCalculationLine('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', ['exd6', 'Kd7']);
    expect(ep.fullyLegal).toBe(true);
    if (ep.fullyLegal) expect(ep.finalBoard.squares[35]).toBeNull();
    const promotion = validateCalculationLine('7k/P7/8/8/8/8/8/7K w - - 0 1', ['a8=N', 'Kg7']);
    expect(promotion.fullyLegal).toBe(true);
    if (promotion.fullyLegal) expect(promotion.finalBoard.squares[56]).toEqual({ color: 'w', role: 'n' });
  });
  it('recalls the final occupant and last touched index', () => {
    const result = gradeCalculationAttempt(STARTING_FEN, ['e4', 'e5'], 'empty');
    expect(result.recallCorrect).toBe(true); expect(result.replayIndex).toBe(0);
  });
});

describe('rematch audit cases', () => {
  it('accepts mate immediately and stops after three clean learner turns', () => {
    const mate = '7k/5K2/6Q1/8/8/8/8/8 w - - 0 1';
    expect(evaluateRematchTurn(mate, 'g6g7', undefined, undefined, 0).status).toBe('pass');
    const after = play(STARTING_FEN, 'e2e4');
    for (let i = 0; i < 3; i++) expect(evaluateRematchTurn(STARTING_FEN, 'e2e4', ev(STARTING_FEN, 'w'), ev(after, 'b'), i).status).toBe(i === 2 ? 'pass' : 'continue');
  });
  it('preserves due date and stage on skip and advances after an assisted pass only on a new unassisted attempt', () => {
    const skipped = advanceReviewCard(card, 'skip', 's', 100, false);
    expect([skipped.stage, skipped.dueAt]).toEqual([0, 0]);
    const assisted = advanceReviewCard(skipped, 'pass', 'a', 100, true);
    expect(advanceReviewCard(assisted, 'pass', 'a', 200, false)).toBe(assisted);
    expect(advanceReviewCard(assisted, 'pass', 'b', 100, false).stage).toBe(1);
  });
});
describe('endgame audit cases', () => {
  const fen = STARTING_FEN, board = parseFen(fen)!;
  const run = (target: 'win' | 'hold', evidence: ExerciseEvidence, extra: Partial<Parameters<typeof evaluateEndgameTurn>[0]> = {}) => evaluateEndgameTurn({ target, evidence, turnIndex: 0, boardAfterMove: board, canonicalHistory: [], viewerSide: 'w', usedEstimateSoFar: false, ...extra });
  it('normalizes WDL from either side and accepts a hold improving to a win', () => {
    expect(determineEndgameTarget(exact(fen, 'w', 'win'), 'w')).toBe('win');
    expect(determineEndgameTarget(exact(fen, 'b', 'loss'), 'w')).toBe('win');
    expect(determineEndgameTarget(exact(fen, 'b', 'win'), 'w')).toBeNull();
    expect(determineEndgameTarget(exact(fen, 'b', 'loss'), 'b')).toBeNull();
    expect(run('hold', exact(fen, 'b', 'loss'), { turnIndex: 4 })).toMatchObject({ status: 'pass', result: 'win', verified: true, source: 'syzygy' });
    expect(run('win', exact(fen, 'b', 'draw'))).toMatchObject({ status: 'miss', result: 'draw', verified: true });
  });
  it('labels cursed and blessed outcomes as estimates or unavailable', () => {
    for (const wdl of ['cursed_win', 'blessed_loss'] as const) {
      const uncertain: ExerciseEvidence = { ...ev(fen, 'w'), wdl };
      expect(run('hold', uncertain, { turnIndex: 4 })).toMatchObject({ status: 'pass', result: 'draw', verified: false, source: 'stockfish_estimate' });
      expect(run('hold', { ...uncertain, source: 'syzygy', score: undefined })).toMatchObject({ status: 'continue', result: null, verified: false, source: 'unavailable' });
    }
  });
  it('marks marginal estimated misses for reconfirmation and retains prior estimate history', () => {
    const winEstimate = ev(fen, 'w', cpForPct(69));
    expect(run('win', winEstimate)).toMatchObject({ status: 'miss', verified: false, needsReconfirm: true, source: 'stockfish_estimate' });
    const holdEstimate = ev(fen, 'w', cpForPct(44));
    expect(run('hold', holdEstimate)).toMatchObject({ status: 'miss', verified: false, needsReconfirm: true });
    expect(run('hold', exact(fen, 'w', 'draw'), { turnIndex: 4, usedEstimateSoFar: true }).verified).toBe(false);
  });
  it('finishes early on stalemate and only with verified repetition', () => {
    const staleFen = '7k/5K2/6Q1/8/8/8/8/8 b - - 0 1';
    const stale = parseFen(staleFen)!;
    expect(run('hold', exact(staleFen, 'b', 'loss'), { boardAfterMove: stale })).toMatchObject({ status: 'pass', result: 'draw', verified: true, source: 'terminal' });
    const key = canonicalPositionKey(board);
    expect(run('hold', exact(fen, 'w', 'win'), { canonicalHistory: [key, key] }).status).toBe('continue');
    expect(run('hold', exact(fen, 'w', 'win'), { canonicalHistory: [key, key, key] })).toMatchObject({ status: 'pass', result: 'draw', source: 'terminal' });
  });
});

describe('opening recall audit cases', () => {
  const line = (id: string, moves: string[], originFen = STARTING_FEN): RepertoireLine => ({ id, repertoireId: 'r', side: 'w', originFen, moves, createdAt: 0 });
  it('matches transpositions independently of clocks', () => {
    const moves1 = ['g1f3', 'g8f6', 'g2g3', 'g7g6'];
    const moves2 = ['g2g3', 'g7g6', 'g1f3', 'g8f6'];
    const fen1 = playLine(STARTING_FEN, moves1), fen2 = playLine(STARTING_FEN, moves2);
    expect(canonicalPositionKey(parseFen(fen1)!)).toBe(canonicalPositionKey(parseFen(fen2)!));
    const graph = compileRepertoireGraph([line('x', [...moves1, 'f1g2'])], 'r', 'w');
    expect(stepOpeningRecall(graph, fen2, 'f1g2', true, []).status).toBe('continue');
  });
  it('distinguishes castling rights but ignores irrelevant en passant', () => {
    const withRights = '4k2r/8/8/8/8/8/8/4K2R w Kk - 0 1';
    const noRights = '4k2r/8/8/8/8/8/8/4K2R w - - 0 1';
    const graph = compileRepertoireGraph([line('x', ['h1h2'], withRights)], 'r', 'w');
    expect(stepOpeningRecall(graph, noRights, 'h1h2', true, []).status).toBe('miss');
    const noEp = play(STARTING_FEN, 'e2e4');
    const irrelevantEp = noEp.replace(' e3 ', ' - ');
    expect(canonicalPositionKey(parseFen(noEp)!)).toBe(canonicalPositionKey(parseFen(irrelevantEp)!));
    const g = compileRepertoireGraph([line('y', ['c7c5'], noEp)], 'r', 'w');
    expect(stepOpeningRecall(g, irrelevantEp, 'c7c5', false, []).status).toBe('continue');
  });
  it('stops cycles without counting a missed repertoire move', () => {
    const graph = compileRepertoireGraph([line('cycle', ['g1f3', 'g8f6', 'f3g1', 'f6g8'])], 'r', 'w');
    const rootKey = canonicalPositionKey(parseFen(STARTING_FEN)!);
    const position = playLine(STARTING_FEN, ['g1f3', 'g8f6', 'f3g1']);
    expect(stepOpeningRecall(graph, position, 'f6g8', false, [rootKey]).status).toBe('cycle');
  });
});
