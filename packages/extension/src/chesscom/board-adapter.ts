//! Event-driven adapter around Chess.com's `<wc-chess-board>` component.
//! Replaces Chesshook's 20ms `setInterval` loop with board events + MutationObserver + 250ms drift check.

import { detectTimeControl, type ClockState, type TimeControlCategory } from '@cratemate/shared';

export interface ChesscomLegalMove {
  from: string;
  to: string;
  san: string;
  piece: string;
  color: number;
  captured?: string;
  promotion?: string;
}

export interface ChesscomBoardElement extends HTMLElement {
  game?: {
    getFEN(): string;
    getLegalMoves(): ChesscomLegalMove[];
    getPlayingAs(): number; // 1 = white, 2 = black
    getOptions(): { flipped?: boolean };
    getPositionInfo(): { gameOver?: boolean };
    getLastMove?(): { from: string; to: string; promotion?: string } | null;
    getHistoryFENs?(): string[];
    getJCEGameCopy?(): { threats(): { pins: string[]; undefended: string[]; underdefended: string[]; mates: string[] } };
    timeControl?: { get(): { baseTime: number; increment: number } | null };
    timestamps?: { get(): number[] };
    markings?: {
      addOne(m: unknown): void;
      removeOne(m: unknown): void;
      removeAll(): void;
    };
    move(m: unknown): unknown;
    agreeDraw?(): void;
    on?(event: string, cb: () => void): void;
    off?(event: string, cb: () => void): void;
  };
}

export interface BoardSnapshot {
  fen: string;
  turn: 'w' | 'b';
  playingAs: 'w' | 'b' | null;
  flipped: boolean;
  gameOver: boolean;
  pathname: string;
  clocks: ClockState | null;
  timeControl: TimeControlCategory;
  lastMoveUci: string | null;
  plyCount: number;
  legalMoves: ChesscomLegalMove[];
}

export function getBoardElement(): ChesscomBoardElement | null {
  return document.querySelector('wc-chess-board') as ChesscomBoardElement | null;
}

function parseClockText(text: string | null | undefined): number | null {
  if (!text) return null;
  const cleaned = text.trim();
  const match = cleaned.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/);
  if (!match) return null;
  const hours = match[1] ? parseInt(match[1], 10) : 0;
  const mins = parseInt(match[2], 10);
  const secs = parseInt(match[3], 10);
  const frac = match[4] ? parseFloat(`0.${match[4]}`) : 0;
  return Math.round((hours * 3600 + mins * 60 + secs + frac) * 1000);
}

function readClocksFromDomOrGame(
  board: ChesscomBoardElement,
  playingAs: 'w' | 'b' | null,
): { clocks: ClockState | null; baseTimeMs?: number; incMs?: number } {
  const tc = board.game?.timeControl?.get?.();
  const baseTimeMs = tc?.baseTime;
  const incMs = tc?.increment ?? 0;

  // Prefer live clock DOM elements when visible (accurate even with premoves/lag).
  const bottomEl = document.querySelector('.clock-bottom .clock-time-monospace');
  const topEl = document.querySelector('.clock-top .clock-time-monospace');
  const bottomMs = parseClockText(bottomEl?.textContent);
  const topMs = parseClockText(topEl?.textContent);

  if (bottomMs !== null && topMs !== null) {
    const isBlackPerspective = playingAs === 'b' || Boolean(board.game?.getOptions?.().flipped);
    return {
      clocks: {
        wtime_ms: isBlackPerspective ? topMs : bottomMs,
        btime_ms: isBlackPerspective ? bottomMs : topMs,
        winc_ms: incMs,
        binc_ms: incMs,
      },
      baseTimeMs,
      incMs,
    };
  }

  // Fallback to game timestamps calculation.
  if (tc && board.game?.timestamps?.get) {
    let wtime = tc.baseTime;
    let btime = tc.baseTime;
    const timestamps = board.game.timestamps.get();
    for (let i = 0; i < timestamps.length; i++) {
      if (i % 2 === 0) {
        wtime = Math.max(0, wtime - timestamps[i] * 100 + incMs);
      } else {
        btime = Math.max(0, btime - timestamps[i] * 100 + incMs);
      }
    }
    return {
      clocks: { wtime_ms: wtime, btime_ms: btime, winc_ms: incMs, binc_ms: incMs },
      baseTimeMs,
      incMs,
    };
  }

  return { clocks: null, baseTimeMs, incMs };
}

