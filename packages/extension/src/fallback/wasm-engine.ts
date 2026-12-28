//! Offline single-threaded `stockfish.wasm` Web Worker fallback.
//! Activates automatically when `cratemate-bridge` WebSocket is disconnected.
//! Supports `best`, `elo_capped`, basic `worstfish`, and delegates `cccp`/`random` to JS.

import type { PvSummary, Score, StrategySpec } from '@cratemate/shared';

export interface WasmSearchCallbacks {
  onInfo: (info: { depth: number; multipv: number; score: Score; pv: string[]; nps?: number }) => void;
  onDone: (bestMove: string, topPvs: PvSummary[]) => void;
  onError: (err: string) => void;
}

export class WasmFallbackEngine {
  private worker: Worker | null = null;
  private ready = false;
  private active = false;
  private pvs = new Map<number, { depth: number; score: Score; pv: string[] }>();
  private currentCallbacks: WasmSearchCallbacks | null = null;
  private currentStrategy: StrategySpec | null = null;

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const url = browser.runtime.getURL('/wasm/stockfish.js' as any);
      const w = new Worker(url);
      w.onmessage = (ev: MessageEvent<string>) => this.handleLine(String(ev.data ?? ''));
      w.onerror = (ev) => {
        this.ready = false;
        this.currentCallbacks?.onError(`WASM fallback unavailable: ${ev.message || 'missing wasm/stockfish.js'}`);
      };
      w.postMessage('uci');
      this.worker = w;
      return w;
    } catch (err) {
      this.currentCallbacks?.onError(
        `WASM fallback not loaded (${err instanceof Error ? err.message : String(err)})`,
      );
      return null;
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === 'uciok') {
      this.ready = true;
      this.worker?.postMessage('isready');
      return;
    }
    if (trimmed.startsWith('info ') && this.currentCallbacks) {
      const parts = trimmed.split(/\s+/);
      const dIdx = parts.indexOf('depth');
      const mIdx = parts.indexOf('multipv');
      const sIdx = parts.indexOf('score');
      const pvIdx = parts.indexOf('pv');
      const npsIdx = parts.indexOf('nps');
      if (dIdx < 0 || sIdx < 0 || pvIdx < 0) return;

      const depth = parseInt(parts[dIdx + 1], 10) || 0;
      const multipv = mIdx >= 0 ? parseInt(parts[mIdx + 1], 10) || 1 : 1;
      const sType = parts[sIdx + 1];
      const sVal = parseInt(parts[sIdx + 2], 10) || 0;
      const score: Score = sType === 'mate' ? { type: 'mate', value: sVal } : { type: 'cp', value: sVal };
      const pv = parts.slice(pvIdx + 1);
      const nps = npsIdx >= 0 ? parseInt(parts[npsIdx + 1], 10) || undefined : undefined;
      if (pv.length === 0) return;

      this.pvs.set(multipv, { depth, score, pv });
      this.currentCallbacks.onInfo({ depth, multipv, score, pv, nps });
      return;
    }
    if (trimmed.startsWith('bestmove ')) {
      this.active = false;
      const best = trimmed.split(/\s+/)[1] || '';
      const summaries: PvSummary[] = [...this.pvs.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([multipv, v]) => ({ multipv, depth: v.depth, score: v.score, pv: v.pv }));

      let chosen = best;
      if (
        (this.currentStrategy?.kind === 'worstfish' || this.currentStrategy?.kind === 'worst_drawfish') &&
        summaries.length > 1
      ) {
        const scoreKey = (s: Score) =>
          s.type === 'mate' ? (s.value < 0 ? -1e6 - s.value : 1e6 - s.value) : s.value;
        const worst = [...summaries].sort((a, b) => scoreKey(a.score) - scoreKey(b.score))[0];
        if (worst?.pv[0]) chosen = worst.pv[0];
      }

      const cb = this.currentCallbacks;
      this.currentCallbacks = null;
      cb?.onDone(chosen, summaries);
    }
  }

  search(fen: string, strategy: StrategySpec, movetimeMs: number, cb: WasmSearchCallbacks): void {
    const w = this.ensureWorker();
    if (!w) return;
    if (this.active) w.postMessage('stop');
    this.pvs.clear();
    this.currentCallbacks = cb;
    this.currentStrategy = strategy;
    this.active = true;

    const multipv =
      strategy.kind === 'worstfish' || strategy.kind === 'worst_drawfish'
        ? 12
        : strategy.kind === 'equalizer'
          ? 8
          : 3;

    w.postMessage(`setoption name MultiPV value ${multipv}`);
    if (strategy.kind === 'elo_capped') {
      w.postMessage('setoption name UCI_LimitStrength value true');
      w.postMessage(`setoption name UCI_Elo value ${Math.min(3190, Math.max(1320, strategy.elo))}`);
    } else {
      w.postMessage('setoption name UCI_LimitStrength value false');
    }
    w.postMessage(`position fen ${fen}`);
    w.postMessage(`go movetime ${Math.max(150, Math.min(movetimeMs, 2500))}`);
  }

  stop(): void {
    if (this.worker && this.active) {
      this.worker.postMessage('stop');
      this.active = false;
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.active = false;
  }
}
