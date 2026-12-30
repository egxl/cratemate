//! Offline single-threaded `stockfish.wasm` Web Worker fallback.
//! Activates automatically when `cratemate-bridge` WebSocket is disconnected.
//! Supports `best`, `elo_capped`, basic `worstfish`, and delegates `cccp`/`random` to JS.

import type { PvSummary, Score, StrategySpec } from '@cratemate/shared';

export interface WasmHash {
  min: number;
  max: number;
  standard: number;
  applied: number;
}

type Resources = { hashMb: number | null; maxMs: number | null; multipv?: number };

export interface WasmSearchCallbacks {
  onHash: (hash: WasmHash | null) => void;
  onInfo: (info: { depth: number; multipv: number; score: Score; pv: string[]; nps?: number }) => void;
  onDone: (bestMove: string, topPvs: PvSummary[]) => void;
  onError: (err: string) => void;
}

type PendingSearch = {
  fen: string;
  strategy: StrategySpec;
  movetimeMs: number;
  resources: Resources;
  cb: WasmSearchCallbacks;
};

type PvEntry = { depth: number; score: Score; pv: string[] };
export function selectCompleteWasmPvs(groups: Map<number, Map<number, PvEntry>>, count: number): PvSummary[] {
  const depths = [...groups.keys()].sort((a, b) => b - a);
  const complete = depths.find(depth => Array.from({ length: count }, (_, i) => groups.get(depth)?.has(i + 1)).every(Boolean));
  const depth = complete ?? depths.find(d => groups.get(d)?.has(1));
  if (depth === undefined) return [];
  const entries = groups.get(depth)!;
  return (complete === undefined ? [1] : Array.from({ length: count }, (_, i) => i + 1))
    .map(multipv => ({ multipv, ...entries.get(multipv)! }));
}
export class DirectWasmEngine {
  private hash: WasmHash | null = null;
  private worker: Worker | null = null;
  private ready = false;
  private active = false;
  private pvs = new Map<number, Map<number, PvEntry>>();
  private multipv = 1;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private currentCallbacks: WasmSearchCallbacks | null = null;
  private currentStrategy: StrategySpec | null = null;
  private pendingSearch: PendingSearch | null = null;

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const url = browser.runtime.getURL('/wasm/stockfish.js');
      const w = new Worker(url);
      w.onmessage = (ev: MessageEvent<string>) => {
        if (w === this.worker) String(ev.data ?? '').split(/\r?\n/).forEach(line => this.handleLine(line));
      };
      w.onerror = (ev) => {
        const cb = this.pendingSearch?.cb ?? this.currentCallbacks;
        this.dispose();
        cb?.onError(`WASM fallback unavailable: ${ev.message || 'missing wasm/stockfish.js'}`);
      };
      this.worker = w;
      w.postMessage('uci');
      return w;
    } catch (err) {
      const cb = this.pendingSearch?.cb;
      this.dispose();
      cb?.onError(
        `WASM fallback not loaded (${err instanceof Error ? err.message : String(err)})`,
      );
      return null;
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    const option = /^option name Hash type spin default (\d+) min (\d+) max (\d+)/i.exec(trimmed);
    if (option) {
      const [standard, min, max] = option.slice(1).map(Number);
      if (min > 0 && min <= standard && standard <= max) {
        this.hash = { min, max: Math.min(max, 512), standard, applied: standard };
      }
      return;
    }
    if (trimmed === 'uciok') {
      this.worker?.postMessage('isready');
      return;
    }
    if (trimmed === 'readyok') {
      this.ready = true;
      this.startPendingSearch();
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

      if (!parts.includes('lowerbound') && !parts.includes('upperbound')) {
        if (!this.pvs.has(depth)) this.pvs.set(depth, new Map());
        this.pvs.get(depth)!.set(multipv, { depth, score, pv });
      }
      this.currentCallbacks.onInfo({ depth, multipv, score, pv, nps });
      return;
    }
    if (trimmed.startsWith('bestmove ')) {
      this.active = false;
      if (this.drainTimer) clearTimeout(this.drainTimer);
      this.drainTimer = null;
      const cb = this.currentCallbacks;
      this.currentCallbacks = null;
      if (!cb) {
        this.startPendingSearch();
        return;
      }
      const best = trimmed.split(/\s+/)[1] || '';
      const summaries = selectCompleteWasmPvs(this.pvs, this.multipv);
      let chosen = best;
      const kind = this.currentStrategy?.kind;
      if ((kind === 'worstfish' || kind === 'worst_drawfish' || kind === 'equalizer') && summaries.length > 1) {
        const scoreKey = (s: Score) =>
          s.type === 'mate' ? (s.value < 0 ? -1e6 - s.value : 1e6 - s.value) : s.value;
        const rank = (s: Score) => kind === 'equalizer' ? Math.abs(scoreKey(s)) : scoreKey(s);
        const selected = [...summaries].sort((a, b) => rank(a.score) - rank(b.score))[0];
        if (selected?.pv[0]) chosen = selected.pv[0];
      }

      cb.onDone(chosen, summaries);
    }
  }

  search(fen: string, strategy: StrategySpec, movetimeMs: number, resources: Resources, cb: WasmSearchCallbacks): void {
    this.stop();
    this.pendingSearch = { fen, strategy, movetimeMs, resources, cb };
    this.ensureWorker();
    this.startPendingSearch();
  }

  private startPendingSearch(): void {
    const w = this.worker;
    if (!w || !this.ready || this.active || !this.pendingSearch) return;
    const { fen, strategy, movetimeMs, resources, cb } = this.pendingSearch;
    this.pendingSearch = null;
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

    this.multipv = Math.max(1, Math.floor(resources.multipv ?? multipv));
    if (this.hash) {
      const { min, max, standard, applied } = this.hash;
      const value = resources.hashMb == null ? standard : Math.max(min, Math.min(max, resources.hashMb));
      if (value !== applied) {
        w.postMessage(`setoption name Hash value ${value}`);
        this.hash = { ...this.hash, applied: value };
      }
    }
    cb.onHash(this.hash);
    w.postMessage(`setoption name MultiPV value ${this.multipv}`);
    if (strategy.kind === 'elo_capped') {
      w.postMessage('setoption name UCI_LimitStrength value true');
      w.postMessage(`setoption name UCI_Elo value ${Math.min(3190, Math.max(1320, strategy.elo))}`);
    } else {
      w.postMessage('setoption name UCI_LimitStrength value false');
    }
    w.postMessage(`position fen ${fen}`);
    w.postMessage(`go movetime ${Math.min(resources.maxMs ?? 2500, Math.max(150, movetimeMs), 2500)}`);
  }

  stop(): void {
    this.pendingSearch = null;
    if (this.active && this.currentCallbacks) {
      this.worker?.postMessage('stop');
      this.drainTimer = setTimeout(() => {
        const pending = this.pendingSearch;
        this.dispose();
        this.pendingSearch = pending;
        if (pending) this.ensureWorker();
      }, 1500);
    }
    // Wait for this search's bestmove before starting the next one.
    this.currentCallbacks = null;
  }

  isReady(): boolean {
    return this.ready;
  }

  dispose(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    this.worker?.terminate();
    this.worker = null;
    this.hash = null;
    this.ready = false;
    this.active = false;
    this.pendingSearch = null;
    this.currentCallbacks = null;
  }
}

