import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  abortActiveMoves,
  buildBezierPath,
  cancelQueuedPremove,
  cancelExtensionPremove,
  computeHumanDelayMs,
  dispatchHumanizedMove,
  dispatchPremove,
} from '../chesscom/pointer-driver';
import { computeSearchMovetimeMs } from '../chesscom/search-timing';
import { BoardWatcher, getBoardElement, readBoardSnapshot, type ChesscomBoardElement } from '../chesscom/board-adapter';
import { pickLocalCccp } from '../chesscom/local-strategies';

describe('pointer-driver', () => {
  it('generates bounded cubic Bezier path matching start and end points', () => {
    const from = { x: 100, y: 500 };
    const to = { x: 300, y: 300 };
    const path = buildBezierPath(from, to, 10, () => 0.5);
    expect(path.length).toBe(11);
    expect(path[0]).toEqual(from);
    expect(path[path.length - 1].x).toBeCloseTo(to.x, 5);
    expect(path[path.length - 1].y).toBeCloseTo(to.y, 5);
  });

  it('samples right-skewed lognormal delays and respects ply 12 opening boundary and complexity scaling', () => {
    const baseCfg = {
      autoMoveMinMs: 400,
      autoMoveMaxMs: 1800,
      autoMoveOpeningSpeedup: true,
      autoMoveComplexityScaling: true,
    };
    // rng() === 1 -> u1 = 1 -> z = 0 -> norm = exp(-1.2)
    const expectedBase = 400 + (1800 - 400) * Math.exp(-1.2);
    const mid = computeHumanDelayMs(baseCfg, { plyCount: 12, legalMoveCount: 20, rng: () => 1 });
    expect(mid).toBe(Math.round(expectedBase));

    // Extreme low/high Box-Muller samples remain clamped to [min, max]
    let seq = [1e-6, 0.5]; // z < 0 -> near 0
    const low = computeHumanDelayMs(baseCfg, { plyCount: 20, legalMoveCount: 20, rng: () => seq.shift() ?? 0.5 });
    expect(low).toBeGreaterThanOrEqual(400);
    expect(low).toBeLessThanOrEqual(1800);

    seq = [1e-6, 0]; // z > 0 large -> exp(-1.2 + 0.65 * z) > 1 -> clamped to 1
    const high = computeHumanDelayMs(baseCfg, { plyCount: 20, legalMoveCount: 20, rng: () => seq.shift() ?? 0 });
    expect(high).toBe(1800);

    // Opening speedup applies through ply 11 and stops at ply 12
    const ply11 = computeHumanDelayMs(baseCfg, { plyCount: 11, legalMoveCount: 20, rng: () => 1 });
    const ply12 = computeHumanDelayMs(baseCfg, { plyCount: 12, legalMoveCount: 20, rng: () => 1 });
    expect(ply11).toBe(Math.round(expectedBase * 0.4));
    expect(ply12).toBe(Math.round(expectedBase));
    expect(ply11).toBeLessThan(ply12);

    // Complexity scaling: <= 3 faster, > 35 slower
    const forced = computeHumanDelayMs(baseCfg, { plyCount: 20, legalMoveCount: 3, rng: () => 1 });
    const complex = computeHumanDelayMs(baseCfg, { plyCount: 20, legalMoveCount: 36, rng: () => 1 });
    expect(forced).toBe(Math.round(expectedBase * 0.45));
    expect(complex).toBe(Math.round(expectedBase * 1.2));
    expect(forced).toBeLessThan(mid);
    expect(complex).toBeGreaterThan(mid);
  });
});

describe('computeSearchMovetimeMs', () => {
  const baseCfg = {
    autoMove: true,
    autoMoveMaxMs: 1800,
    autoMoveOpeningSpeedup: true,
    autoMoveComplexityScaling: true,
  };

  it('keeps full profile movetime unchanged when automove is off', () => {
    expect(
      computeSearchMovetimeMs(
        { ...baseCfg, autoMove: false },
        1400,
        { plyCount: 2, legalMoveCount: 1 },
      ),
    ).toBe(1400);
  });

  it('caps movetime to 70% of autoMoveMaxMs or 150ms in instant mode', () => {
    expect(
      computeSearchMovetimeMs(baseCfg, 1400, { plyCount: 20, legalMoveCount: 20 }),
    ).toBe(1260);
    expect(
      computeSearchMovetimeMs({ ...baseCfg, autoMoveMaxMs: 700 }, 650, { plyCount: 20, legalMoveCount: 20 }),
    ).toBe(490);
    expect(
      computeSearchMovetimeMs({ ...baseCfg, autoMoveMaxMs: 0 }, 650, { plyCount: 20, legalMoveCount: 20 }),
    ).toBe(150);
  });

  it('applies opening speedup (< 12 ply) and complexity scaling (<= 3 legal moves) with 100ms floor', () => {
    expect(
      computeSearchMovetimeMs(baseCfg, 1400, { plyCount: 11, legalMoveCount: 20 }),
    ).toBe(250);
    expect(
      computeSearchMovetimeMs(baseCfg, 1400, { plyCount: 12, legalMoveCount: 20 }),
    ).toBe(1260);
    expect(
      computeSearchMovetimeMs({ ...baseCfg, autoMoveMaxMs: 700 }, 650, { plyCount: 11, legalMoveCount: 20 }),
    ).toBe(172);
    expect(
      computeSearchMovetimeMs({ ...baseCfg, autoMoveMaxMs: 700 }, 650, { plyCount: 20, legalMoveCount: 3 }),
    ).toBe(221);
    expect(
      computeSearchMovetimeMs({ ...baseCfg, autoMoveMaxMs: 0 }, 650, { plyCount: 4, legalMoveCount: 2 }),
    ).toBe(100);
  });
});

