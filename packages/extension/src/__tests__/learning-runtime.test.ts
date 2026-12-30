import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyUciMove, DEFAULT_CONFIG, parseFen, STARTING_FEN, toFen,
  type LearningGameSummary, type MoveQualityEvaluation, type PositionRef,
} from '@cratemate/shared';
import { BoardOverlay, type OverlayState } from '../chesscom/overlay-svg';
import type { ChesscomBoardElement } from '../chesscom/board-adapter';
import { ExerciseController } from '../learning/exercises';
import { projectMainRenderPayload, projectUiState } from '../learning/projection';
import { EngineScheduler, type EngineJob, type EngineResult, type EngineRoute } from '../learning/scheduler';
import { LearningSession } from '../learning/session';
import { LEARNING_KEYS, LearningStorage } from '../learning/storage';
import { createInitialSharedState, type BoardStatePayload } from '../ui/messages';

const config = { ...DEFAULT_CONFIG, learningMode: true, bridgeAuthToken: 'secret-auth-token' };
const root: PositionRef = { fen: STARTING_FEN, side: 'w', gameId: 'game', branch: 'live', ply: 0, historyUci: [] };
const baseBoard: BoardStatePayload = {
  fen: STARTING_FEN, turn: 'w', playingAs: 'w', boardMode: 'playing', gameOver: false,
  clocks: null, timeControl: 'rapid', prevFen: null, lastMoveUci: null, plyCount: 0,
  historyUci: [], gameId: root.gameId, boardInstanceId: 'board', eventKind: 'load',
};
const blunder: MoveQualityEvaluation = {
  classification: 'blunder', rawWinProbLoss: 25.54, winProbLoss: 25.5, bestUci: 'e2e4', motif: 'Positional drift',
};
const best: MoveQualityEvaluation = { classification: 'best', rawWinProbLoss: 0, winProbLoss: 0 };
const advance = (previous: BoardStatePayload, move: string, gameOver = false, exactFen?: string): BoardStatePayload => {
  const applied = applyUciMove(parseFen(previous.fen)!, move)!;
  return {
    ...previous, fen: exactFen ?? toFen(applied.board), prevFen: previous.fen, turn: applied.board.turn,
    gameOver, lastMoveUci: move, plyCount: previous.plyCount + 1,
    historyUci: [...previous.historyUci, move], eventKind: 'move',
  };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function mockStorage() {
  const data: Record<string, unknown> = {};
  const area = {
    get: vi.fn(async () => structuredClone(data)),
    set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); }),
  };
  return { storage: new LearningStorage(area), area, data };
}

const job = (key: string, priority: EngineJob['priority'], kind: EngineJob['kind'] = 'analyze'): EngineJob => ({
  key, priority, kind, tabId: 1, fen: STARTING_FEN,
});
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

afterEach(() => vi.unstubAllGlobals());

