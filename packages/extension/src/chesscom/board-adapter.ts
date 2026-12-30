//! Event-driven adapter around Chess.com's `<wc-chess-board>` component.
//! Replaces Chesshook's 20ms `setInterval` loop with board events + MutationObserver + 250ms drift check.

import { detectTimeControl, type ClockState } from '@cratemate/shared';
import type { BoardStatePayload } from '../ui/messages';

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
    getOptions(): { flipped?: boolean; autoPromote?: boolean; moveMethod?: string };
    getMode?(): { name?: string } | null;
    isGameOver?(): boolean;
    isAnimating?(): boolean;
    isDragging?(): boolean;
    getHeaders?(): Record<string, string> | null;
    getPositionInfo(): { gameOver?: boolean };
    getLastMove?(): { from: string; to: string; promotion?: string; beforeFen?: string; ply?: number } | null;
    getCurrentFullLine?(): Array<{ from?: string; to?: string; promotion?: string }> | null;
    times?: { get(): number[] };
    premoves?: { cancel?(): void; getQueue?(): unknown[] };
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

export interface BoardSnapshot extends BoardStatePayload {
  gameId: string;
  boardInstanceId: string;
  eventKind: 'move' | 'load' | 'reset' | 'navigation' | 'flip' | 'sync';
  historyFingerprint: string;
  flipped: boolean;
  pathname: string;
  legalMoves: ChesscomLegalMove[];
}

export function getBoardElement(): ChesscomBoardElement | null {
  let best: ChesscomBoardElement | null = null;
  let largestArea = 0;
  for (const board of document.querySelectorAll<ChesscomBoardElement>('wc-chess-board')) {
    if (!board.isConnected || !board.game) continue;
    const { width, height } = board.getBoundingClientRect();
    const area = width * height;
    if (!best || area > largestArea) {
      best = board;
      largestArea = area;
    }
  }
  return best;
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
  flipped: boolean,
): { clocks: ClockState | null; baseTimeMs?: number; incMs?: number } {
  const tc = board.game?.timeControl?.get?.();
  const baseTimeMs = typeof tc?.baseTime === 'number' && Number.isFinite(tc.baseTime) ? tc.baseTime : undefined;
  const incMs = typeof tc?.increment === 'number' && Number.isFinite(tc.increment) ? Math.max(0, Math.round(tc.increment)) : 0;
  const withClocks = (white: number, black: number) => {
    if (!Number.isFinite(white) || !Number.isFinite(black)) {
      return { clocks: null, baseTimeMs, incMs };
    }
    return {
      clocks: {
        wtime_ms: Math.max(0, Math.round(white)),
        btime_ms: Math.max(0, Math.round(black)),
        winc_ms: incMs,
        binc_ms: incMs,
      },
      baseTimeMs,
      incMs,
    };
  };
  const readClock = (side: string) =>
    parseClockText(document.querySelector(`.clock-${side} .clock-time-monospace`)?.textContent);

  const white = readClock('white');
  const black = readClock('black');
  if (white !== null && black !== null) return withClocks(white, black);

  const bottom = readClock('bottom');
  const top = readClock('top');
  if (bottom !== null && top !== null) {
    return flipped ? withClocks(top, bottom) : withClocks(bottom, top);
  }

  // Remaining deciseconds alternate by color, starting with White.
  // Untimed bot/analysis boards return arrays of `undefined`/`null`, so validate numeric entries.
  const times = board.game?.times?.get?.();
  if (times?.length) {
    const lastPair = Math.floor((times.length - 1) / 2) * 2;
    const lastBlack = times.length % 2 === 0 ? times.length - 1 : times.length - 2;
    const rawW = times[lastPair];
    const rawB = lastBlack < 0 ? (baseTimeMs !== undefined ? baseTimeMs / 100 : undefined) : times[lastBlack];
    if (typeof rawW === 'number' && Number.isFinite(rawW) && typeof rawB === 'number' && Number.isFinite(rawB)) {
      return withClocks(rawW * 100, rawB * 100);
    }
  }

  // Fallback to game timestamps calculation.
  if (baseTimeMs !== undefined && board.game?.timestamps?.get) {
    let wtime = baseTimeMs;
    let btime = baseTimeMs;
    const timestamps = board.game.timestamps.get();
    let hasValid = false;
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
      hasValid = true;
      if (i % 2 === 0) {
        wtime = Math.max(0, wtime - ts * 100 + incMs);
      } else {
        btime = Math.max(0, btime - ts * 100 + incMs);
      }
    }
    if (hasValid) return withClocks(wtime, btime);
  }

  return { clocks: null, baseTimeMs, incMs };
}

