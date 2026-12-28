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

  // Box-Muller sample mapped onto skewed [min, max]
  const u1 = Math.max(1e-6, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const norm = Math.min(1, Math.max(0, 0.35 + z * 0.2));
  let target = min + (max - min) * norm;

  if (cfg.autoMoveOpeningSpeedup && opts.plyCount < 10) {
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

const sleep = (ms: number) => new Promise<void>((res) => (ms <= 0 ? res() : setTimeout(res, ms)));

async function clickPromotionPiece(pieceChar: string): Promise<boolean> {
  const targetClass = pieceChar.toLowerCase();
  const selectors = [
    `.promotion-window .promotion-piece.w${targetClass}`,
    `.promotion-window .promotion-piece.b${targetClass}`,
    `.promotion-window [class*="${targetClass}"]`,
  ];
  for (let attempt = 0; attempt < 10; attempt++) {
    for (const sel of selectors) {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (el) {
        el.click();
        return true;
      }
    }
    await sleep(25);
  }
  return false;
}

export async function dispatchHumanizedMove(uciMove: string, instant = false): Promise<boolean> {
  const board = getBoardElement();
  if (!board?.game || uciMove.length < 4) return false;

  const fromSq = uciMove.slice(0, 2);
  const toSq = uciMove.slice(2, 4);
  const promo = uciMove.length > 4 ? uciMove[4] : undefined;

  // On computer/analysis pages, direct move API handles promotions cleanly when instant.
  const isLocalBoard = ['/play/computer', '/analysis'].some((p) =>
    window.location.pathname.startsWith(p),
  );
  if (isLocalBoard && promo) {
    board.game.move({ from: fromSq, to: toSq, promotion: promo, animate: true, userGenerated: true });
    return true;
  }

  const from = squareToClientPoint(board, fromSq, instant ? 0.08 : 0.25);
  const to = squareToClientPoint(board, toSq, instant ? 0.08 : 0.25);
  if (!from || !to) return false;

  const mkEvent = (type: string, pt: Point, buttons = 1, button = 0) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: pt.x,
      clientY: pt.y,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button,
      buttons,
    });

  if (instant) {
    board.dispatchEvent(mkEvent('pointerdown', from, 1, 0));
    await sleep(20);
    board.dispatchEvent(mkEvent('pointerup', to, 0, 0));
  } else {
    const steps = 6 + Math.floor(Math.random() * 6);
    const path = buildBezierPath(from, to, steps);
    board.dispatchEvent(mkEvent('pointermove', from, 0, 0));
    await sleep(12 + Math.random() * 14);
    board.dispatchEvent(mkEvent('pointerdown', from, 1, 0));
    await sleep(35 + Math.random() * 55);
    for (let i = 1; i < path.length; i++) {
      board.dispatchEvent(mkEvent('pointermove', path[i], 1, 0));
      await sleep(8 + Math.random() * 9);
    }
    board.dispatchEvent(mkEvent('pointerup', to, 0, 0));
  }

  if (promo) {
    const clicked = await clickPromotionPiece(promo);
    if (!clicked && isLocalBoard) {
      board.game.move({ from: fromSq, to: toSq, promotion: promo, animate: false, userGenerated: true });
    }
  }
  return true;
}

/** Cancel any queued Chess.com premove by right-clicking on the board. */
export function cancelQueuedPremove(): void {
  const board = getBoardElement();
  if (!board) return;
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