class TestPointerEvent {
  constructor(readonly type: string, readonly init: PointerEventInit) {}
}

const initialFen = 'position w - - 0 1';

function setupBoard() {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  vi.stubGlobal('MouseEvent', TestPointerEvent);
  vi.stubGlobal('window', { location: { pathname: '/game/live' } });
  const game = {
    getFEN: vi.fn(() => initialFen),
    getOptions: vi.fn(() => ({ flipped: false })),
    getPlayingAs: () => 2,
    isDragging: vi.fn(() => false),
    isAnimating: vi.fn(() => false),
    timeControl: { get: () => ({ baseTime: 60000, increment: 1000 }) },
    times: { get: vi.fn(() => [550, 540, 520]) },
    premoves: { cancel: vi.fn(), getQueue: vi.fn((): unknown[] => []) },
  };
  const dispatch = vi.fn((_event: TestPointerEvent) => true);
  const board = {
    game,
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 800 }),
    dispatchEvent: dispatch,
  } as unknown as ChesscomBoardElement;
  const elements = new Map<string, unknown>();
  const boards = [board];
  vi.stubGlobal('document', {
    querySelectorAll: () => boards,
    querySelector: (selector: string) => elements.get(selector) ?? null,
  });
  return { board, game, elements, boards, dispatch };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('board input', () => {
  it('selects the visible promotion piece using pointer events at its center', async () => {
    const { game, elements } = setupBoard();
    const click = vi.fn();
    const dispatchEvent = vi.fn((event: TestPointerEvent) => {
      if (event.type === 'pointerup') game.getFEN.mockReturnValue('promoted');
    });
    elements.set('.promotion-window.promotion-window--visible .promotion-piece.wq', {
      click, dispatchEvent,
      getBoundingClientRect: () => ({ left: 10, top: 30, width: 50, height: 60 }),
    });
    const moved = dispatchHumanizedMove('a7a8q', true);
    await vi.runAllTimersAsync();
    expect(await moved).toBe(true);
    expect(click).not.toHaveBeenCalled();
    expect(dispatchEvent.mock.calls.map(([event]) => event.type)).toEqual(['pointerdown', 'pointerup']);
    for (const [event] of dispatchEvent.mock.calls) {
      expect(event).toBeInstanceOf(TestPointerEvent);
      expect(event.init).toMatchObject({ clientX: 35, clientY: 60 });
    }
  });

  it.each([true, false])('retries a failed drag with exactly two taps (accepted %s)', async (accepted) => {
    const { game, dispatch } = setupBoard();
    let releases = 0;
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup' && ++releases === 3 && accepted) game.getFEN.mockReturnValue('moved');
      return true;
    });
    const moved = dispatchHumanizedMove('e2e4', true);
    await vi.runAllTimersAsync();
    expect(await moved).toBe(accepted);
    const events = dispatch.mock.calls.map(([event]) => event);
    expect(events.map((e) => e.type)).toEqual([
      'pointerdown', 'pointermove', 'pointerup', 'pointerdown', 'pointerup', 'pointerdown', 'pointerup',
    ]);
    expect(events.slice(3).map((e) => e.init.clientY)).toEqual([
      events[0].init.clientY, events[0].init.clientY, events[2].init.clientY, events[2].init.clientY,
    ]);
  });

  it('skips promotion polling when the drag already promoted automatically', async () => {
    const { game, dispatch } = setupBoard();
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup') game.getFEN.mockReturnValue('promoted');
      return true;
    });
    const moved = dispatchHumanizedMove('e7e8q', true);
    await vi.advanceTimersByTimeAsync(55);
    expect(vi.getTimerCount()).toBe(0);
    expect(await moved).toBe(true);
  });

  it('aborts while dragging', async () => {
    const { game, dispatch } = setupBoard();
    game.isDragging.mockReturnValue(true);
    expect(await dispatchHumanizedMove('e2e4')).toBe(false);
    expect(await dispatchPremove('e2e4')).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('waits for animation and maps king-side castling to the legal rook square', async () => {
    const { game, dispatch } = setupBoard();
    game.isAnimating.mockReturnValueOnce(true);
    Object.assign(game, { getLegalMoves: () => [{ from: 'e1', to: 'h1', piece: 'k' }] });
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup') game.getFEN.mockReturnValue('castled');
      return true;
    });
    const moved = dispatchHumanizedMove('e1g1', true);
    expect(dispatch).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await moved).toBe(true);
    expect(dispatch.mock.calls[2][0].init.clientX).toBeGreaterThan(700);
  });

  it('stops a gesture when its generation is aborted', async () => {
    const { dispatch } = setupBoard();
    const result = dispatchHumanizedMove('e2e4', true);
    expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual(['pointerdown']);
    abortActiveMoves();
    await vi.runAllTimersAsync();
    expect(await result).toBe(false);
    expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual(['pointerdown']);
  });

  it('does not cancel user-owned premoves', () => {
    const { game, dispatch } = setupBoard();
    game.premoves.getQueue.mockReturnValue(['user']);
    cancelQueuedPremove();
    expect(game.premoves.cancel).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rejects stale positions and preserves user-owned queues', async () => {
    const { game, dispatch } = setupBoard();
    game.premoves.getQueue.mockReturnValue(['user']);
    expect(await dispatchPremove('e7e5', 'stale')).toBe(false);
    expect(await dispatchPremove('e7e5', initialFen)).toBe(false);
    expect(game.premoves.cancel).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('cancels a premove placed by the extension', async () => {
    const { game, dispatch } = setupBoard();
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup') game.premoves.getQueue.mockReturnValue(['queued']);
      return true;
    });
    const pending = dispatchPremove('e7e5', initialFen);
    await vi.runAllTimersAsync();
    expect(await pending).toBe(true);
    cancelExtensionPremove();
    expect(game.premoves.cancel).toHaveBeenCalledOnce();
  });

  it('waits for animation before dispatching a premove', async () => {
    const { game, dispatch } = setupBoard();
    game.isAnimating.mockReturnValueOnce(true).mockReturnValueOnce(true);
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup') game.premoves.getQueue.mockReturnValue(['queued']);
      return true;
    });
    const queued = dispatchPremove('e7e5', initialFen);
    expect(dispatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    expect(dispatch).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await queued).toBe(true);
    expect(dispatch.mock.calls.map(([event]) => event.type)).toEqual(['pointerdown', 'pointermove', 'pointerup']);
  });

  it.each([true, false])('retries a failed premove drag with two taps (accepted %s)', async (accepted) => {
    const { game, dispatch } = setupBoard();
    let releases = 0;
    dispatch.mockImplementation(({ type }) => {
      if (type === 'pointerup' && ++releases === 3 && accepted) {
        game.premoves.getQueue.mockReturnValue(['queued']);
      }
      return true;
    });
    const queued = dispatchPremove('e7e5', initialFen);
    await vi.runAllTimersAsync();
    expect(await queued).toBe(accepted);
    const events = dispatch.mock.calls.map(([event]) => event);
    expect(events.map((e) => e.type)).toEqual([
      'pointerdown', 'pointermove', 'pointerup', 'pointerdown', 'pointerup', 'pointerdown', 'pointerup',
    ]);
    expect(events.slice(3).map((e) => e.init.clientY)).toEqual([
      events[0].init.clientY, events[0].init.clientY, events[2].init.clientY, events[2].init.clientY,
    ]);
  });
});

