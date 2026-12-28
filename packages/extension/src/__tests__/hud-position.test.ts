import { describe, expect, it } from 'vitest';
import { clampHudPosition, parseHudPosition } from '../ui/hud-position';

describe('HUD position', () => {
  it('clamps the saved position to the visible viewport', () => {
    expect(
      clampHudPosition({ left: 900, top: -20 }, { width: 300, height: 200 }, { width: 1000, height: 700 }),
    ).toEqual({ left: 692, top: 8 });
  });

  it('keeps a visible margin when the HUD is larger than the viewport', () => {
    expect(
      clampHudPosition({ left: 300, top: 300 }, { width: 1200, height: 900 }, { width: 800, height: 600 }),
    ).toEqual({ left: 8, top: 8 });
  });

  it('parses only finite stored coordinates', () => {
    expect(parseHudPosition({ left: 12, top: 34 })).toEqual({ left: 12, top: 34 });
    expect(parseHudPosition({ left: Infinity, top: 34 })).toBeNull();
    expect(parseHudPosition(null)).toBeNull();
  });
});
