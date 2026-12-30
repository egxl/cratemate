import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoQueue, findAutoQueueTarget } from '../chesscom/autoqueue';
import { forceBotDraw, forceBotScholarsMate } from '../chesscom/exploits';
import { parsePuzzlePayload } from '../chesscom/network-hook';
import { findMatchingPuzzle, findNextPuzzleButton, PuzzleSolver } from '../chesscom/puzzles';
import * as pointerDriver from '../chesscom/pointer-driver';

const modalSelector = '[data-cy="game-over-modal-new-game-button"]';
const modalButtonSelector = '[class*="game-over"] button';

function mockControl(
  textContent: string,
  { classNames = '', disabled = false, rendered = true, visibility = 'visible' } = {},
) {
  return {
    textContent,
    classList: { contains: (className: string) => classNames.split(' ').includes(className) },
    matches: (selector: string) => selector.includes(':disabled') && disabled,
    getClientRects: () => (rendered ? [{}] : []),
    ownerDocument: { defaultView: { getComputedStyle: () => ({ visibility }) } },
    click: vi.fn(),
  };
}

function mockDocument(controls: Record<string, ReturnType<typeof mockControl>[]>) {
  return {
    querySelectorAll: vi.fn((selector: string) => controls[selector] ?? []),
  } as unknown as Document;
}

