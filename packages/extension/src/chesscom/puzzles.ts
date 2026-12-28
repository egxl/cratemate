//! Puzzle Solver (DOM humanized + RPC API modes).
//! Ported & cleaned up from 0mlml/chesshook (MIT).

import type { DecodedMove, PuzzleTimeMode } from '@cratemate/shared';
import type { InterceptedPuzzle } from './network-hook';
import { getBoardElement } from './board-adapter';
import { dispatchHumanizedMove } from './pointer-driver';

const fuzzyFenEq = (a: string, b: string) => a.split(' ')[0] === b.split(' ')[0];

export class PuzzleSolver {
  private queue: Array<InterceptedPuzzle & { tagged: boolean }> = [];
  private lastFen: string | null = null;
  private playerTurn = false;
  private busy = false;

  enqueue(puzzles: InterceptedPuzzle[], apiMode: boolean, timeMode: PuzzleTimeMode): void {
    for (const p of puzzles) {
      if (apiMode && p.id && p.rawMoves) {
        void this.submitApiSolution(p.id, p.rawMoves, timeMode);
      } else {
        this.queue.push({ ...p, tagged: false });
      }
    }
  }

  async tick(enabled: boolean): Promise<void> {
    if (!enabled || this.busy || !window.location.pathname.startsWith('/puzzles')) return;
    const board = getBoardElement();
    if (!board?.game) return;

    const currentFen = board.game.getFEN();
    if (!currentFen) return;

    const animEl = document.querySelector('#board-animation');
    if (animEl && animEl.children.length > 0) return;

    for (let i = 0; i < this.queue.length; i++) {
      const p = this.queue[i];
      if (fuzzyFenEq(p.fen, currentFen)) p.tagged = true;
      if (!p.tagged) continue;

      if (this.lastFen && fuzzyFenEq(currentFen, this.lastFen)) return;

      while (p.moves.length > 0 && !this.playerTurn) {
        p.moves.shift();
        this.playerTurn = !this.playerTurn;
      }

      if (p.moves.length > 0 && this.playerTurn) {
        const mv: DecodedMove | undefined = p.moves.shift();
        if (!mv) return;
        this.busy = true;
        try {
          const uci = `${mv.from ?? ''}${mv.to}${mv.promotion ?? ''}`;
          await dispatchHumanizedMove(uci, false);
          this.lastFen = currentFen;
          this.playerTurn = !this.playerTurn;
        } finally {
          this.busy = false;
        }
        return;
      } else {
        this.queue.splice(i, 1);
        this.lastFen = null;
        this.playerTurn = false;
        this.clickNextButton();
        return;
      }
    }

    if (!window.location.pathname.includes('battle')) {
      this.clickNextButton();
    }
  }

  private clickNextButton(): void {
    const nextBtn = document.querySelector(
      'button.cc-button-primary.primary-control-buttons-half, #sidebar button.cc-button-primary',
    ) as HTMLElement | null;
    if (nextBtn?.querySelector('.arrow-right')) {
      nextBtn.click();
    }
  }

  private async submitApiSolution(
    puzzleId: string,
    moves: unknown[],
    timeMode: PuzzleTimeMode,
  ): Promise<void> {
    let attemptDuration = `${(0.1 + Math.random() * 0.3).toFixed(3)}s`;
    if (timeMode === 'hour') {
      attemptDuration = `${(3600 + Math.random() * 1800).toFixed(3)}s`;
    } else if (timeMode === 'legit') {
      attemptDuration = `${(15 + Math.random() * 30).toFixed(3)}s`;
    }

    try {
      await fetch('/rpc/chesscom.puzzles.v1.PuzzleService/SubmitRatedSolution', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ legacyPuzzleId: puzzleId, moves, attemptDuration }),
      });
      await fetch('/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated', {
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
