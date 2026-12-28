export interface HudPosition {
  left: number;
  top: number;
}

export const HUD_POSITION_STORAGE_KEY = 'cratemate.hudPosition.v1';

export function clampHudPosition(
  position: HudPosition,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): HudPosition {
  const maxLeft = Math.max(margin, viewport.width - size.width - margin);
  const maxTop = Math.max(margin, viewport.height - size.height - margin);
  return {
    left: Math.min(maxLeft, Math.max(margin, position.left)),
    top: Math.min(maxTop, Math.max(margin, position.top)),
  };
}

export function parseHudPosition(value: unknown): HudPosition | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<HudPosition>;
  return Number.isFinite(candidate.left) && Number.isFinite(candidate.top)
    ? { left: candidate.left!, top: candidate.top! }
    : null;
}
