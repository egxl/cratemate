import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG, STARTING_FEN, LEARNING_PRESETS,
  applyLearningPreset, applyMove, applyUciMove, boardsMatchNormalized, canonicalPositionKey,
  classifyMoveTs, computeGameAccuracy, computeSee, computeSquareSee, detectLearningPreset,
  detectOpeningStatus, findPinnedPieces, generateLegalMoves, getAttackersOf,
  isCheckmate, isInsufficientMaterial, isStalemate, isTerminal, moveToSan, negateScore,
  normalizeConfig, parseFen, parseSanOrUci, resolveEffectiveMode, scoreApproxCp,
  scoreWinPercent, tagMistakeMotif, toFen, uciToSan,
  type CratemateConfig, type ParsedBoard, type Score,
} from '../index';

const board = (fen: string): ParsedBoard => {
  const position = parseFen(fen);
  if (!position) throw new Error(`Invalid fixture FEN: ${fen}`);
  return position;
};

function perft(position: ParsedBoard, depth: number): number {
  if (depth === 0) return 1;
  const moves = generateLegalMoves(position);
  if (depth === 1) return moves.length;
  return moves.reduce((nodes, move) => nodes + perft(applyMove(position, move), depth - 1), 0);
}

describe('board move generation and FEN', () => {
  it.each([[1, 20], [2, 400], [3, 8902]])('matches starting-position perft at depth %i', (depth, count) => {
    expect(perft(board(STARTING_FEN), depth)).toBe(count);
  });

  it.each([[1, 48], [2, 2039]])('matches Kiwipete perft at depth %i', (depth, count) => {
    const position = board('r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1');
    expect(perft(position, depth)).toBe(count);
  });

  it.each([
    ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 2812],
    ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 9467],
    ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 62379],
  ] as const)('matches depth-three perft for %s', (fen, count) => {
    expect(perft(board(fen), 3)).toBe(count);
  });

  it('rejects malformed ranks, turns, clocks, castling, and en passant squares', () => {
    for (const fen of [
      '8/8/8/8/8/8/8/4K3 w - - 0 1',
      '4k3/8/8/8/8/8/8/3K22 w - - 0 1',
      '4k3/8/8/8/8/8/8/4K3 x - - 0 1',
      '4k3/8/8/8/8/8/8/4K3 w KK - 0 1',
      '4k3/8/8/8/8/8/8/4K3 w - e3 0 1',
      '4k3/8/8/8/8/8/8/4K3 w - - -1 2',
    ]) expect(parseFen(fen)).toBeNull();
  });

  it('maintains piece placement, en passant and clocks after moves', () => {
    const initial = board(STARTING_FEN);
    const white = applyUciMove(initial, 'e2e4')!.board;
    expect(toFen(white)).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1');
    const black = applyUciMove(white, 'g8f6')!.board;
    expect(toFen(black)).toBe('rnbqkb1r/pppppppp/5n2/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 1 2');
    expect(toFen(initial)).toBe(STARTING_FEN);
  });

  it('omits illegal en passant from the key when the capture exposes the king', () => {
    const position = board('8/6bb/8/8/R1pP2k1/4P3/P7/K7 b - d3 0 1');
    expect(applyUciMove(position, 'c4d3')).toBeNull();
    expect(perft(position, 1)).toBe(21);
    expect(boardsMatchNormalized(position, { ...position, enPassant: null, halfmoveClock: 20 })).toBe(true);

    const legal = board('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
    expect(canonicalPositionKey(legal)).toContain(' w - d6');
    expect(boardsMatchNormalized(legal, { ...legal, enPassant: null })).toBe(false);
    const result = applyUciMove(legal, 'e5d6')!;
    expect(result.move.isEnPassant).toBe(true);
    expect(toFen(result.board)).toBe('4k3/8/3P4/8/8/8/8/4K3 b - - 0 1');
  });

  it('checks castle transit, destination and origin and maintains rights on captures', () => {
    const transit = board('k4r2/8/8/8/8/8/8/R3K2R w KQ - 0 1');
    expect(applyUciMove(transit, 'e1g1')).toBeNull();
    const queenSide = applyUciMove(transit, 'e1c1')!;
    expect(queenSide.move.isCastle).toBe('q');
    expect(toFen(queenSide.board)).toBe('k4r2/8/8/8/8/8/8/2KR3R b - - 1 1');
    expect(applyUciMove(board('4r2k/8/8/8/8/8/8/R3K2R w KQ - 0 1'), 'e1c1')).toBeNull();
    expect(applyUciMove(board('6rk/8/8/8/8/8/8/R3K2R w KQ - 0 1'), 'e1g1')).toBeNull();
    const capture = applyUciMove(board('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'), 'a1a8')!;
    expect(capture.board.castling).toBe('Kk');
  });

  it('generates queen promotion and every underpromotion', () => {
    const position = board('7k/1P6/8/8/8/8/8/K7 w - - 0 1');
    expect(generateLegalMoves(position).filter(move => move.from === 'b7').map(move => move.uci).sort())
      .toEqual(['b7b8b', 'b7b8n', 'b7b8q', 'b7b8r']);
    expect(applyUciMove(position, 'b7b8')).toBeNull();
    expect(uciToSan(position, 'b7b8q')).toBe('b8=Q+');
    expect(parseSanOrUci(position, 'b8=N')?.uci).toBe('b7b8n');
  });

  it('reports pins and handles ray occupancy overrides', () => {
    const position = board('4r2k/8/8/8/4R3/8/8/4K3 w - - 0 1');
    expect(findPinnedPieces(position, 'w')).toEqual([
      { pinned: 'e4', pinner: 'e8', ray: ['e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8'] },
    ]);
    expect(getAttackersOf(position, 'e1', 'b')).toEqual([]);
    expect(getAttackersOf(position, 'e1', 'b', new Set(['e8', 'h8', 'e1']))).toEqual(['e8']);
    expect(applyUciMove(position, 'e4f4')).toBeNull();
    expect(applyUciMove(position, 'e4e8')).not.toBeNull();
  });

  it('distinguishes mate, stalemate, dead material and automatic move-count draws', () => {
    expect(isCheckmate(board('7k/6Q1/6K1/8/8/8/8/8 b - - 0 1'))).toBe(true);
    expect(isStalemate(board('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'))).toBe(true);
    expect(isInsufficientMaterial(board('7k/8/8/6b1/8/8/8/K1B5 w - - 0 1'))).toBe(true);
    expect(isInsufficientMaterial(board('7k/8/8/5b2/8/8/8/K1B5 w - - 0 1'))).toBe(false);
    expect(isInsufficientMaterial(board('7k/8/8/8/8/8/8/K1NN4 w - - 0 1'))).toBe(false);
    expect(isTerminal(board('7k/8/8/8/8/8/8/K2R4 w - - 100 51'))).toBe(false);
    expect(isTerminal(board('7k/8/8/8/8/8/8/K2R4 w - - 150 76'))).toBe(true);
  });
});

