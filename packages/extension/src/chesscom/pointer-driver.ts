//! Humanized cubic Bezier PointerEvent automove & premove driver.

import type { CratemateConfig } from '@cratemate/shared';
import { getBoardElement, type ChesscomBoardElement } from './board-adapter';

export interface Point {
  x: number;
  y: number;
}

export function squareToClientPoint(
  board: ChesscomBoardElement,
  square: string,
  jitterFraction = 0.25,
  rng: () => number = Math.random,
): Point | null {
  if (!board.game || square.length < 2) return null;
  const file = 'abcdefgh'.indexOf(square[0].toLowerCase());
  const rank = parseInt(square[1], 10);
  if (file < 0 || Number.isNaN(rank) || rank < 1 || rank > 8) return null;

  const rect = board.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const sqW = rect.width / 8;
  const sqH = rect.height / 8;
  const flipped = Boolean(board.game.getOptions?.().flipped);

  const col = flipped ? 7 - file : file;
  const row = flipped ? rank - 1 : 8 - rank;

  const jitterX = (rng() * 2 - 1) * sqW * Math.min(Math.max(jitterFraction, 0), 0.4);
  const jitterY = (rng() * 2 - 1) * sqH * Math.min(Math.max(jitterFraction, 0), 0.4);

  return {
    x: rect.left + col * sqW + sqW / 2 + jitterX,
    y: rect.top + row * sqH + sqH / 2 + jitterY,
  };
}

/** Generate a smooth cubic Bezier trajectory between two points with slight organic arc. */
export function buildBezierPath(
  from: Point,
  to: Point,
  steps = 8,
  rng: () => number = Math.random,
): Point[] {
  const n = Math.max(2, Math.floor(steps));
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const nx = -dy / dist;
  const ny = dx / dist;
  const arc = (rng() * 2 - 1) * Math.min(dist * 0.2, 28);

  const c1: Point = {
    x: from.x + dx * 0.3 + nx * arc,
    y: from.y + dy * 0.3 + ny * arc,
  };
  const c2: Point = {
    x: from.x + dx * 0.72 + nx * arc * 0.6,
    y: from.y + dy * 0.72 + ny * arc * 0.6,
  };

  const pts: Point[] = [];
  for (let i = 0; i <= n; i++) {
    const rawT = i / n;
    // Ease-in-out cubic timing
    const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
    const u = 1 - t;
    pts.push({
      x: u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * to.x,
      y: u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * to.y,
    });
  }
  return pts;
}

/** Compute a skewed humanized thinking delay clamped to [minMs, maxMs] and safe clock budget. */
export function computeHumanDelayMs(
  cfg: Pick<CratemateConfig, 'autoMoveMinMs' | 'autoMoveMaxMs' | 'autoMoveOpeningSpeedup' | 'autoMoveComplexityScaling'>,
  opts: {
    plyCount: number;
    legalMoveCount?: number;
    myClockMs?: number | null;
    elapsedCalcMs?: number;
    rng?: () => number;
  },
): number {
  const rng = opts.rng ?? Math.random;
  const min = Math.max(0, Math.min(cfg.autoMoveMinMs, cfg.autoMoveMaxMs));
  const max = Math.max(min, cfg.autoMoveMaxMs);
  if (max === 0) return 0;

  // Box-Muller sample mapped onto a right-skewed lognormal curve in [0, 1]
  const u1 = Math.max(1e-6, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const norm = Math.min(1, Math.max(0, Math.exp(-1.2 + 0.65 * z)));
  let target = min + (max - min) * norm;

  if (cfg.autoMoveOpeningSpeedup && opts.plyCount < 12) {
    target *= 0.4;
  }

  if (cfg.autoMoveComplexityScaling && opts.legalMoveCount !== undefined) {
    if (opts.legalMoveCount <= 3) {
      target *= 0.45;
    } else if (opts.legalMoveCount > 35) {
      target *= 1.2;
    }
  }

  if (opts.myClockMs && opts.myClockMs > 0) {
    const safeCap = Math.max(50, opts.myClockMs * 0.08);
    target = Math.min(target, safeCap);
  }

  const remaining = target - (opts.elapsedCalcMs ?? 0);
  return Math.max(0, Math.round(remaining));
}

let moveGeneration = 0;
let extensionOwnedPremove: ChesscomBoardElement | null = null;
export function getMoveGeneration(): number { return moveGeneration; }
export function abortActiveMoves(): void { moveGeneration++; }

const sleep = (ms: number) => new Promise<void>((res) => (ms <= 0 ? res() : setTimeout(res, ms)));

function pointer(target: Element, type: string, pt: Point, buttons: number): void {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: pt.x,
    clientY: pt.y,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    button: 0,
    buttons,
  }));
}

