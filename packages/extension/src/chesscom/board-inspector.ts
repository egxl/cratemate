import { evaluatePieceDestinations, type PieceDestinationReport } from '@cratemate/shared';
import type { ChesscomBoardElement } from './board-adapter';

export interface BoardInspection {
  hoveredSq: string | null;
  selectedSq: string | null;
  evaluation: PieceDestinationReport | null;
}

export class BoardInspector {
  private board: ChesscomBoardElement | null = null;
  private fen = '';
  private flipped = false;
  private hoveredSq: string | null = null;
  private selectedSq: string | null = null;
  private frame = 0;
  private point: [number, number] | null = null;
  private cache = new Map<string, PieceDestinationReport | null>();
  private last: BoardInspection | undefined;
  private listeners: AbortController | null = null;

  constructor(private notify: (inspection: BoardInspection) => void) {}

  attach(board: ChesscomBoardElement, fen: string, flipped: boolean): void {
    if (this.board !== board) {
      this.detach();
      this.board = board;
      this.listeners = new AbortController();
      const options = { passive: true, signal: this.listeners.signal };
      board.addEventListener('pointermove', this.move, options);
      board.addEventListener('pointerdown', this.down, options);
      board.addEventListener('pointerleave', this.leave, options);
      board.addEventListener('pointercancel', this.clear, options);
      document.addEventListener('pointerdown', this.outside, { ...options, capture: true });
    }
    if (fen !== this.fen) {
      this.fen = fen;
      this.selectedSq = null;
      this.cache.clear();
      this.queue();
    }
    if (flipped !== this.flipped) {
      this.flipped = flipped;
      this.queue();
    }
  }

  detach(): void {
    this.listeners?.abort();
    this.listeners = null;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.board = null;
    this.fen = '';
    this.point = null;
    this.selectedSq = this.hoveredSq = null;
    this.cache.clear();
    this.publish();
  }

  private square(x: number, y: number): string | null {
    const rect = this.board?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const col = Math.floor((x - rect.left) * 8 / rect.width);
    const row = Math.floor((y - rect.top) * 8 / rect.height);
    if (col < 0 || row < 0 || col > 7 || row > 7) return null;
    return 'abcdefgh'[this.flipped ? 7 - col : col] + (this.flipped ? row + 1 : 8 - row);
  }

  private move = (event: PointerEvent) => {
    this.point = [event.clientX, event.clientY];
    this.queue();
  };

  private down = (event: PointerEvent) => {
    if (event.button !== 0 || !event.isTrusted) return;
    const square = this.square(event.clientX, event.clientY);
    this.selectedSq = square === this.selectedSq || !this.report(square) ? null : square;
    this.move(event);
  };

  private leave = () => {
    this.point = null;
    this.queue();
  };

  private clear = () => {
    this.selectedSq = null;
    this.leave();
  };

  private outside = (event: PointerEvent) => {
    if (this.board && !event.composedPath().includes(this.board)) this.clear();
  };

  private report(square: string | null): PieceDestinationReport | null {
    if (!square || !this.fen) return null;
    if (!this.cache.has(square)) this.cache.set(square, evaluatePieceDestinations(this.fen, square));
    return this.cache.get(square) ?? null;
  }

  private queue(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.hoveredSq = this.point ? this.square(...this.point) : null;
      this.publish();
    });
  }

  private publish(): void {
    const evaluation = this.report(this.selectedSq ?? this.hoveredSq);
    if (this.last?.hoveredSq === this.hoveredSq && this.last.selectedSq === this.selectedSq &&
      this.last.evaluation === evaluation) return;
    this.last = { hoveredSq: this.hoveredSq, selectedSq: this.selectedSq, evaluation };
    this.notify(this.last);
  }
}