let nextBoardId = 0;
const identities = new WeakMap<ChesscomBoardElement, { boardId: string; gameId: string; header: string }>();
function identity(board: ChesscomBoardElement) {
  const headers = board.game?.getHeaders?.() ?? {};
  const header = [headers.GameId, headers.GameID, headers.Site, window.location.pathname].filter(Boolean).join('|');
  let id = identities.get(board);
  if (!id) {
    const boardId = `board-${++nextBoardId}`;
    id = { boardId, gameId: `${boardId}-game-1`, header };
    identities.set(board, id);
  } else if (id.header !== header) {
    id.header = header;
    id.gameId = `${id.boardId}-game-${++nextBoardId}`;
  }
  return id;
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
  const boardMode = board.game.getMode?.()?.name ?? 'playing';
  const gameOver = Boolean(board.game.isGameOver?.() || board.game.getPositionInfo?.().gameOver);
  const fullMove = parseInt(parts[5] || '1', 10);

  const last = board.game.getLastMove?.();
  const plyCount = typeof last?.ply === 'number'
    ? last.ply
    : Math.max(0, (fullMove - 1) * 2 + (turn === 'b' ? 1 : 0));
  const historyUci = (board.game.getCurrentFullLine?.() ?? [])
    .filter((m) => m.from && m.to)
    .map((m) => `${m.from}${m.to}${m.promotion ?? ''}`);
  const lastMoveUci =
    last && last.from && last.to ? `${last.from}${last.to}${last.promotion ?? ''}` : null;

  const { clocks, baseTimeMs, incMs } = readClocksFromDomOrGame(board, flipped);
  const pathname = window.location.pathname;
  const timeControl = detectTimeControl(pathname, baseTimeMs, incMs);

  let legalMoves: ChesscomLegalMove[] = [];
  try {
    legalMoves = board.game.getLegalMoves?.() ?? [];
  } catch {
    legalMoves = [];
  }

  const id = identity(board);
  return {
    gameId: id.gameId,
    boardInstanceId: id.boardId,
    eventKind: 'sync',
    historyFingerprint: JSON.stringify(historyUci),
    fen,
    turn,
    playingAs,
    boardMode,
    prevFen: last?.beforeFen ?? null,
    historyUci,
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

const BOARD_EVENTS = [
  'Move', 'Load', 'Reset', 'ResetGame', 'Create', 'GameOver', 'ModeChanged',
  'UpdateOptions', 'Undo', 'SelectNode', 'MoveForward', 'MoveBackward',
];

export class BoardWatcher {
  private lastKey = '';
  private attachedBoard: ChesscomBoardElement | null = null;
  private observer: MutationObserver | null = null;
  private driftTimer: number | null = null;
  private readonly handlers = new Map<string, () => void>();
  private lastSnapshot: BoardSnapshot | null = null;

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
      for (const evt of BOARD_EVENTS) {
        try {
          const handler = this.handlers.get(evt);
          if (handler) this.attachedBoard.game.off(evt, handler);
        } catch {
          // Ignore unsupported events.
        }
      }
    }
    this.handlers.clear();
    this.lastSnapshot = null;
    this.attachedBoard = null;
    this.prevFen = null;
    this.lastKey = '';
  }

  private tryAttach(): void {
    const board = getBoardElement();
    if (board === this.attachedBoard) return;
    this.detachBoard();
    if (!board?.game) return;
    this.attachedBoard = board;
    if (board.game.on) {
      for (const evt of BOARD_EVENTS) {
        try {
          const handler = () => {
            if (evt === 'Reset' || evt === 'ResetGame' || evt === 'Create') {
              const id = identity(board);
              id.gameId = `${id.boardId}-game-${++nextBoardId}`;
            }
            const kind = evt === 'Move' ? 'move' : evt === 'Load' ? 'load'
              : ['Reset', 'ResetGame', 'Create'].includes(evt) ? 'reset'
              : ['Undo', 'SelectNode', 'MoveForward', 'MoveBackward'].includes(evt) ? 'navigation' : 'sync';
            this.emitIfChanged(kind);
          };
          this.handlers.set(evt, handler);
          board.game.on(evt, handler);
        } catch {
          // Ignore unsupported events.
        }
      }
    }
    this.emitIfChanged('load');
  }

  private emitIfChanged(kind: BoardSnapshot['eventKind'] = 'sync'): void {
    const snap = readBoardSnapshot(this.attachedBoard);
    if (!snap) return;
    if (this.lastSnapshot && snap.flipped !== this.lastSnapshot.flipped && kind === 'sync') kind = 'flip';
    if (this.lastSnapshot && snap.gameId !== this.lastSnapshot.gameId && kind === 'sync') kind = 'reset';
    snap.eventKind = kind;
    const key = [snap.fen, snap.gameOver, snap.flipped, snap.pathname, snap.boardMode, snap.playingAs, snap.gameId, snap.historyFingerprint].join('|');
    if (key === this.lastKey && kind !== 'reset' && kind !== 'navigation' && kind !== 'move' && kind !== 'load') return;
    const prev = snap.prevFen ?? (snap.plyCount > 0 ? this.prevFen : null);
    this.prevFen = snap.fen;
    this.lastKey = key;
    this.lastSnapshot = snap;
    this.onChange(snap, prev);
  }
}