function mockStatusDocument(targets: ReturnType<typeof mockControl>[]) {
  let attached: any = null;
  const makeElement = () => ({ dataset: {}, className: '', textContent: '', addEventListener: vi.fn(), append: vi.fn(), attachShadow: () => ({ append: vi.fn() }), remove: () => { attached = null; } });
  return {
    get attached() { return attached; },
    body: { append: (el: any) => { attached = el; } },
    createElement: makeElement,
    querySelector: () => attached,
    querySelectorAll: (selector: string) => selector === modalSelector ? targets : [],
  } as unknown as Document & { attached: HTMLElement | null };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('findAutoQueueTarget', () => {
  it('selects only a visible New time-control button in the game-over modal', () => {
    const modal = mockControl('New 10 min');
    const doc = mockDocument({
      [modalSelector]: [mockControl('New 5 min', { rendered: false }), modal],
    });
    expect(findAutoQueueTarget(doc)).toBe(modal);
  });

  it('ignores generic play buttons and disabled time-control buttons', () => {
    const doc = mockDocument({
      [modalSelector]: [mockControl('New 10 min', { disabled: true }), mockControl('Play Again')],
      [modalButtonSelector]: [mockControl('Start Game'), mockControl('Rematch'), mockControl('Game Review')],
    });
    expect(findAutoQueueTarget(doc)).toBeNull();
  });

  it('accepts secondary game-over time-control buttons without data-cy and sub-minute formats', () => {
    const secondary = mockControl('New 3 min', {
      classNames: 'cc-button-component_8e553c1 cc-button-secondary_8e553c1 cc-button-large_8e553c1',
    });
    const doc = mockDocument({
      [modalButtonSelector]: [mockControl(''), mockControl('Rematch'), secondary],
    });
    expect(findAutoQueueTarget(doc)).toBe(secondary);

    const increment = mockControl('New 3 | 2');
    expect(findAutoQueueTarget(mockDocument({ [modalSelector]: [increment] }))).toBe(increment);

    const bullet = mockControl('New 30 sec');
    expect(findAutoQueueTarget(mockDocument({ [modalButtonSelector]: [bullet] }))).toBe(bullet);
  });
});

describe('AutoQueue scheduling', () => {
  it('shows a cancellable countdown and clicks the modal button once after the configured delay', () => {
    vi.useFakeTimers();
    const target = mockControl('New 10 min');
    vi.stubGlobal('window', { location: { pathname: '/game/live/123' }, setTimeout, clearTimeout, setInterval, clearInterval });
    const doc = mockStatusDocument([target]);
    vi.stubGlobal('document', doc);
    const queue = new AutoQueue();
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'playing', 3, false, false);
    expect(doc.attached).not.toBeNull();
    vi.advanceTimersByTime(3000);
    expect(target.click).toHaveBeenCalledTimes(1);
    queue.update(true, true, 'playing', 3, false, false);
    expect(target.click).toHaveBeenCalledTimes(1);
  });

  it('queues when a played live game transitions to observing on game over', () => {
    vi.useFakeTimers();
    const target = mockControl('New 3 min');
    vi.stubGlobal('window', { location: { pathname: '/game/191139165212' }, setTimeout, clearTimeout, setInterval, clearInterval });
    const doc = mockStatusDocument([target]);
    vi.stubGlobal('document', doc);
    const queue = new AutoQueue();
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'observing', 3, false, false);
    expect(doc.attached).not.toBeNull();
    vi.advanceTimersByTime(1500);
    queue.update(true, true, 'observing', 3, false, false);
    vi.advanceTimersByTime(1500);
    expect(target.click).toHaveBeenCalledTimes(1);
  });

  it('retries briefly when delay is 0 and the game-over modal mounts after game over', () => {
    vi.useFakeTimers();
    const target = mockControl('New 3 min');
    const targets: ReturnType<typeof mockControl>[] = [];
    vi.stubGlobal('window', { location: { pathname: '/game/191139165212' }, setTimeout, clearTimeout, setInterval, clearInterval });
    const doc = mockStatusDocument(targets);
    vi.stubGlobal('document', doc);
    const queue = new AutoQueue();
    queue.update(true, false, 'playing', 0, false, false);
    queue.update(true, true, 'observing', 0, false, false);
    vi.advanceTimersByTime(200);
    expect(target.click).not.toHaveBeenCalled();
    targets.push(target);
    vi.advanceTimersByTime(200);
    expect(target.click).toHaveBeenCalledTimes(1);
  });

  it('stops on navigation and does not click when the button appears after the deadline', () => {
    vi.useFakeTimers();
    const location = { pathname: '/game/live/123' };
    vi.stubGlobal('window', { location, setTimeout, clearTimeout, setInterval, clearInterval });
    const target = mockControl('New 5 min');
    const targets = [target];
    const doc = mockStatusDocument(targets);
    vi.stubGlobal('document', doc);
    const queue = new AutoQueue();
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'playing', 3, false, false);
    location.pathname = '/game/live/456';
    vi.advanceTimersByTime(3000);
    expect(doc.attached).toBeNull();
    targets.pop();
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'playing', 3, false, false);
    vi.advanceTimersByTime(3000);
    expect(doc.attached).not.toBeNull();
    targets.push(target);
    queue.update(true, true, 'playing', 3, false, false);
    vi.advanceTimersByTime(4000);
    expect(target.click).not.toHaveBeenCalled();
  });

  it('does not queue spectated, already-finished, puzzle, legit mode, or panic-cancelled games', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { location: { pathname: '/game/123' }, setTimeout, clearTimeout, setInterval, clearInterval });
    const doc = mockStatusDocument([]);
    vi.stubGlobal('document', doc);
    const queue = new AutoQueue();
    // Spectating a live game that finishes must not queue.
    queue.update(true, false, 'observing', 3, false, false);
    queue.update(true, true, 'observing', 3, false, false);
    expect(doc.attached).toBeNull();
    // Opening an already-finished game must not queue.
    queue.update(true, true, 'observing', 3, false, false);
    expect(doc.attached).toBeNull();
    // Passive-observing must not queue.
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'passive-observing', 3, false, false);
    expect(doc.attached).toBeNull();
    // Puzzle mode must not queue.
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'playing', 3, true, false);
    expect(doc.attached).toBeNull();
    // Legit mode must not queue.
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'playing', 3, false, true);
    expect(doc.attached).toBeNull();
    // Panic / user cancel must stop the countdown.
    queue.update(true, false, 'playing', 3, false, false);
    queue.update(true, true, 'observing', 3, false, false);
    queue.cancel();
    vi.advanceTimersByTime(4000);
    expect(doc.attached).toBeNull();
  });
});