async function tap(target: Element, point: Point, generation: number): Promise<void> {
  if (generation !== moveGeneration) return;
  pointer(target, 'pointerdown', point, 1);
  await sleep(20);
  if (generation !== moveGeneration) return;
  pointer(target, 'pointerup', point, 0);
}

async function instantDrag(board: ChesscomBoardElement, from: Point, to: Point, generation: number): Promise<void> {
  if (generation !== moveGeneration) return;
  pointer(board, 'pointerdown', from, 1);
  await sleep(20);
  if (generation !== moveGeneration) return;
  pointer(board, 'pointermove', to, 1);
  pointer(board, 'pointerup', to, 0);
}

type BoardGame = NonNullable<ChesscomBoardElement['game']>;

async function clickPromotionPiece(
  pieceChar: string,
  turnColor: 'w' | 'b' | undefined,
  game: BoardGame,
  fenBefore: string,
  visibleOnly = false,
  generation = moveGeneration,
): Promise<void> {
  const p = pieceChar.toLowerCase();
  const visible = '.promotion-window.promotion-window--visible';
  const windows = visibleOnly ? [visible] : [visible, '.promotion-window'];
  const selectors = new Set<string>();
  if (turnColor) {
    for (const scope of windows) selectors.add(`${scope} .promotion-piece.${turnColor}${p}`);
  }
  for (const scope of windows) {
    selectors.add(`${scope} .promotion-piece.w${p}`);
    selectors.add(`${scope} .promotion-piece.b${p}`);
    selectors.add(`${scope} [class*="${p}"]`);
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    if (generation !== moveGeneration || game.getFEN() !== fenBefore) return;
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      await tap(el, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, generation);
      return;
    }
    await sleep(25);
  }
}

function resolveUciForBoard(board: ChesscomBoardElement, uciMove: string): string {
  // A castle can target either the king's destination or its rook's square.
  const alternate: Record<string, string> = { g: 'h', h: 'g', c: 'a', a: 'c' };
  let moves;
  try {
    moves = board.game?.getLegalMoves?.() ?? [];
  } catch {
    return uciMove;
  }
  if (moves.some((m) => m.from + m.to + (m.promotion ?? '') === uciMove)) return uciMove;
  if (!/^e([18])[ghca]\1$/.test(uciMove)) return uciMove;
  const from = uciMove.slice(0, 2);
  const to = alternate[uciMove[2]] + uciMove[3];
  const castle = moves.find((m) => m.from === from && m.to === to && m.piece?.toLowerCase() === 'k');
  return castle ? castle.from + castle.to : uciMove;
}

const validUci = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export async function dispatchHumanizedMove(uciMove: string, instant = false): Promise<boolean> {
  const generation = moveGeneration;
  const board = getBoardElement();
  if (!board?.game || !validUci.test(uciMove)) return false;
  const game = board.game;
  if (game.isDragging?.()) return false;
  const fenBefore = game.getFEN();
  for (let waited = 0; waited < 350 && game.isAnimating?.(); waited += 25) {
    await sleep(25);
    if (generation !== moveGeneration) return false;
    if (game.isDragging?.() || game.getFEN() !== fenBefore || !board.isConnected) return false;
  }

  const uci = resolveUciForBoard(board, uciMove);
  const fromSq = uci.slice(0, 2);
  const toSq = uci.slice(2, 4);
  const promo = uci[4];
  const turn = fenBefore.split(' ')[1] === 'b' ? 'b' : 'w';
  const isLocalBoard = ['/play/computer', '/analysis'].some((p) =>
    window.location.pathname.startsWith(p),
  );
  if (isLocalBoard && promo) {
    const result = game.move({ from: fromSq, to: toSq, promotion: promo, animate: true, userGenerated: true });
    return game.getFEN() !== fenBefore || Boolean(result);
  }

  const from = squareToClientPoint(board, fromSq, instant ? 0.08 : 0.25);
  const to = squareToClientPoint(board, toSq, instant ? 0.08 : 0.25);
  if (!from || !to) return false;

  if (instant) {
    await instantDrag(board, from, to, generation);
    if (generation !== moveGeneration) return false;
  } else {
    const steps = 6 + Math.floor(Math.random() * 6);
    const path = buildBezierPath(from, to, steps);
    pointer(board, 'pointermove', from, 0);
    await sleep(12 + Math.random() * 14);
    if (generation !== moveGeneration) return false;
    if (game.isDragging?.() || game.getFEN() !== fenBefore) return false;
    pointer(board, 'pointerdown', from, 1);
    await sleep(35 + Math.random() * 55);
    if (generation !== moveGeneration) return false;
    for (let i = 1; i < path.length; i++) {
      pointer(board, 'pointermove', path[i], 1);
      await sleep(8 + Math.random() * 9);
    if (generation !== moveGeneration) return false;
    }
    pointer(board, 'pointerup', to, 0);
  }

  if (promo) await clickPromotionPiece(promo, turn, game, fenBefore, false, generation);
    if (generation !== moveGeneration) return false;
  await sleep(35);
    if (generation !== moveGeneration) return false;
  if (game.getFEN() !== fenBefore) return true;
  if (game.isDragging?.() || !board.isConnected) return false;

  await tap(board, from, generation);
    if (generation !== moveGeneration) return false;
  await sleep(30);
    if (generation !== moveGeneration) return false;
  if (game.getFEN() !== fenBefore) return true;
  if (game.isDragging?.() || !board.isConnected) return false;
  await tap(board, to, generation);
    if (generation !== moveGeneration) return false;
  if (promo) await clickPromotionPiece(promo, turn, game, fenBefore, false, generation);
    if (generation !== moveGeneration) return false;
  await sleep(35);
    if (generation !== moveGeneration) return false;
  return game.getFEN() !== fenBefore;
}

