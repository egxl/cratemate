import { describe, expect, it } from 'vitest';
import { buildBezierPath, computeHumanDelayMs } from '../chesscom/pointer-driver';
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

  it('clamps humanized delays and applies opening speedup', () => {
    const baseCfg = {
      autoMoveMinMs: 400,
      autoMoveMaxMs: 1200,
      autoMoveOpeningSpeedup: true,
      autoMoveComplexityScaling: true,
    };
    const opening = computeHumanDelayMs(baseCfg, { plyCount: 2, legalMoveCount: 20, rng: () => 0.5 });
    const mid = computeHumanDelayMs(baseCfg, { plyCount: 30, legalMoveCount: 40, rng: () => 0.5 });
    expect(opening).toBeLessThan(mid);
    expect(mid).toBeGreaterThanOrEqual(400);
    expect(mid).toBeLessThanOrEqual(1440);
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