export type WasmOffscreenCommand =
  | { target: 'cratemate-offscreen'; type: 'WASM_SEARCH'; searchId: number; fen: string; strategy: StrategySpec; movetimeMs: number; resources: Resources }
  | { target: 'cratemate-offscreen'; type: 'WASM_STOP'; searchId?: number }
  | { target: 'cratemate-offscreen'; type: 'WASM_DISPOSE' };

export type WasmOffscreenResult = { target: 'cratemate-bg'; searchId: number } & (
  | { type: 'WASM_HASH'; hash: WasmHash | null }
  | { type: 'WASM_INFO'; info: Parameters<WasmSearchCallbacks['onInfo']>[0] }
  | { type: 'WASM_DONE'; bestMove: string; topPvs: PvSummary[] }
  | { type: 'WASM_ERROR'; error: string }
);

const OFFSCREEN_PATH = 'offscreen.html';
let creatingOffscreen: Promise<void> | null = null;

async function createOffscreenIfMissing(): Promise<void> {
  const { chrome, clients } = globalThis as typeof globalThis & {
    chrome?: {
      runtime: {
        getContexts?(filter: { contextTypes: ['OFFSCREEN_DOCUMENT']; documentUrls: string[] }): Promise<unknown[]>;
      };
      offscreen?: {
        createDocument(options: { url: string; reasons: ['WORKERS']; justification: string }): Promise<void>;
        hasDocument?(): Promise<boolean>;
      };
    };
    clients?: { matchAll(): Promise<Array<{ url: string }>> };
  };
  if (!chrome?.offscreen) throw new Error('Chrome offscreen API is unavailable');

  const url = browser.runtime.getURL('/offscreen.html');
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url],
    });
    if (contexts.length > 0) return;
  } else if (chrome.offscreen.hasDocument) {
    if (await chrome.offscreen.hasDocument()) return;
  } else if ((await clients?.matchAll())?.some((client) => client.url === url)) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['WORKERS'],
    justification: 'Run Stockfish WASM fallback engine in a Web Worker when Rust bridge is offline',
  });
}

