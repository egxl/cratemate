//! Puzzle Solver (DOM humanized + RPC API modes).
//! Ported & cleaned up from 0mlml/chesshook (MIT).

import type { DecodedMove, PuzzleTimeMode } from '@cratemate/shared';
import type { InterceptedPuzzle } from './network-hook';
import { getBoardElement } from './board-adapter';
import { abortActiveMoves, dispatchHumanizedMove, getMoveGeneration } from './pointer-driver';

const MAX_BUFFERED_PUZZLES = 15;
const DEFAULT_PUZZLE_API_ORIGIN = 'https://api.chess.com';

const fuzzyFenEq = (a: string, b: string) => a.split(' ')[0] === b.split(' ')[0];

export function findMatchingPuzzle(
  queue: InterceptedPuzzle[],
  candidateFens: Array<string | null | undefined>,
): InterceptedPuzzle | null {
  const validFens = candidateFens.filter((f): f is string => Boolean(f && f.trim()));
  if (validFens.length === 0) return null;
  for (let i = queue.length - 1; i >= 0; i--) {
    const p = queue[i];
    if (validFens.some((fen) => fuzzyFenEq(p.fen, fen))) {
      return p;
    }
  }
  return null;
}

function isUsableButton(btn: HTMLElement): boolean {
  if (btn.classList?.contains('board-layout-icon')) return false;
  if (btn.matches?.(':disabled, [disabled], [aria-disabled="true"]')) return false;
  const aria = (btn.getAttribute?.('aria-label') ?? '').trim().toLowerCase();
  if (aria === 'next move' || aria === 'previous move' || aria === 'flip board' || aria === 'solve puzzles') {
    return false;
  }
  const text = (btn.textContent ?? '').trim().toLowerCase();
  if (text === 'solve puzzles') return false;
  const vis = btn.ownerDocument?.defaultView?.getComputedStyle?.(btn)?.visibility;
  if (vis === 'hidden' || vis === 'collapse') return false;
  return (btn.getClientRects?.().length ?? 1) > 0;
}

export function findNextPuzzleButton(doc: Document): HTMLElement | null {
  const direct = Array.from(
    doc.querySelectorAll<HTMLElement>(
      'button[data-cy*="next-puzzle" i], button[data-cy*="puzzle-next" i], button[aria-label*="Next Puzzle" i], button[aria-label="Next"]',
    ),
  ).find(isUsableButton);
  if (direct) return direct;

  const primaryButtons = Array.from(
    doc.querySelectorAll<HTMLElement>(
      'button[class*="cc-button-primary"], #sidebar button[class*="primary"]',
    ),
  ).filter(isUsableButton);

  return (
    primaryButtons.find((btn) => {
      const text = (btn.textContent ?? '').trim();
      if (/^(next|next puzzle|continue)$/i.test(text)) return true;
      return Boolean(
        btn.querySelector?.('.arrow-right, [data-glyph*="arrow-right"], [data-glyph*="chevron-right"]'),
      );
    }) ?? null
  );
}

export class PuzzleSolver {
  private queue: InterceptedPuzzle[] = [];
  private lastPlayedKey: string | null = null;
  private busy = false;
  private enabled = false;
  private controller = new AbortController();
  cancel(): void {
    this.controller.abort();
    this.controller = new AbortController();
    abortActiveMoves();
  }

  buffer(puzzles: InterceptedPuzzle[]): void {
    for (const p of puzzles) {
      const key = p.id || p.fen;
      const existingIdx = this.queue.findIndex((item) => (item.id || item.fen) === key);
      if (existingIdx >= 0) {
        this.queue.splice(existingIdx, 1);
      }
      this.queue.push({ ...p, moves: [...p.moves] });
      if (this.queue.length > MAX_BUFFERED_PUZZLES) {
        this.queue.shift();
      }
    }
  }

  enqueue(puzzles: InterceptedPuzzle[], apiMode: boolean, timeMode: PuzzleTimeMode): void {
    this.buffer(puzzles);
    if (!apiMode) return;
    for (const p of puzzles) {
      if (p.id && p.rawMoves) {
        void this.submitApiSolution(p.id, p.rawMoves, timeMode, p.apiOrigin);
      }
    }
  }