describe('learning privacy', () => {
  it('redacts token, hidden solution moves, review answers, unrevealed feedback and logs', () => {
    const state = createInitialSharedState(config);
    state.fen = STARTING_FEN;
    state.primaryMove = 'g1f3';
    state.primaryPvs = [{ pv: ['g1f3', 'e7e5'], score: { type: 'cp', value: 20 }, depth: 12, multipv: 1 }];
    state.arenaMove = 'd2d4';
    state.ponderReply = 'c7c5';
    state.logs = [{ level: 'info', ts: 1, message: 'private logging' }];
    const session = new LearningSession(config);
    session.updateBoard(baseBoard);
    const played = session.updateBoard(advance(baseBoard, 'h2h3'))!;
    session.grade(played.key, blunder);
    state.fen = played.fen;
    state.learning = session.state;
    state.learning.activeAttempt = {
      id: 'draft', revision: 0, phase: 'draft', root, draft: { kind: 'confidence' },
      assisted: false, clues: [], createdAt: 0, updatedAt: 0,
    };
    state.learning.activeFeedback = {
      attemptId: 'draft', revision: 0, kind: 'confidence', assisted: false,
      outcome: 'pass', message: 'unrevealed-answer',
    };
    const ui = projectUiState(state);
    expect(ui).toMatchObject({ primaryMove: null, primaryPvs: [], arenaMove: null, ponderReply: null, logs: [] });
    expect(ui.learning.lastPlayerMoveReview?.bestSan).toBe('e4');
    for (const projected of [ui, projectMainRenderPayload(state, true), projectMainRenderPayload(state, false)]) {
      const serialized = JSON.stringify(projected);
      for (const secret of ['secret-auth-token', 'g1f3', 'e7e5', 'unrevealed-answer', 'private logging']) {
        expect(serialized).not.toContain(secret);
      }
    }
    expect(JSON.stringify(projectMainRenderPayload(state, true))).not.toContain('bridgeAuthToken');
    expect(state.primaryPvs[0].pv).toEqual(['g1f3', 'e7e5']);
  });

  it('only projects the requested stored ghost on its source FEN', () => {
    const state = createInitialSharedState(config);
    const session = new LearningSession(config);
    session.updateBoard(baseBoard);
    const played = session.updateBoard(advance(baseBoard, 'h2h3'))!;
    session.grade(played.key, blunder);
    session.updateBoard({ ...baseBoard, eventKind: 'navigation' });
    state.learning = session.state;
    state.fen = STARTING_FEN;
    expect(projectMainRenderPayload(state, true).learningOverlay.missedMoveGhostUci).toBeNull();
    session.preview('e2e4');
    expect(projectMainRenderPayload(state, true).learningOverlay.missedMoveGhostUci).toBeNull();
    session.preview(played.key);
    expect(projectMainRenderPayload(state, true).learningOverlay).toMatchObject({
      missedMoveGhostUci: 'e2e4', missedMoveGhostFen: STARTING_FEN,
    });
    state.fen = played.fen;
    expect(projectMainRenderPayload(state, true).learningOverlay.missedMoveGhostUci).toBeNull();
  });

  it('uses persistent layers and blocks solution arrows even when a primary move is present', () => {
    class Node {
      children: Node[] = [];
      attributes: Record<string, string> = {};
      style: Record<string, string> = {};
      isConnected = true;
      constructor(readonly tag: string) {}
      setAttribute(key: string, value: string) { this.attributes[key] = value; }
      appendChild(node: Node) { this.children.push(node); return node; }
      replaceChildren() { this.children.length = 0; }
    }
    vi.stubGlobal('document', { createElementNS: (_: string, tag: string) => new Node(tag) });
    vi.stubGlobal('window', { getComputedStyle: () => ({ position: 'relative' }) });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const board = new Node('board');
    const overlay = new BoardOverlay();
    overlay.attach(board as unknown as ChesscomBoardElement);
    const state: OverlayState = {
      flipped: false, primaryColor: 'red', arenaColor: 'blue', ponderColor: 'gray', bookColor: 'green',
      multiPvArrows: 3, allowSolutionArrows: false, primaryPvs: [], primaryMove: 'e2e4', arenaMove: 'd2d4',
      ponderReply: 'g1f3', premoveApproved: true, bookCandidates: [{ uci: 'c2c4', probability: 1, weight: 1 }],
      threats: null, threatColors: { pin: 'red', undefended: 'red', underdefended: 'red', mate: 'red' },
      qualityBadge: null,
    };
    const arrows = board.children[0].children.find(group => group.attributes.class === 'cm-layer-arrows');
    overlay.render(state);
    expect(arrows?.children).toHaveLength(0);
    overlay.render({ ...state, allowSolutionArrows: true, multiPvArrows: 0 });
    expect(arrows?.children).toHaveLength(0);
    overlay.render({ ...state, allowSolutionArrows: true });
    expect(arrows?.children).toHaveLength(4);
  });
});

