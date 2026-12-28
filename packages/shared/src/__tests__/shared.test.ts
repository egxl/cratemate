import { describe, expect, it } from 'vitest';
import { decodeTCN, detectTimeControl, formatScore, scoreToEvalBarPercent, squareEnumToAlgebraic } from '../index';

describe('tcn decoder', () => {
  it('decodes standard Chess.com opening moves (e2e4 = mC)', () => {
    // e2 = file 4 + rank 1*8 = 12 ('m'), e4 = file 4 + rank 3*8 = 28 ('C')
    const decoded = decodeTCN('mC');
    expect(decoded).toEqual([{ from: 'e2', to: 'e4', promotion: null, drop: null }]);
  });

  it('converts SQUARE_E4 enum', () => {
    expect(squareEnumToAlgebraic('SQUARE_E4')).toBe('e4');
    expect(squareEnumToAlgebraic('INVALID')).toBeNull();
  });
});

describe('time control detection', () => {
  it('classifies bullet, blitz, rapid, and bot games', () => {
    expect(detectTimeControl('/play/computer', 300_000, 0)).toBe('bot');
    expect(detectTimeControl('/game/live/1', 60_000, 0)).toBe('bullet');
    expect(detectTimeControl('/game/live/1', 180_000, 2_000)).toBe('blitz');
    expect(detectTimeControl('/game/live/1', 600_000, 0)).toBe('rapid');
    expect(detectTimeControl('/game/daily/1', 86_400_000, 0)).toBe('daily');
  });
});

describe('score formatting & eval bar', () => {
  it('formats centipawn and mate scores', () => {
    expect(formatScore({ type: 'cp', value: 125 })).toBe('+1.25');
    expect(formatScore({ type: 'cp', value: -80 })).toBe('-0.80');
    expect(formatScore({ type: 'mate', value: 3 })).toBe('#3');
    expect(formatScore({ type: 'mate', value: -2 })).toBe('#-2');
  });

  it('maps white-perspective eval bar properly', () => {
    expect(scoreToEvalBarPercent({ type: 'cp', value: 0 }, 'w')).toBeCloseTo(50, 2);
    expect(scoreToEvalBarPercent({ type: 'mate', value: 1 }, 'w')).toBe(100);
    expect(scoreToEvalBarPercent({ type: 'mate', value: 1 }, 'b')).toBe(0);
  });
});