  async tick(enabled: boolean): Promise<void> {
    if (!enabled) { if (this.enabled) this.cancel(); this.enabled = false; return; }
    this.enabled = true;
    if (this.busy || !window.location.pathname.startsWith('/puzzles')) return;
    const generation = getMoveGeneration();
    const board = getBoardElement();
    if (!board?.game) return;
    if (board.game.isAnimating?.() || board.game.isDragging?.()) return;

    const animEl = document.querySelector('#board-animation');
    if (animEl && animEl.children.length > 0) return;

    const currentFen = board.game.getFEN();
    if (!currentFen) return;

    const headersFen = board.game.getHeaders?.()?.FEN ?? null;
    const lastMove = board.game.getLastMove?.() ?? null;
    const puzzle = findMatchingPuzzle(this.queue, [headersFen, lastMove?.beforeFen, currentFen]);

    if (!puzzle) {
      if (board.game.isGameOver?.() && !window.location.pathname.includes('battle')) {
        this.clickNextButton();
      }
      return;
    }

    let ply = 0;
    if (headersFen && fuzzyFenEq(puzzle.fen, headersFen)) {
      ply = typeof lastMove?.ply === 'number' ? lastMove.ply : 0;
    } else if (fuzzyFenEq(puzzle.fen, currentFen)) {
      ply = 0;
    } else if (lastMove?.beforeFen && fuzzyFenEq(puzzle.fen, lastMove.beforeFen)) {
      ply = typeof lastMove?.ply === 'number' ? lastMove.ply : 1;
    }

    if (ply >= puzzle.moves.length) {
      const idx = this.queue.indexOf(puzzle);
      if (idx >= 0) this.queue.splice(idx, 1);
      this.lastPlayedKey = null;
      if (!window.location.pathname.includes('battle')) {
        this.clickNextButton();
      }
      return;
    }

    const turn: 'w' | 'b' = currentFen.split(' ')[1] === 'b' ? 'b' : 'w';
    const rawPlaying = board.game.getPlayingAs?.();
    const playingAs: 'w' | 'b' | null = rawPlaying === 1 ? 'w' : rawPlaying === 2 ? 'b' : null;

    // Wait for Chess.com's auto-played setup/counter move when it is not the solver's turn.
    if (playingAs && turn !== playingAs) return;
    if (!playingAs && ply % 2 === 0) return;

    const mv: DecodedMove | undefined = puzzle.moves[ply];
    if (!mv?.from || !mv.to) return;

    const playKey = `${puzzle.id || puzzle.fen}|${ply}|${currentFen}`;
    if (this.lastPlayedKey === playKey) return;

    this.busy = true;
    try {
      const uci = `${mv.from}${mv.to}${mv.promotion ?? ''}`;
      const moved = await dispatchHumanizedMove(uci, false);
      if (generation === getMoveGeneration() && moved) {
        this.lastPlayedKey = playKey;
      }
    } finally {
      this.busy = false;
    }
  }

  private clickNextButton(): void {
    findNextPuzzleButton(document)?.click();
  }

  private async submitApiSolution(
    puzzleId: string,
    moves: unknown[],
    timeMode: PuzzleTimeMode,
    apiOrigin?: string,
  ): Promise<void> {
    let attemptDuration = `${(0.1 + Math.random() * 0.3).toFixed(3)}s`;
    if (timeMode === 'hour') {
      attemptDuration = `${(3600 + Math.random() * 1800).toFixed(3)}s`;
    } else if (timeMode === 'legit') {
      attemptDuration = `${(15 + Math.random() * 30).toFixed(3)}s`;
    }

    const origin = apiOrigin || DEFAULT_PUZZLE_API_ORIGIN;
    const signal = this.controller.signal;
    const generation = getMoveGeneration();
    if (signal.aborted) return;
    try {
      await fetch(`${origin}/rpc/chesscom.puzzles.v1.PuzzleService/SubmitRatedSolution`, {
        signal,
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ legacyPuzzleId: puzzleId, moves, attemptDuration }),
      });
      if (signal.aborted || generation !== getMoveGeneration()) return;
      await fetch(`${origin}/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated`, {
        signal,
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      });
    } catch {
      // Ignore transient network errors.
    }
  }
}