describe('parsePuzzlePayload', () => {
  it('parses live api.chess.com GetNextRated payload and preserves apiOrigin', () => {
    const parsed = parsePuzzlePayload(
      '/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated',
      {
        userPuzzle: {
          puzzle: {
            legacyPuzzleId: '2752335',
            pgn: '[FEN "6k1/6pp/8/8/8/8/8/5R1K b - - 0 1"]\n\n1... Kh8 2. Rf8# 1-0',
            moves: [
              { move: { from: 'SQUARE_G8', to: 'SQUARE_H8' } },
              { move: { from: 'SQUARE_F1', to: 'SQUARE_F8' } },
            ],
          },
        },
      },
      'https://api.chess.com',
    );

    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe('2752335');
    expect(parsed[0].fen).toBe('6k1/6pp/8/8/8/8/8/5R1K b - - 0 1');
    expect(parsed[0].apiOrigin).toBe('https://api.chess.com');
    expect(parsed[0].moves).toEqual([
      { from: 'g8', to: 'h8', promotion: null, drop: null },
      { from: 'f1', to: 'f8', promotion: null, drop: null },
    ]);
  });

  it('falls back to fen4 when pgn lacks a FEN header', () => {
    const parsed = parsePuzzlePayload(
      '/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated',
      {
        userPuzzle: {
          puzzle: {
            legacyPuzzleId: '42',
            fen4: '6k1/6pp/8/8/8/8/8/5R1K b - -',
            moves: [{ move: { from: 'SQUARE_G8', to: 'SQUARE_H8' } }],
          },
        },
      },
      'https://api.chess.com',
    );
    expect(parsed[0].fen).toBe('6k1/6pp/8/8/8/8/8/5R1K b - - 0 1');
  });
});