describe('board adapter', () => {
  it('prefers the largest connected board with a game', () => {
    const { boards, board } = setupBoard();
    boards.unshift({ ...board, isConnected: false }, { ...board, game: undefined }, {
      ...board, getBoundingClientRect: () => ({ width: 0, height: 0 } as DOMRect),
    });
    expect(getBoardElement()).toBe(board);
  });

  it('does not carry previous positions across a reset or a board switch', () => {
    const { board, game, boards } = setupBoard();
    const listeners = new Map<string, () => void>();
    Object.assign(game, {
      on: (name: string, cb: () => void) => listeners.set(name, cb),
      off: (name: string) => listeners.delete(name),
    });
    let observeChange: () => void;
    vi.stubGlobal('MutationObserver', class {
      constructor(cb: () => void) { observeChange = cb; }
      observe() {}
      disconnect() {}
    });
    Object.assign(window, { setInterval, clearInterval });
    const previous: Array<string | null> = [];
    const watcher = new BoardWatcher((_, prev) => previous.push(prev));
    watcher.start();
    game.getFEN.mockReturnValue('next b - - 0 1');
    listeners.get('Move')!();
    game.getFEN.mockReturnValue(initialFen);
    listeners.get('ResetGame')!();
    game.getFEN.mockReturnValue('next b - - 0 1');
    boards[0] = { ...board };
    observeChange!();
    watcher.stop();
    expect(previous).toEqual([null, initialFen, null, null]);
    expect(listeners.size).toBe(0);
  });

  it('identifies flips, moves, navigation and resets without confusing board identities', () => {
    const { board, game } = setupBoard();
    const listeners = new Map<string, () => void>();
    let line: Array<{ from: string; to: string }> = [];
    let flipped = false;
    Object.assign(game, {
      on: (name: string, cb: () => void) => listeners.set(name, cb),
      off: (name: string) => listeners.delete(name),
      getOptions: () => ({ flipped }),
      getCurrentFullLine: () => line,
    });
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
    Object.assign(window, { setInterval, clearInterval });
    const snapshots: NonNullable<ReturnType<typeof readBoardSnapshot>>[] = [];
    const watcher = new BoardWatcher(snap => snapshots.push(snap));
    watcher.start();
    flipped = true;
    listeners.get('UpdateOptions')!();
    line = [{ from: 'e2', to: 'e4' }];
    listeners.get('Move')!();
    line = [];
    listeners.get('Undo')!();
    listeners.get('ResetGame')!();
    watcher.stop();
    expect(snapshots.map(s => s.eventKind)).toEqual(['load', 'flip', 'move', 'navigation', 'reset']);
    expect(snapshots[0].gameId).toBe(snapshots[1].gameId);
    expect(snapshots[4].gameId).not.toBe(snapshots[0].gameId);
    expect(snapshots[0].boardInstanceId).toBe(readBoardSnapshot(board)?.boardInstanceId);
    expect(snapshots[2].historyFingerprint).not.toBe(snapshots[3].historyFingerprint);
  });

  it('uses color clocks ahead of perspective and reads the current line and previous position', () => {
    const { board, game, elements } = setupBoard();
    game.getOptions.mockReturnValue({ flipped: true });
    Object.assign(game, {
      getMode: () => ({ name: 'observing' }),
      isGameOver: () => true,
      getLastMove: () => ({ from: 'a7', to: 'a8', promotion: 'n', beforeFen: 'prior', ply: 15 }),
      getCurrentFullLine: () => [{}, { from: 'e2', to: 'e4' }, { from: 'a7', to: 'a8', promotion: 'n' }],
    });
    elements.set('.clock-white .clock-time-monospace', { textContent: '0:12.5' });
    elements.set('.clock-black .clock-time-monospace', { textContent: '0:20' });
    elements.set('.clock-bottom .clock-time-monospace', { textContent: '0:30' });
    elements.set('.clock-top .clock-time-monospace', { textContent: '0:45' });
    expect(readBoardSnapshot(board)).toMatchObject({
      boardMode: 'observing', gameOver: true, prevFen: 'prior', plyCount: 15,
      historyUci: ['e2e4', 'a7a8n'], lastMoveUci: 'a7a8n',
      clocks: { wtime_ms: 12500, btime_ms: 20000 },
    });
  });

  it('uses orientation alone for positional clocks when Black flips to White’s view', () => {
    const { board, elements } = setupBoard();
    elements.set('.clock-bottom .clock-time-monospace', { textContent: '0:30' });
    elements.set('.clock-top .clock-time-monospace', { textContent: '0:45' });
    expect(readBoardSnapshot(board)?.clocks).toMatchObject({ wtime_ms: 30000, btime_ms: 45000 });
  });

  it('reads the last deciseconds per color and defaults a missing clock to base time', () => {
    const { board, game } = setupBoard();
    expect(readBoardSnapshot(board)?.clocks).toMatchObject({ wtime_ms: 52000, btime_ms: 54000 });
    game.times.get.mockReturnValue([450]);
    expect(readBoardSnapshot(board)?.clocks).toMatchObject({ wtime_ms: 45000, btime_ms: 60000 });
  });

  it('returns null clocks when untimed bot games report undefined entries in times.get()', () => {
    const { board, game } = setupBoard();
    Object.assign(game, { timeControl: { get: () => null } });
    game.times.get.mockReturnValue([undefined, undefined] as unknown as number[]);
    expect(readBoardSnapshot(board)?.clocks).toBeNull();
  });
});

describe('local CCCP bugfix', () => {
  it('prefers pawn capturing queen over queen capturing queen', () => {
    const mv = pickLocalCccp([
      { from: 'd3', to: 'd5', san: 'Qxd5', piece: 'q', captured: 'q', color: 1 },
      { from: 'c4', to: 'd5', san: 'cxd5', piece: 'p', captured: 'q', color: 1 },
    ]);
    expect(mv).toBe('c4d5');
  });
});