describe('SAN', () => {
  it('formats file, rank and full-square disambiguation and rejects an ambiguous SAN', () => {
    const position = board('7k/8/8/1N6/8/1N3N2/8/K7 w - - 0 1');
    expect(uciToSan(position, 'f3d4')).toBe('Nfd4');
    expect(uciToSan(position, 'b5d4')).toBe('N5d4');
    expect(uciToSan(position, 'b3d4')).toBe('Nb3d4');
    expect(parseSanOrUci(position, 'Nd4')).toBeNull();
    expect(parseSanOrUci(position, 'Nbd4')).toBeNull();
    expect(parseSanOrUci(position, 'Nb3d4')?.uci).toBe('b3d4');
  });

  it('ignores pinned rivals and annotates mate, captures and castling', () => {
    const pinned = board('4r2k/8/8/8/8/8/R3R3/4K3 w - - 0 1');
    expect(uciToSan(pinned, 'a2d2')).toBe('Rd2');
    const mate = board('rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq g3 0 2');
    expect(uciToSan(mate, 'd8h4')).toBe('Qh4#');
    expect(parseSanOrUci(mate, 'Qh4#!')?.uci).toBe('d8h4');
    const castle = board('6k1/8/8/8/8/8/8/R3K2R w KQ - 0 1');
    expect(moveToSan(castle, parseSanOrUci(castle, '0-0-0')!)).toBe('O-O-O');
    expect(uciToSan(board('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1'), 'e5d6')).toBe('exd6');
  });
});

