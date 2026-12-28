import { describe, expect, it } from 'vitest';
import { shouldShowHud } from '../ui/messages';

describe('shouldShowHud', () => {
  const visibleHud = { uiMode: 'hud', hudVisible: true, legitMode: false } as const;

  it('shows the visible HUD in Floating HUD mode', () => {
    expect(shouldShowHud(visibleHud)).toBe(true);
  });

  it('hides the HUD in Side Panel mode', () => {
    expect(shouldShowHud({ ...visibleHud, uiMode: 'sidepanel' })).toBe(false);
  });

  it('hides the HUD when visibility is off', () => {
    expect(shouldShowHud({ ...visibleHud, hudVisible: false })).toBe(false);
  });

  it('hides the HUD in Legit Mode', () => {
    expect(shouldShowHud({ ...visibleHud, legitMode: true })).toBe(false);
  });
});
