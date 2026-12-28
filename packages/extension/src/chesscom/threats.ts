//! Render Threats helper using Chess.com's internal `getJCEGameCopy().threats()`.

import type { ChesscomBoardElement } from './board-adapter';
import type { ThreatOverlay } from './overlay-svg';

export function computeThreats(board: ChesscomBoardElement | null): ThreatOverlay | null {
  try {
    const threats = board?.game?.getJCEGameCopy?.()?.threats?.();
    if (!threats) return null;
    return {
      pins: Array.isArray(threats.pins) ? threats.pins : [],
      undefended: Array.isArray(threats.undefended) ? threats.undefended : [],
      underdefended: Array.isArray(threats.underdefended) ? threats.underdefended : [],
      mates: Array.isArray(threats.mates) ? threats.mates : [],
    };
  } catch {
    return null;
  }
}
