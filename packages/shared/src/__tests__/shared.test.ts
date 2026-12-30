import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  TIME_CONTROL_PROFILES,
  decodeTCN,
  detectTimeControl,
  formatScore,
  normalizeConfig,
  resolvePonderEngineId,
  scoreToEvalBarPercent,
  squareEnumToAlgebraic,
} from '../index';

describe('config normalization', () => {
  it('defaults to the floating HUD', () => {
    expect(DEFAULT_CONFIG.uiMode).toBe('hud');
  });

  it('preserves the side panel mode', () => {
    expect(normalizeConfig({ uiMode: 'sidepanel' }).uiMode).toBe('sidepanel');
  });

  it('falls back to the floating HUD for an invalid stored mode', () => {
    expect(normalizeConfig({ uiMode: 'both' as typeof DEFAULT_CONFIG.uiMode }).uiMode).toBe('hud');
  });

  it('defaults the arena to Drawfish with the best strategy', () => {
    expect(DEFAULT_CONFIG.arenaEngineId).toBe('drawfish');
    expect(DEFAULT_CONFIG.arenaStrategy).toBe('best');
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG);
  });

  it.each([
    ['drawfish', 'best'],
    ['worst_drawfish', 'worstfish'],
  ] as const)('migrates legacy primary strategy %s to %s', (legacy, strategy) => {
    expect(normalizeConfig({ primaryEngineId: 'stockfish', strategy: legacy, arenaStrategy: 'equalizer' }))
      .toEqual({ ...DEFAULT_CONFIG, primaryEngineId: 'drawfish', strategy, arenaStrategy: 'equalizer' });
  });

  it.each([
    ['drawfish', 'best'],
    ['worst_drawfish', 'worstfish'],
  ] as const)('migrates legacy arena strategy %s to %s', (legacy, arenaStrategy) => {
    expect(normalizeConfig({ arenaEngineId: 'stockfish', arenaStrategy: legacy, strategy: 'elo_capped' }))
      .toEqual({ ...DEFAULT_CONFIG, arenaEngineId: 'drawfish', arenaStrategy, strategy: 'elo_capped' });
  });

  it('resolves the active primary engine for ponder/premove analysis', () => {
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'drawfish', strategy: 'best' })).toBe('drawfish');
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'stockfish', strategy: 'drawfish' })).toBe('drawfish');
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'stockfish', strategy: 'worst_drawfish' })).toBe('drawfish');
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'stockfish', strategy: 'best' })).toBe('stockfish');
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'drawfish', strategy: 'cccp' })).toBeUndefined();
    expect(resolvePonderEngineId({ ...DEFAULT_CONFIG, primaryEngineId: 'drawfish', strategy: 'random' })).toBeUndefined();
  });
});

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

  it('uses balanced recommended autoMove delay presets and defaults', () => {
    expect(TIME_CONTROL_PROFILES.bullet).toMatchObject({ autoMoveMinMs: 180, autoMoveMaxMs: 700 });
    expect(TIME_CONTROL_PROFILES.blitz).toMatchObject({ autoMoveMinMs: 400, autoMoveMaxMs: 1800 });
    expect(TIME_CONTROL_PROFILES.rapid).toMatchObject({ autoMoveMinMs: 700, autoMoveMaxMs: 3200 });
    expect(TIME_CONTROL_PROFILES.daily).toMatchObject({ autoMoveMinMs: 1200, autoMoveMaxMs: 4500 });
    expect(TIME_CONTROL_PROFILES.bot).toMatchObject({ autoMoveMinMs: 250, autoMoveMaxMs: 900 });
    expect(DEFAULT_CONFIG.autoMoveMinMs).toBe(400);
    expect(DEFAULT_CONFIG.autoMoveMaxMs).toBe(1800);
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
