export type TimeControlCategory = 'bullet' | 'blitz' | 'rapid' | 'daily' | 'bot';

export interface TimeControlProfile {
  category: TimeControlCategory;
  label: string;
  defaultMovetimeMs: number;
  defaultDepth: number;
  autoMoveMinMs: number;
  autoMoveMaxMs: number;
  premoveLowTimeMs: number;
  worstfishMaxMs: number;
}

export const TIME_CONTROL_PROFILES: Record<TimeControlCategory, TimeControlProfile> = {
  bullet: {
    category: 'bullet',
    label: 'Bullet',
    defaultMovetimeMs: 250,
    defaultDepth: 10,
    autoMoveMinMs: 180,
    autoMoveMaxMs: 700,
    premoveLowTimeMs: 18000,
    worstfishMaxMs: 900,
  },
  blitz: {
    category: 'blitz',
    label: 'Blitz',
    defaultMovetimeMs: 650,
    defaultDepth: 14,
    autoMoveMinMs: 400,
    autoMoveMaxMs: 1800,
    premoveLowTimeMs: 15000,
    worstfishMaxMs: 2000,
  },
  rapid: {
    category: 'rapid',
    label: 'Rapid',
    defaultMovetimeMs: 1400,
    defaultDepth: 18,
    autoMoveMinMs: 700,
    autoMoveMaxMs: 3200,
    premoveLowTimeMs: 12000,
    worstfishMaxMs: 3500,
  },
  daily: {
    category: 'daily',
    label: 'Daily',
    defaultMovetimeMs: 3000,
    defaultDepth: 22,
    autoMoveMinMs: 1200,
    autoMoveMaxMs: 4500,
    premoveLowTimeMs: 10000,
    worstfishMaxMs: 5000,
  },
  bot: {
    category: 'bot',
    label: 'Bot / Analysis',
    defaultMovetimeMs: 900,
    defaultDepth: 15,
    autoMoveMinMs: 250,
    autoMoveMaxMs: 900,
    premoveLowTimeMs: 15000,
    worstfishMaxMs: 2500,
  },
};

/**
 * Classify Chess.com time control using standard estimated duration (base + 40 * inc).
 * `baseTimeMs` and `incrementMs` are in milliseconds.
 */
export function detectTimeControl(
  pathname: string,
  baseTimeMs?: number,
  incrementMs = 0,
): TimeControlCategory {
  if (pathname.startsWith('/play/computer') || pathname.startsWith('/analysis')) {
    return 'bot';
  }
  if (!baseTimeMs || baseTimeMs <= 0) {
    return 'rapid';
  }
  const estimatedSeconds = (baseTimeMs + 40 * incrementMs) / 1000;
  if (estimatedSeconds < 180) return 'bullet';
  if (estimatedSeconds < 600) return 'blitz';
  if (estimatedSeconds <= 14400) return 'rapid';
  return 'daily';
}