describe('learning session', () => {
  it('correlates repeated FENs and 100 ms replies by ply without replacing the latest badge', () => {
    let time = 0;
    const session = new LearningSession(config, undefined, () => time);
    session.updateBoard(baseBoard);
    const moves = ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3'];
    let board = baseBoard;
    const plies = moves.map((move, index) => {
      time += 100;
      board = advance(board, move, false, index === 3 ? STARTING_FEN : undefined);
      return session.updateBoard(board)!;
    });
    expect(plies[0].fen).toBe(plies[4].fen);
    expect(plies[0].key).not.toBe(plies[4].key);
    expect(plies[1].elapsedMs).toBe(100);
    session.grade(plies[4].key, best);
    session.grade(plies[0].key, blunder, { type: 'cp', value: 100 });
    expect(session.currentQuality?.classification).toBe('best');
    expect(session.state.mistakes[0].ply).toBe(1);
    expect(session.state.lastPlayerMoveReview?.ply).toBe(5);
    expect(session.state.evalHistory[0]).toMatchObject({ ply: 1, scoreLabel: '-1.00' });
    expect(session.updateBoard({ ...board, eventKind: 'flip' })).toBeUndefined();
    expect(session.ledger.size).toBe(5);
  });

  it('finalizes after four personal moves including game over and amends from a late grade', () => {
    const save = vi.fn();
    const session = new LearningSession(config, save);
    session.updateBoard(baseBoard);
    let board = baseBoard;
    for (const move of ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6']) {
      board = advance(board, move);
      session.updateBoard(board);
    }
    const short = new LearningSession(config, save);
    short.updateBoard(baseBoard);
    short.updateBoard(advance(baseBoard, 'e2e4', true));
    expect(save).not.toHaveBeenCalled();
    const finalBoard = advance(board, 'f3g1', true);
    const final = session.updateBoard(finalBoard)!;
    session.updateBoard({ ...finalBoard, eventKind: 'sync' });
    expect(save).toHaveBeenCalledTimes(1);
    session.grade(final.key, best);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toMatchObject({ gradedPlies: 1, accuracy: 100 });
    expect(save.mock.calls[1][0].finishedAt).toBe(save.mock.calls[0][0].finishedAt);
  });

  it('unlocks only successive hints, spends budget once per FEN and step, and resets on a move', () => {
    const session = new LearningSession({ ...config, learningHintLimit: 3 });
    session.updateBoard(baseBoard);
    expect(session.requestHint('e2e4', 3)).toBe(false);
    expect(session.requestHint('e2e4', 1)).toBe(true);
    expect(session.requestHint('e2e4', 1)).toBe(true);
    expect(session.state.hintsUsedThisGame).toBe(1);
    expect(session.requestHint('e2e4', 2)).toBe(true);
    expect(session.state.hintData).not.toHaveProperty('bestUci');
    expect(session.requestHint('e2e4', 3)).toBe(true);
    expect(session.state.hintData).toMatchObject({ step: 3, bestUci: 'e2e4' });
    expect(session.requestHint('e2e4')).toBe(true);
    session.updateBoard(advance(baseBoard, 'e2e4'));
    expect(session.state.hintStep).toBe(0);
    expect(session.requestHint('e7e5')).toBe(false);
  });
});

