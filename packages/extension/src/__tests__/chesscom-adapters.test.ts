import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoQueue, findAutoQueueTarget } from '../chesscom/autoqueue';
import { forceBotDraw, forceBotScholarsMate } from '../chesscom/exploits';
import { parsePuzzlePayload } from '../chesscom/network-hook';
import { findMatchingPuzzle, findNextPuzzleButton, PuzzleSolver } from '../chesscom/puzzles';
import * as pointerDriver from '../chesscom/pointer-driver';

const modalSelector = '[data-cy="game-over-modal-new-game-button"]';
const modalPrimarySelector = '[class*="game-over"] button[class*="cc-button-primary"]';
const tabSelector = '[data-tab="newGame"]';
const startSelector =
  '.new-game-primary button[class*="cc-button-primary"], .create-game-component button[class*="cc-button-primary"]';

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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('findAutoQueueTarget', () => {
  it('prefers a visible, enabled game-over modal button', () => {
    const modal = mockControl('New Game');
    const tab = mockControl('New Game', { classNames: 'tabs-tab' });
    const doc = mockDocument({
      [modalSelector]: [mockControl('New Game', { rendered: false }), modal],
      [tabSelector]: [tab],
    });

    expect(findAutoQueueTarget(doc)).toBe(modal);
  });

  it('uses the labeled primary modal button before the sidebar tab', () => {
    const playAgain = mockControl('Play Again');
    const doc = mockDocument({
      [modalSelector]: [mockControl('New Game', { disabled: true })],
      [modalPrimarySelector]: [mockControl('Analyze'), playAgain],
      [tabSelector]: [mockControl('New Game', { classNames: 'tabs-tab' })],
    });

    expect(findAutoQueueTarget(doc)).toBe(playAgain);
  });

  it('opens the New Game tab before choosing the hashed Start Game button', () => {
    const start = mockControl('Start Game', { classNames: 'cc-button-primary_8e553c1' });
    const inactiveTab = mockControl('New Game', { classNames: 'tabs-tab' });
    const doc = mockDocument({ [tabSelector]: [inactiveTab], [startSelector]: [start] });

    expect(findAutoQueueTarget(doc)).toBe(inactiveTab);

    const activeTab = mockControl('New Game', { classNames: 'tabs-tab tabs-active' });
    const docWithActiveTab = mockDocument({
      [tabSelector]: [activeTab],
      [startSelector]: [
        mockControl('Settings'),
        mockControl('Start Game', { disabled: true }),
        mockControl('Play', { visibility: 'hidden' }),
        start,
      ],
    });

    expect(findAutoQueueTarget(docWithActiveTab)).toBe(start);
  });
});

describe('AutoQueue route and state guards', () => {
  it.each(['/play/computer', '/puzzles/rated', '/analysis', '/liveboard'])(
    'does not start a game on %s',
    (pathname) => {
      const start = mockControl('Start Game');
      vi.stubGlobal('window', { location: { pathname } });
      vi.stubGlobal('document', mockDocument({ [startSelector]: [start] }));

      new AutoQueue().tryRequeue(true, true);

      expect(start.click).not.toHaveBeenCalled();
    },
  );

  it.each(['/game/live/123', '/game/123', '/play/online', '/live'])(
    'starts a new game only when enabled and the previous game is over on %s',
    (pathname) => {
      const start = mockControl('Start Game');
      vi.stubGlobal('window', { location: { pathname } });
      vi.stubGlobal('document', mockDocument({ [startSelector]: [start] }));
      const queue = new AutoQueue();

      queue.tryRequeue(false, true);
      queue.tryRequeue(true, false);
      expect(start.click).not.toHaveBeenCalled();

      queue.tryRequeue(true, true);
      expect(start.click).toHaveBeenCalledTimes(1);
    },
  );

  it('clears the retry limit when the game is no longer over', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const start = mockControl('Start Game');
    vi.stubGlobal('window', { location: { pathname: '/play/online' } });
    vi.stubGlobal('document', mockDocument({ [startSelector]: [start] }));
    const queue = new AutoQueue();

    for (let attempt = 0; attempt < 11; attempt += 1) {
      queue.tryRequeue(true, true);
      vi.advanceTimersByTime(1200);
    }
    expect(start.click).toHaveBeenCalledTimes(10);

    queue.tryRequeue(true, false);
    queue.tryRequeue(true, true);
    expect(start.click).toHaveBeenCalledTimes(11);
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