function ensureOffscreen(): Promise<void> {
  creatingOffscreen ??= createOffscreenIfMissing().finally(() => {
    creatingOffscreen = null;
  });
  return creatingOffscreen;
}

export class WasmFallbackEngine {
  private readonly direct = typeof Worker !== 'undefined' ? new DirectWasmEngine() : null;
  private activeSearchId = Date.now();
  private currentCallbacks: WasmSearchCallbacks | null = null;
  private listening = false;
  private ready = false;

  private readonly onMessage = (message: unknown): void => {
    const msg = message as WasmOffscreenResult | null;
    const cb = this.currentCallbacks;
    if (!cb || msg?.target !== 'cratemate-bg' || msg.searchId !== this.activeSearchId) return;

    switch (msg.type) {
      case 'WASM_HASH':
        cb.onHash(msg.hash);
        break;
      case 'WASM_INFO':
        this.ready = true;
        cb.onInfo(msg.info);
        break;
      case 'WASM_DONE':
        this.ready = true;
        this.currentCallbacks = null;
        cb.onDone(msg.bestMove, msg.topPvs);
        break;
      case 'WASM_ERROR':
        this.ready = false;
        this.currentCallbacks = null;
        cb.onError(msg.error);
        break;
    }
  };

  search(fen: string, strategy: StrategySpec, movetimeMs: number, resources: Resources, cb: WasmSearchCallbacks): void {
    if (this.direct) {
      this.direct.search(fen, strategy, movetimeMs, resources, cb);
      return;
    }
    if (!this.listening) {
      browser.runtime.onMessage.addListener(this.onMessage);
      this.listening = true;
    }

    const searchId = ++this.activeSearchId;
    this.currentCallbacks = cb;
    void ensureOffscreen().then(() => {
      if (searchId !== this.activeSearchId) return;
      return browser.runtime.sendMessage({
        target: 'cratemate-offscreen', type: 'WASM_SEARCH', searchId, fen, strategy, movetimeMs, resources,
      } satisfies WasmOffscreenCommand);
    }).catch((err: unknown) => {
      if (searchId !== this.activeSearchId) return;
      this.ready = false;
      this.currentCallbacks = null;
      cb.onError(`WASM fallback unavailable: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private cancelOffscreen(type: 'WASM_STOP' | 'WASM_DISPOSE'): void {
    const searchId = this.activeSearchId++;
    this.currentCallbacks = null;
    const command: WasmOffscreenCommand = type === 'WASM_STOP'
      ? { target: 'cratemate-offscreen', type, searchId }
      : { target: 'cratemate-offscreen', type };
    void browser.runtime.sendMessage(command)
      .catch(() => { /* The offscreen document may not exist yet. */ });
  }

  stop(): void {
    if (this.direct) this.direct.stop();
    else this.cancelOffscreen('WASM_STOP');
  }

  isReady(): boolean {
    return this.direct?.isReady() ?? this.ready;
  }

  dispose(): void {
    if (this.direct) {
      this.direct.dispose();
      return;
    }
    this.cancelOffscreen('WASM_DISPOSE');
    if (this.listening) browser.runtime.onMessage.removeListener(this.onMessage);
    this.listening = false;
    this.ready = false;
  }
}
