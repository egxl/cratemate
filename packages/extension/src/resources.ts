import type { CratemateConfig, EngineSummary } from '@cratemate/shared';

export function nativeLimits(cfg: CratemateConfig, engines: EngineSummary[]) {
  const primary = engines.find(e => e.id === cfg.primaryEngineId);
  const arena = cfg.arenaEnabled ? engines.find(e => e.id === cfg.arenaEngineId) : primary;
  return {
    primary,
    split: cfg.arenaEnabled && cfg.primaryEngineId === cfg.arenaEngineId &&
      !['cccp', 'random'].includes(cfg.strategy) && !['cccp', 'random'].includes(cfg.arenaStrategy),
    threads: Math.min(primary?.max_threads ?? 0, arena?.max_threads ?? 0),
    hash: Math.min(primary?.max_hash_mb ?? 0, arena?.max_hash_mb ?? 0),
  };
}

export function nativeOverrides(cfg: CratemateConfig, engines: EngineSummary[]) {
  const limits = nativeLimits(cfg, engines);
  if (!limits.threads || !limits.hash) return {};
  return {
    threads: cfg.nativeThreads == null ? undefined : Math.min(limits.threads, cfg.nativeThreads),
    hash_mb: cfg.nativeHashMb == null ? undefined : Math.min(limits.hash, Math.max(limits.split ? 32 : 16, cfg.nativeHashMb)),
    max_movetime_ms: cfg.nativeMaxMs ?? undefined,
  };
}