describe('static exchange', () => {
  it('values undefended captures and defended trades in pawns', () => {
    const free = board('7k/8/8/3n4/8/8/8/K2R4 w - - 0 1');
    expect(computeSee(free, applyUciMove(free, 'd1d5')!.move)).toBe(3);
    expect(computeSquareSee(free, 'd5', 'w')).toBe(3);
    const defended = board('7k/8/4p3/3n4/8/8/8/K2R4 w - - 0 1');
    expect(computeSee(defended, applyUciMove(defended, 'd1d5')!.move)).toBe(-2);
    expect(computeSquareSee(defended, 'd5', 'w')).toBe(-2);
  });

  it('opens a battery during the exchange and counts en passant and promotion gains', () => {
    const battery = board('3r2k1/8/3r4/3p4/2P5/8/8/3R2K1 w - - 0 1');
    const capture = applyUciMove(battery, 'c4d5')!.move;
    expect(computeSee(battery, capture)).toBe(0);
    expect(computeSee(board('6k1/8/3r4/3p4/2P5/8/8/3R2K1 w - - 0 1'), capture)).toBe(1);
    const ep = board('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
    expect(computeSee(ep, applyUciMove(ep, 'e5d6')!.move)).toBe(1);
    expect(computeSquareSee(ep, 'd6', 'w')).toBe(1);
    const promotion = board('r6k/1P6/8/8/8/8/8/K7 w - - 0 1');
    expect(computeSee(promotion, applyUciMove(promotion, 'b7a8q')!.move)).toBe(13);
  });

  it('excludes geometric defenders who cannot legally recapture', () => {
    const position = board('4k3/8/4p3/3n4/8/8/8/K2RR3 w - - 0 1');
    expect(computeSquareSee(position, 'd5', 'w')).toBe(3);
  });
});

const cp = (value: number): Score => ({ type: 'cp', value });
const mate = (value: number): Score => ({ type: 'mate', value });

describe('quality and accuracy', () => {
  const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  it('matches the Rust best, great and blunder fixtures', () => {
    expect(classifyMoveTs(fen, 'e7e5', 'e7e5', cp(20), cp(10), cp(20)).classification).toBe('best');
    expect(classifyMoveTs(fen, 'e7e5', 'e7e5', cp(200), cp(-20), cp(200)).classification).toBe('great');
    const result = classifyMoveTs(fen, 'f7f6', 'e7e5', cp(20), cp(0), cp(-600));
    expect(result.classification).toBe('blunder');
    expect(result.winProbLoss).toBe(41.9);
    expect(result.rawWinProbLoss).toBeCloseTo(scoreWinPercent(cp(20)) - scoreWinPercent(cp(-600)));
    expect(result.bestUci).toBe('e7e5');
  });

  it('matches the Rust sacrifice heuristic and mate score conversion', () => {
    const sacrifice = '3r2k1/8/8/8/Q7/8/8/6K1 w - - 0 20';
    expect(classifyMoveTs(sacrifice, 'a4d4', 'A4D4', cp(0), cp(-200), cp(0)).classification).toBe('brilliant');
    expect(scoreWinPercent(cp(0))).toBe(50);
    expect(scoreWinPercent(mate(0))).toBe(0);
    expect(scoreWinPercent(negateScore(mate(0)))).toBe(100);
    expect(negateScore(mate(5))).toEqual(mate(-5));
    expect(negateScore(cp(-100))).toEqual(cp(100));
    expect(scoreApproxCp(mate(0))).toBe(-30000);
    expect(scoreApproxCp(mate(1))).toBe(29000);
    expect(scoreApproxCp(mate(-3))).toBe(-27000);
    expect(scoreApproxCp(mate(30))).toBe(5000);
    expect(scoreApproxCp(mate(-30))).toBe(-5000);
  });

  it('averages clamped per-move accuracy computed from raw loss', () => {
    expect(computeGameAccuracy([])).toBeNull();
    expect(computeGameAccuracy([0])).toBeCloseTo(100);
    expect(computeGameAccuracy([0, 4.001, 100])).toBeCloseTo(
      (100 + 103.1668 * Math.exp(-0.04354 * 4.001) - 3.1668) / 3,
    );
  });

  it('tags immediate mate, material and opening evidence', () => {
    expect(tagMistakeMotif(fen, 'f7f6', 'e7e5', cp(20), mate(-2))).toBe('Allowed mate');
    expect(tagMistakeMotif(fen, 'f7f6', 'e7e5', mate(4), cp(20))).toBe('Missed mate');
    expect(tagMistakeMotif(fen, 'f7f6', 'e7e5', cp(20), cp(-200))).toBe('Opening error');
    const hung = '3r2k1/8/8/8/Q7/8/8/6K1 w - - 0 20';
    expect(tagMistakeMotif(hung, 'a4d4', 'a4a8', cp(100), cp(-800))).toBe('Hung piece');
    const tactic = '7k/8/8/3n4/8/8/8/K2R4 w - - 0 20';
    expect(tagMistakeMotif(tactic, 'a1b1', 'd1d5', cp(100), cp(-200))).toBe('Missed tactic');
    expect(tagMistakeMotif(tactic, 'a1b1', 'a1b2', cp(100), cp(0))).toBe('Positional drift');
  });
});

describe('opening names and book status', () => {
  const najdorf = 'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6'.split(' ');
  it('keeps the recognized ECO prefix after an unlisted move and tracks the first observed book miss', () => {
    const first = detectOpeningStatus([...najdorf, 'a2a3'], 'w', 'miss');
    expect(first).toEqual({
      eco: 'B90', name: 'Sicilian Defense: Najdorf Variation', bookStatus: 'miss',
      inBook: false, leftBookPly: 11, leftBookBy: 'you',
    });
    const after = detectOpeningStatus([...najdorf, 'a2a3', 'a6a5'], 'b', 'hit', first);
    expect(after).toMatchObject({ inBook: true, leftBookPly: 11, leftBookBy: 'opponent' });
    expect(detectOpeningStatus(najdorf, 'w', 'unknown', first).leftBookPly).toBeNull();
  });

  it('finds a named ending via transposition and accepts independently reported Polyglot status', () => {
    const direct = 'd2d4 g8f6 c2c4 e7e6 g2g3'.split(' ');
    const transposed = 'd2d4 e7e6 c2c4 g8f6 g2g3'.split(' ');
    expect(detectOpeningStatus(direct, 'w', 'unknown').eco).toBe('E00');
    expect(detectOpeningStatus(transposed, 'b', 'hit')).toMatchObject({
      eco: 'E00', name: 'Catalan Opening', inBook: true, leftBookPly: null,
    });
    expect(detectOpeningStatus(['d2d4', 'a1a8'], 'w', 'hit')).toMatchObject({
      eco: null, name: null, bookStatus: 'unknown', inBook: false, leftBookPly: null,
    });
  });
});

describe('learning config', () => {
  it('deep-merges legacy and custom hotkeys and validates stored learning values', () => {
    const config = normalizeConfig({
      hotkeys: { toggleHud: 'F3', requestHint: 'Shift+H' },
      learningPreset: 'wrong' as CratemateConfig['learningPreset'],
      learningMissedMoveDisplay: 'wrong' as CratemateConfig['learningMissedMoveDisplay'],
      learningMode: 1 as unknown as boolean,
      learningCriticalGapCp: 501,
      learningHintLimit: 3.5,
      learningAudioVolume: NaN,
    });
    expect(config.hotkeys).toEqual({ ...DEFAULT_CONFIG.hotkeys, toggleHud: 'F3', requestHint: 'Shift+H' });
    expect(config).toMatchObject({
      learningMode: false, learningPreset: 'focused', learningMissedMoveDisplay: 'hover_card',
      learningCriticalGapCp: 150, learningHintLimit: 0, learningAudioVolume: 0.25,
    });
    expect(normalizeConfig({ learningCriticalGapCp: 50, learningHintLimit: 20, learningAudioVolume: 0.5 }))
      .toMatchObject({ learningCriticalGapCp: 50, learningHintLimit: 20, learningAudioVolume: 0.5 });
  });

  it('keeps automation locked even when analysis relaxes spoilers, and honors Legit Mode', () => {
    const learning = { ...DEFAULT_CONFIG, learningMode: true };
    expect(resolveEffectiveMode(DEFAULT_CONFIG, 'playing')).toEqual({
      automationLocked: false, relaxedOnAnalysis: false, maskSolutions: false, learningFeaturesActive: false,
    });
    expect(resolveEffectiveMode(learning, 'analysis')).toEqual({
      automationLocked: true, relaxedOnAnalysis: true, maskSolutions: false, learningFeaturesActive: true,
    });
    expect(resolveEffectiveMode(learning, 'playing')).toMatchObject({ maskSolutions: true, automationLocked: true });
    expect(resolveEffectiveMode({ ...learning, learningAutoRelaxAnalysis: false }, 'analysis'))
      .toMatchObject({ maskSolutions: true, relaxedOnAnalysis: false });
    expect(resolveEffectiveMode({ ...learning, legitMode: true }, 'analysis')).toEqual({
      automationLocked: true, relaxedOnAnalysis: false, maskSolutions: true, learningFeaturesActive: false,
    });
  });

  it('detects all four complete preset settings and reports individual overrides as Custom', () => {
    for (const preset of ['focused', 'board_vision', 'strategic_gm', 'full_coach'] as const) {
      const applied = applyLearningPreset(preset);
      expect(applied).toEqual(LEARNING_PRESETS[preset]);
      expect(applied).not.toBe(LEARNING_PRESETS[preset]);
      expect(detectLearningPreset({ ...DEFAULT_CONFIG, ...applied })).toBe(preset);
    }
    expect(detectLearningPreset(DEFAULT_CONFIG)).toBe('focused');
    expect(detectLearningPreset({ ...DEFAULT_CONFIG, learningClockPacingComplexity: false })).toBe('custom');
    expect(LEARNING_PRESETS.focused).toMatchObject({
      learningTheoreticalEndgame: true, learningStalemateGuard: true, renderThreats: false,
    });
    expect(LEARNING_PRESETS.board_vision).toMatchObject({
      learningControlHeatmap: true, learningDestinationSee: true, learningEndgameGeometry: true,
      renderThreats: true, learningPositionalRadar: false,
    });
    expect(LEARNING_PRESETS.strategic_gm).toMatchObject({
      learningPositionalRadar: true, learningPawnStructureCompass: true, learningOpponentsEyes: true,
      learningControlHeatmap: false, learningAudioCues: false,
    });
    expect(LEARNING_PRESETS.full_coach).toMatchObject({
      learningCoordinateTrainer: true, learningOpponentIntent: true, learningOpponentRhythm: true,
      learningAudioCues: true, learningTimeTiltCoach: true,
    });
  });
});