export async function dispatchPremove(uciMove: string, expectedFen?: string): Promise<boolean> {
  const generation = moveGeneration;
  const board = getBoardElement();
  if (!board?.game || !validUci.test(uciMove)) return false;
  const game = board.game;
  if (game.isDragging?.() || !board.isConnected) return false;
  const fenBefore = game.getFEN();
  if (expectedFen !== undefined && fenBefore !== expectedFen) return false;

  for (let waited = 0; waited < 350 && game.isAnimating?.(); waited += 25) {
    await sleep(25);
    if (generation !== moveGeneration) return false;
    const currentFen = game.getFEN();
    if (
      game.isDragging?.() ||
      !board.isConnected ||
      currentFen !== fenBefore ||
      (expectedFen !== undefined && currentFen !== expectedFen)
    ) {
      return false;
    }
  }

  const uci = resolveUciForBoard(board, uciMove);
  const from = squareToClientPoint(board, uci.slice(0, 2), 0.08);
  const to = squareToClientPoint(board, uci.slice(2, 4), 0.08);
  if (!from || !to) return false;
  const promo = uci[4];
  const promoColor = uci[3] === '8' ? 'w' : 'b';
  const queued = () => (game.premoves?.getQueue?.()?.length ?? 0) > 0;
  if (queued()) {
    if (extensionOwnedPremove !== board) return false;
    cancelOnBoard(board);
    extensionOwnedPremove = null;
  }

  await instantDrag(board, from, to, generation);
    if (generation !== moveGeneration) return false;
  if (promo) {
    await clickPromotionPiece(promo, promoColor, game, fenBefore, true, generation);
    if (generation !== moveGeneration) return false;
  }
  await sleep(35);
    if (generation !== moveGeneration) return false;
  if (queued()) { extensionOwnedPremove = board; return true; }
  if (game.getFEN() !== fenBefore) return true;
  if (
    game.isDragging?.() ||
    !board.isConnected ||
    (expectedFen !== undefined && game.getFEN() !== expectedFen)
  ) {
    return false;
  }

  await tap(board, from, generation);
    if (generation !== moveGeneration) return false;
  await sleep(30);
    if (generation !== moveGeneration) return false;
  if (queued()) { extensionOwnedPremove = board; return true; }
  if (game.getFEN() !== fenBefore) return true;
  if (game.isDragging?.() || !board.isConnected) return false;
  await tap(board, to, generation);
    if (generation !== moveGeneration) return false;
  if (promo) {
    await clickPromotionPiece(promo, promoColor, game, fenBefore, true, generation);
    if (generation !== moveGeneration) return false;
  }
  await sleep(35);
    if (generation !== moveGeneration) return false;
  if (queued()) { extensionOwnedPremove = board; return true; }
  return game.getFEN() !== fenBefore;
}

export function cancelExtensionPremove(): void {
  const board = getBoardElement();
  if (board && board === extensionOwnedPremove && board.game?.premoves?.getQueue?.()?.length) cancelOnBoard(board);
  extensionOwnedPremove = null;
}
export function cancelQueuedPremove(): void {
  abortActiveMoves();
  cancelExtensionPremove();
}

function cancelOnBoard(board: ChesscomBoardElement): void {
  const premoves = board.game?.premoves;
  if (premoves?.cancel) {
    premoves.cancel();
    if (!premoves.getQueue?.()?.length) return;
  }
  const rect = board.getBoundingClientRect();
  const cx = rect.left + rect.width * 0.5;
  const cy = rect.top + rect.height * 0.5;
  board.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: 2,
      buttons: 2,
    }),
  );
}
