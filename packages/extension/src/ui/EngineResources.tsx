import type { CratemateConfig } from '@cratemate/shared';
import { nativeLimits, nativeOverrides } from '../resources';
import type { SharedState } from './messages';

type Props = { state: SharedState; update: (patch: Partial<CratemateConfig>) => void };
type Key = 'nativeThreads' | 'nativeHashMb' | 'nativeMaxMs' | 'wasmHashMb' | 'wasmMaxMs';

export function EngineResources({ state, update }: Props) {
  const cfg = state.config;
  const limits = nativeLimits(cfg, state.engines);
  const native = nativeOverrides(cfg, state.engines);
  const available = state.bridgeConnected && !!limits.threads && !!limits.hash;
  const hash = state.wasmHash;
  const threads = native.threads ?? limits.primary?.threads ?? 1;
  const memory = native.hash_mb ?? limits.primary?.hash_mb ?? 16;
  const field = (key: Key, label: string, min: number, max: number, fallback?: number, disabled = false) => (
    <div class="cm-row">
      <label for={key}>{label}</label>
      <input id={key} class="cm-input" type="number" min={min} max={max} step={1}
        key={String(cfg[key])} disabled={disabled} defaultValue={cfg[key] ?? ''}
        placeholder={String(fallback ?? 'Auto')} title={disabled ? 'Unavailable' : `${min}–${max}. Clear to reset.`}
        onChange={e => {
          const input = e.currentTarget;
          if (input.value === '') update({ [key]: null });
          else {
            const value = Math.min(max, Math.max(min, Math.round(input.valueAsNumber)));
            input.value = String(value);
            update({ [key]: value });
          }
        }} />
    </div>
  );
  return (
    <details class="cm-group">
      <summary class="cm-group-title" style={{ cursor: 'pointer' }}>Engine Resources</summary>
      <div class="cm-row">
        <strong>Rust bridge{state.backend === 'rust' && ' · Active'}</strong>
        <button class="cm-btn subtle" onClick={() => update({ nativeThreads: null, nativeHashMb: null, nativeMaxMs: null })}>Reset native</button>
      </div>
      <div class="cm-hint">{available
        ? `${limits.primary?.name} · ${limits.split ? Math.max(1, Math.floor(threads / 2)) : threads} threads · ${limits.split ? Math.max(16, Math.floor(memory / 2)) : memory} MB hash${limits.split ? " per slot" : ""}`
        : state.bridgeConnected ? 'Select a supported engine and update the bridge to enable controls.' : 'Connect the bridge to configure native resources.'}</div>
      {available && cfg.arenaEnabled && <div class="cm-hint">{limits.split
        ? 'Budget shared across two slots. Minimum 1 thread and 16 MB per slot.'
        : 'Overrides apply to each engine separately.'}</div>}
      {field('nativeThreads', 'CPU threads', 1, limits.threads, limits.primary?.threads, !available)}
      {field('nativeHashMb', 'Hash (MB)', limits.split ? 32 : 16, limits.hash, limits.primary?.hash_mb, !available)}
      {field('nativeMaxMs', 'Search cap (ms)', 1, 60000, undefined, !available)}
      <div class="cm-row">
        <strong>WASM{state.backend === 'wasm' && ' · Active'}</strong>
        <button class="cm-btn subtle" onClick={() => update({ wasmHashMb: null, wasmMaxMs: null })}>Reset WASM</button>
      </div>
      <div class="cm-hint">1 thread · {hash ? `${hash.applied} MB hash at last search` :
        hash === null ? 'Hash adjustment unsupported' : 'Hash limits available after first WASM search'}</div>
      {field('wasmHashMb', 'Hash (MB)', hash?.min ?? 1, hash?.max ?? 512, hash?.standard, !hash)}
      {field('wasmMaxMs', 'Search cap (ms)', 1, 2500, 2500)}
      <div class="cm-hint">Caps only shorten searches. Clear a field to restore its default.</div>
    </details>
  );
}