describe('engine scheduler', () => {
  it('serializes WASM work in priority order and coalesces duplicate jobs', async () => {
    const barrier = deferred<EngineResult>();
    const order: string[] = [];
    const scheduler = new EngineScheduler(async item => {
      order.push(item.key);
      return item.key === 'busy' ? barrier.promise : {};
    });
    scheduler.configure('wasm', [], 1);
    const busy = scheduler.schedule(job('busy', 'optional_probe'));
    await tick();
    const practice = scheduler.schedule(job('practice', 'committed_exercise'));
    const grade = scheduler.schedule(job('grade', 'interrupted_grade'));
    const board = scheduler.schedule(job('board', 'current_board'));
    expect(scheduler.schedule(job('board', 'current_board'))).toBe(board);
    expect(order).toEqual(['busy']);
    barrier.resolve({});
    await Promise.all([busy, practice, grade, board]);
    expect(order).toEqual(['busy', 'board', 'grade', 'practice']);
  });

  it('allows Rust analysis alongside one grade or practice job', async () => {
    const grade = deferred<EngineResult>();
    const current = deferred<EngineResult>();
    const execute = vi.fn(async (item: EngineJob) => {
      if (item.key === 'board') return current.promise;
      if (item.key === 'grade') return grade.promise;
      return {};
    });
    const scheduler = new EngineScheduler(execute);
    scheduler.configure('rust', ['learning_v1', 'grade_v1', 'practice_eval_v1'], 1);
    const a = scheduler.schedule(job('board', 'current_board'));
    const b = scheduler.schedule(job('grade', 'interrupted_grade', 'grade_move'));
    const c = scheduler.schedule(job('exercise', 'committed_exercise', 'practice_eval'));
    await tick();
    expect(execute.mock.calls.map(([item]) => item.key)).toEqual(['board', 'grade']);
    grade.resolve({});
    await c;
    expect(execute.mock.calls[2][0].key).toBe('exercise');
    current.resolve({});
    await Promise.all([a, b]);
  });

  it('uses only analyze on a legacy bridge and discards stale generation and socket results', async () => {
    const barrier = deferred<EngineResult>();
    const execute = vi.fn(async (_job: EngineJob, _route: EngineRoute) => barrier.promise);
    const scheduler = new EngineScheduler(execute);
    scheduler.configure('rust', [], 1);
    const generation = scheduler.nextGeneration();
    const a = scheduler.schedule({ ...job('a', 'current_board'), generation });
    const b = scheduler.schedule(job('b', 'interrupted_grade', 'grade_move'));
    await tick();
    expect(execute.mock.calls[0][1]).toBe('analyze');
    scheduler.nextGeneration();
    expect(await a).toBeUndefined();
    scheduler.configure('rust', ['grade_v1'], 2);
    expect(await b).toBeUndefined();
    barrier.resolve({ evaluation: { bestUci: 'e2e4', source: 'stockfish_native', depth: 9 } });
    await tick();
    expect(scheduler.getCached(STARTING_FEN)).toBeUndefined();
    await scheduler.schedule(job('c', 'interrupted_grade', 'grade_move'));
    expect(execute.mock.calls[1][1]).toBe('grade_move');
  });
});

