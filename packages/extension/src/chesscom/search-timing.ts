//! Pure automove search movetime scaler that reserves delay headroom.

import type { CratemateConfig } from '@cratemate/shared';

export function computeSearchMovetimeMs(
  cfg: Pick<
    CratemateConfig,
    'autoMove' | 'autoMoveMaxMs' | 'autoMoveOpeningSpeedup' | 'autoMoveComplexityScaling'
  >,
  profileMovetimeMs: number,
  opts: { plyCount: number; legalMoveCount?: number },
): number {
  if (!cfg.autoMove) {
    return profileMovetimeMs;
  }

  let base =
    cfg.autoMoveMaxMs > 0
      ? Math.min(profileMovetimeMs, Math.max(100, Math.round(cfg.autoMoveMaxMs * 0.7)))
      : Math.min(profileMovetimeMs, 150);

  if (cfg.autoMoveOpeningSpeedup && opts.plyCount < 12) {
    base = Math.min(250, Math.max(100, Math.round(base * 0.35)));
  }

  if (cfg.autoMoveComplexityScaling && opts.legalMoveCount !== undefined && opts.legalMoveCount <= 3) {
    base = Math.max(100, Math.round(base * 0.45));
  }

  return Math.max(100, Math.round(base));
}