describe('PuzzleSolver & Next button selection', () => {
  it('matches post-setup-move board via getHeaders().FEN and plays moves[ply]', async () => {
    const dispatchSpy = vi.spyOn(pointerDriver, 'dispatchHumanizedMove').mockResolvedValue(true);
    const board = {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 500, height: 500 }),
      game: {
        getFEN: () => '7k/6pp/8/8/8/8/8/5R1K w - - 1 2',
        getHeaders: () => ({ FEN: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1' }),
        getLastMove: () => ({ from: 'g8', to: 'h8', beforeFen: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1', ply: 1 }),
        getPlayingAs: () => 1,
        isAnimating: () => false,
        isDragging: () => false,
      },
    };
    vi.stubGlobal('window', { location: { pathname: '/puzzles/rated' } });
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => (sel === 'wc-chess-board' ? [board] : []),
      querySelector: () => null,
    });

    const solver = new PuzzleSolver();
    solver.buffer([
      {
        id: '2752335',
        fen: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1',
        moves: [
          { from: 'g8', to: 'h8', promotion: null, drop: null },
          { from: 'f1', to: 'f8', promotion: null, drop: null },
        ],
        apiOrigin: 'https://api.chess.com',
      },
    ]);

    await solver.tick(true);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledWith('f1f8', false);
    dispatchSpy.mockRestore();
  });

  it('skips puzzle move while board is animating', async () => {
    const dispatchSpy = vi.spyOn(pointerDriver, 'dispatchHumanizedMove').mockResolvedValue(true);
    const board = {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 500, height: 500 }),
      game: {
        getFEN: () => '7k/6pp/8/8/8/8/8/5R1K w - - 1 2',
        getHeaders: () => ({ FEN: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1' }),
        getLastMove: () => ({ from: 'g8', to: 'h8', ply: 1 }),
        getPlayingAs: () => 1,
        isAnimating: () => true,
        isDragging: () => false,
      },
    };
    vi.stubGlobal('window', { location: { pathname: '/puzzles/rated' } });
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => (sel === 'wc-chess-board' ? [board] : []),
      querySelector: () => null,
    });

    const solver = new PuzzleSolver();
    solver.buffer([
      {
        id: '2752335',
        fen: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1',
        moves: [
          { from: 'g8', to: 'h8', promotion: null, drop: null },
          { from: 'f1', to: 'f8', promotion: null, drop: null },
        ],
      },
    ]);
    await solver.tick(true);
    expect(dispatchSpy).not.toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  it('finds hashed cc-button-primary Next button while ignoring Flip Board and Next Move', () => {
    const makeBtn = (opts: {
      text?: string;
      aria?: string;
      cls?: string;
      disabled?: boolean;
      hasArrow?: boolean;
    }) => ({
      textContent: opts.text ?? '',
      classList: { contains: (c: string) => (opts.cls ?? '').split(' ').includes(c) },
      matches: (s: string) => s.includes(':disabled') && Boolean(opts.disabled),
      getAttribute: (attr: string) => (attr === 'aria-label' ? opts.aria ?? null : null),
      querySelector: () => (opts.hasArrow ? {} : null),
      getClientRects: () => [{}],
      ownerDocument: { defaultView: { getComputedStyle: () => ({ visibility: 'visible' }) } },
    });

    const flipBtn = makeBtn({ cls: 'board-layout-icon repeat', aria: 'Flip Board', hasArrow: true });
    const nextMoveStepper = makeBtn({ cls: 'cc-button-primary_08ae8e4', aria: 'Next Move', hasArrow: true });
    const solveLanding = makeBtn({ cls: 'cc-button-primary_08ae8e4', text: 'Solve Puzzles' });
    const nextPuzzleBtn = makeBtn({ cls: 'cc-button-primary_08ae8e4', text: 'Next' });

    const doc = {
      querySelectorAll: (sel: string) =>
        sel.includes('cc-button-primary') ? [flipBtn, nextMoveStepper, solveLanding, nextPuzzleBtn] : [],
    } as unknown as Document;

    expect(findNextPuzzleButton(doc)).toBe(nextPuzzleBtn);
    expect(
      findMatchingPuzzle(
        [{ id: '1', fen: '6k1/6pp/8/8/8/8/8/5R1K b - - 0 1', moves: [] }],
        ['6k1/6pp/8/8/8/8/8/5R1K w - - 0 1'],
      )?.id,
    ).toBe('1');
  });
});

describe('bot exploits', () => {
  it('dispatches explicit from/to Scholar mate moves and reports ok when gameOver', () => {
    const move = vi.fn().mockReturnValue(true);
    let movesPlayed = 0;
    const board = {
      isConnected: true,
      getBoundingClientRect: () => ({ width: 500, height: 500 }),
      game: {
        getFEN: () =>
          movesPlayed === 0
            ? 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
            : 'r1bqkbnr/pppp1Qpp/2n5/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4',
        move: (arg: unknown) => {
          movesPlayed += 1;
          return move(arg);
        },
        isGameOver: () => movesPlayed >= 7,
        agreeDraw: vi.fn(),
      },
    };
    vi.stubGlobal('window', { location: { pathname: '/play/computer' } });
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => (sel === 'wc-chess-board' ? [board] : []),
    });

    const mateRes = forceBotScholarsMate();
    expect(mateRes.ok).toBe(true);
    expect(move).toHaveBeenCalledTimes(7);
    expect(move).toHaveBeenNthCalledWith(1, { from: 'e2', to: 'e4', animate: false, userGenerated: true });
    expect(move).toHaveBeenNthCalledWith(7, { from: 'f3', to: 'f7', animate: false, userGenerated: true });

    const drawRes = forceBotDraw();
    expect(drawRes.ok).toBe(true);
    expect(board.game.agreeDraw).toHaveBeenCalledTimes(1);
  });
});