describe('exercise controller and storage', () => {
  it('pauses a draft on a live move and resumes its frozen position and accumulated clues', async () => {
    const { storage } = mockStorage();
    const controller = new ExerciseController(storage, new EngineScheduler(async () => ({})), undefined, () => 10, () => 'draft');
    const context = { root, tabId: 1, clues: ['evaluation'] };
    await controller.handle({ type: 'START_EXERCISE', kind: 'confidence' }, context);
    await controller.handle({
      type: 'UPDATE_EXERCISE_DRAFT', attemptId: 'draft', revision: 0,
      draft: { kind: 'confidence', band: 'equal', confidence: 75 },
    }, context);
    controller.expose(['threat overlay']);
    await controller.onLiveMove();
    const state = createInitialSharedState(config).learning;
    expect(controller.project(state).activeAttempt).toBeNull();
    expect(storage.practice.attempts.draft).toMatchObject({
      phase: 'paused', root, draft: { band: 'equal' }, assisted: true, clues: ['evaluation', 'threat overlay'],
    });
    await controller.handle({ type: 'RESUME_CHECKPOINT', attemptId: 'draft' }, {
      ...context, root: { ...root, fen: advance(baseBoard, 'e2e4').fen }, clues: [],
    });
    expect(controller.project(state).activeAttempt).toMatchObject({ phase: 'draft', root, assisted: true });
  });

  it('checkpoints a running attempt without applying its late engine feedback', async () => {
    const { storage } = mockStorage();
    const pending = deferred<EngineResult>();
    const scheduler = new EngineScheduler(async () => pending.promise);
    scheduler.configure('wasm', [], 1);
    const controller = new ExerciseController(storage, scheduler, undefined, () => 1, () => 'attempt');
    const context = { root, clues: [], tabId: 1 };
    await controller.handle({ type: 'START_EXERCISE', kind: 'confidence' }, context);
    await controller.handle({
      type: 'UPDATE_EXERCISE_DRAFT', attemptId: 'attempt', revision: 0,
      draft: { kind: 'confidence', band: 'equal', confidence: 50 },
    }, context);
    const committing = controller.handle({ type: 'COMMIT_EXERCISE', attemptId: 'attempt', revision: 1 }, context);
    await tick();
    await controller.onLiveMove();
    pending.resolve({ evaluation: {
      bestUci: 'e2e4', depth: 10, source: 'stockfish_wasm',
      pv1: { multipv: 1, score: { type: 'cp', value: 0 }, depth: 10, pv: ['e2e4'] },
    } });
    await committing;
    expect(storage.practice.attempts.attempt).toMatchObject({ phase: 'paused', root });
    expect(storage.practice.results).toEqual({});
    expect(storage.practice.calibration).toEqual([]);
  });

  it('updates review stages for an independent pass and reschedules a miss in ten minutes', async () => {
    const { storage } = mockStorage();
    let uid = 0;
    const now = 1_000;
    const controller = new ExerciseController(storage, new EngineScheduler(async () => ({})), undefined, () => now, () => String(++uid));
    const context = { root, tabId: 1, clues: [] };
    await controller.handle({ type: 'SAVE_REPERTOIRE_LINE', side: 'w', moves: ['e2e4'], originFen: root.fen }, context);
    const run = async (id: string, move: string, cardId?: string) => {
      await controller.handle({ type: 'START_EXERCISE', kind: 'recall', cardId }, context);
      await controller.handle({ type: 'UPDATE_EXERCISE_DRAFT', attemptId: id, revision: 0,
        draft: { kind: 'recall', repertoireId: 'w', node: '', line: [move] } }, context);
      await controller.handle({ type: 'COMMIT_EXERCISE', attemptId: id, revision: 1 }, context);
    };
    await run('2', 'e2e4');
    const [card] = Object.values(storage.practice.reviewCards);
    expect(card).toMatchObject({ stage: 1, dueAt: now + 86_400_000 });
    await run('3', 'd2d4', card.id);
    expect(storage.practice.reviewCards[card.id]).toMatchObject({ stage: 0, dueAt: now + 600_000 });
  });

  it('serializes writes and preserves checkpoints and repertoire across quota errors and scoped clear', async () => {
    const { storage, area, data } = mockStorage();
    const barrier = deferred<void>();
    area.set.mockImplementationOnce(() => barrier.promise);
    const first = storage.updatePractice(practice => ({
      ...practice,
      attempts: { draft: {
        id: 'draft', revision: 0, root, phase: 'paused', draft: { kind: 'confidence' },
        clues: [], assisted: false, createdAt: 0, updatedAt: 0,
      } },
    }));
    const second = storage.updateRepertoire(repertoire => ({
      ...repertoire, lines: { line: { id: 'line', repertoireId: 'w', side: 'w', originFen: root.fen, moves: ['e2e4'], createdAt: 0 } },
    }));
    await tick();
    expect(area.set).toHaveBeenCalledTimes(1);
    barrier.resolve();
    await Promise.all([first, second]);
    area.set.mockRejectedValueOnce(new Error('Quota exceeded'));
    await storage.updatePractice(practice => practice);
    expect(storage.storageError).toContain('Quota exceeded');
    expect(storage.practice.attempts.draft.phase).toBe('paused');
    const summary: LearningGameSummary = {
      gameId: root.gameId, side: 'w', finishedAt: 0, accuracyVersion: 1, accuracy: 95, gradedPlies: 4,
      motifCounts: {}, qualityCounts: {}, whiteEvalSparkline: [],
    };
    await storage.saveGame(summary);
    await storage.clear('history');
    expect(data[LEARNING_KEYS.history]).toEqual([]);
    expect(storage.repertoire.lines.line.moves).toEqual(['e2e4']);
    expect(storage.practice.attempts.draft.phase).toBe('paused');
    expect(storage.storageError).toContain('Quota exceeded');
    await storage.updatePractice(practice => practice);
    expect(storage.storageError).toBeNull();
  });
});
