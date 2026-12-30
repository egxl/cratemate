import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHintStep, DEFAULT_CONFIG, resolveEffectiveMode, STARTING_FEN } from '@cratemate/shared';
import { getVisibleTabs, resolveActiveTab, shouldMaskLiveLines } from '../ui/App';
import { formatHintReadout, getReviewPreviewBehavior, QUALITY_BADGES } from '../ui/LiveCoachStrip';
import { coordsToSquare, getLegalTargetsFrom, squareToCoords } from '../ui/PracticeBoard';
import { createInitialSharedState } from '../ui/messages';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('App dynamic tabs & live-lines masking', () => {
  it('returns 4 learning tabs when learningMode is active and 5 normal tabs otherwise', () => {
    expect(getVisibleTabs(true)).toEqual(['learn', 'drills', 'engines', 'visuals']);
    expect(getVisibleTabs(false)).toEqual(['engines', 'play', 'visuals', 'puzzles', 'arena']);
  });

  it('falls back cleanly when active tab is hidden by mode switch', () => {
    expect(resolveActiveTab('learn', false)).toBe('engines');
    expect(resolveActiveTab('drills', false)).toBe('engines');
    expect(resolveActiveTab('visuals', false)).toBe('visuals');
    expect(resolveActiveTab('play', true)).toBe('learn');
    expect(resolveActiveTab('engines', true)).toBe('engines');
  });

  it('masks Live Lines when effectiveMode.maskSolutions is true and hint step < 3', () => {
    const state = createInitialSharedState({
      ...DEFAULT_CONFIG,
      learningMode: true,
      learningAutoRelaxAnalysis: true,
    });
    expect(state.learning.effectiveMode.maskSolutions).toBe(true);
    expect(shouldMaskLiveLines(state)).toBe(true);

    // Step 3 unlocks lines
    expect(
      shouldMaskLiveLines({
        learning: { ...state.learning, hintStep: 3 },
      }),
    ).toBe(false);

    // Relaxed on analysis unmasks lines
    const relaxed = resolveEffectiveMode(state.config, 'analysis');
    expect(relaxed.maskSolutions).toBe(false);
    expect(
      shouldMaskLiveLines({
        learning: { ...state.learning, effectiveMode: relaxed, hintStep: 0 },
      }),
    ).toBe(false);
  });
});

describe('LiveCoachStrip hint gating & review display behavior', () => {
  it('strictly gates progressive hint readout by step', () => {
    const s1 = buildHintStep(STARTING_FEN, 'g1f3', { type: 'cp', value: 30 }, { type: 'cp', value: 20 }, 1);
    const s2 = buildHintStep(STARTING_FEN, 'g1f3', { type: 'cp', value: 30 }, { type: 'cp', value: 20 }, 2);
    const s3 = buildHintStep(STARTING_FEN, 'g1f3', { type: 'cp', value: 30 }, { type: 'cp', value: 20 }, 3);

    expect(formatHintReadout(null, 0)).toBeNull();
    expect(formatHintReadout(s3, 0)).toBeNull();

    const r1 = formatHintReadout(s1, 1);
    expect(r1).toContain('Knight (g1)');
    expect(r1).not.toContain('Reason:');
    expect(r1).not.toContain('Best:');

    const r2 = formatHintReadout(s2, 2);
    expect(r2).toContain('Knight (g1)');
    expect(r2).toContain('Reason:');
    expect(r2).not.toContain('Best:');

    const r3 = formatHintReadout(s3, 3);
    expect(r3).toContain('Knight (g1)');
    expect(r3).toContain('Reason:');
    expect(r3).toContain('Best: Nf3');
  });

  it('controls hover/ghost arrow behavior by learningMissedMoveDisplay', () => {
    expect(getReviewPreviewBehavior('hover_card')).toEqual({
      showBestText: true,
      allowHoverArrow: true,
      allowGhostArrow: false,
    });
    expect(getReviewPreviewBehavior('ghost_arrow')).toEqual({
      showBestText: true,
      allowHoverArrow: true,
      allowGhostArrow: true,
    });
    expect(getReviewPreviewBehavior('text_only')).toEqual({
      showBestText: true,
      allowHoverArrow: false,
      allowGhostArrow: false,
    });
  });

  it('maps every quality class to a compact badge glyph', () => {
    expect(QUALITY_BADGES.brilliant).toBe('!!');
    expect(QUALITY_BADGES.blunder).toBe('??');
    expect(Object.keys(QUALITY_BADGES)).toHaveLength(8);
  });
});

describe('PracticeBoard geometry, legal moves & isolation', () => {
  it('maps squares to grid coords and back for both orientations', () => {
    expect(squareToCoords('a8', 'white')).toMatchObject({ col: 0, row: 0 });
    expect(squareToCoords('h1', 'white')).toMatchObject({ col: 7, row: 7 });
    expect(coordsToSquare(0, 0, 'white')).toBe('a8');
    expect(coordsToSquare(7, 7, 'white')).toBe('h1');

    expect(squareToCoords('h1', 'black')).toMatchObject({ col: 0, row: 0 });
    expect(squareToCoords('a8', 'black')).toMatchObject({ col: 7, row: 7 });
    expect(coordsToSquare(0, 0, 'black')).toBe('h1');
    expect(coordsToSquare(7, 7, 'black')).toBe('a8');
  });

  it('filters legal targets from a given square', () => {
    const knightMoves = getLegalTargetsFrom(STARTING_FEN, 'g1').map((m) => m.uci).sort();
    expect(knightMoves).toEqual(['g1f3', 'g1h3']);

    const pawnMoves = getLegalTargetsFrom(STARTING_FEN, 'e2').map((m) => m.uci).sort();
    expect(pawnMoves).toEqual(['e2e3', 'e2e4']);

    expect(getLegalTargetsFrom(STARTING_FEN, 'e7')).toEqual([]);
    expect(getLegalTargetsFrom(STARTING_FEN, null)).toEqual([]);
  });

  it('stays completely isolated from Chess.com DOM/move APIs', () => {
    const src = readFileSync(resolve(__dirname, '../ui/PracticeBoard.tsx'), 'utf8');
    expect(src).not.toMatch(/game\.move\s*\(/);
    expect(src).not.toMatch(/chess\.com/i);
    expect(src).not.toMatch(/wc-chess-board/);
    expect(src).not.toMatch(/cratemate:main-to-iso|cratemate:iso-to-main/);
  });
});