export function readBoardSnapshot(board: ChesscomBoardElement | null): BoardSnapshot | null {
  if (!board?.game) return null;
  const fen = board.game.getFEN();
  if (!fen) return null;

  const parts = fen.split(' ');
  const turn: 'w' | 'b' = parts[1] === 'b' ? 'b' : 'w';
  const rawPlaying = board.game.getPlayingAs?.();
  const playingAs: 'w' | 'b' | null = rawPlaying === 1 ? 'w' : rawPlaying === 2 ? 'b' : null;
  const flipped = Boolean(board.game.getOptions?.().flipped);
  const gameOver = Boolean(board.game.getPositionInfo?.().gameOver);
  const fullMove = parseInt(parts[5] || '1', 10);
  const plyCount = Math.max(0, (fullMove - 1) * 2 + (turn === 'b' ? 1 : 0));

  const last = board.game.getLastMove?.();
  const lastMoveUci =
    last && last.from && last.to ? `${last.from}${last.to}${last.promotion ?? ''}` : null;

  const { clocks, baseTimeMs, incMs } = readClocksFromDomOrGame(board, playingAs);
  const pathname = window.location.pathname;
  const timeControl = detectTimeControl(pathname, baseTimeMs, incMs);

  let legalMoves: ChesscomLegalMove[] = [];
  try {
    legalMoves = board.game.getLegalMoves?.() ?? [];
  } catch {
    legalMoves = [];
  }

  return {
    fen,
    turn,
    playingAs,
    flipped,
    gameOver,
    pathname,
    clocks,
    timeControl,
    lastMoveUci,
    plyCount,
    legalMoves,
  };
}

export class BoardWatcher {
  private lastKey = '';
  private attachedBoard: ChesscomBoardElement | null = null;
  private observer: MutationObserver | null = null;
  private driftTimer: number | null = null;
  private readonly boundEmit = () => this.emitIfChanged();

  constructor(private readonly onChange: (snapshot: BoardSnapshot, prevFen: string | null) => void) {}

  private prevFen: string | null = null;

  start(): void {
    this.tryAttach();
    this.observer = new MutationObserver(() => this.tryAttach());
    this.observer.observe(document.documentElement, { childList: true, subtree: true });
    // Low-frequency drift safety check (250ms) instead of Chesshook's 20ms spin loop.
    this.driftTimer = window.setInterval(() => {
      if (!this.attachedBoard || !this.attachedBoard.isConnected) {
        this.tryAttach();
      } else {
        this.emitIfChanged();
      }
    }, 250);
  }

  stop(): void {
    this.detachBoard();
    this.observer?.disconnect();
    this.observer = null;
    if (this.driftTimer !== null) {
      window.clearInterval(this.driftTimer);
      this.driftTimer = null;
    }
  }

  forceEmit(): void {
    this.lastKey = '';
    this.emitIfChanged();
  }

  private detachBoard(): void {
    if (this.attachedBoard?.game?.off) {
      for (const evt of ['Move', 'Load', 'Reset', 'GameOver', 'ModeChanged']) {
        try {
          this.attachedBoard.game.off(evt, this.boundEmit);
        } catch {
          // Ignore unsupported events.
        }
      }
    }
    this.attachedBoard = null;
  }

  private tryAttach(): void {
    const board = getBoardElement();
    if (!board?.game || board === this.attachedBoard) return;
    this.detachBoard();
    this.attachedBoard = board;
    if (board.game.on) {
      for (const evt of ['Move', 'Load', 'Reset', 'GameOver', 'ModeChanged']) {
        try {
          board.game.on(evt, this.boundEmit);
        } catch {
          // Ignore unsupported events.
        }
      }
    }
    this.emitIfChanged();
  }

  private emitIfChanged(): void {
    const snap = readBoardSnapshot(this.attachedBoard);
    if (!snap) return;
    const key = `${snap.fen}|${snap.gameOver}|${snap.flipped}|${snap.pathname}`;
    if (key === this.lastKey) return;
    const prev = this.prevFen;
    this.prevFen = snap.fen;
    this.lastKey = key;
    this.onChange(snap, prev);
  }
}
