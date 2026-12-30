import { describe, expect, it } from 'vitest';
import { selectCompleteWasmPvs } from '../fallback/wasm-engine';

describe('selectCompleteWasmPvs', () => {
  const entry = (depth: number, move: string) => ({ depth, score: { type: 'cp' as const, value: 0 }, pv: [move] });
  it('selects a complete depth rather than mixing depths', () => {
    const groups = new Map([[10, new Map([[1, entry(10, 'a2a3')], [2, entry(10, 'b2b3')]])], [12, new Map([[1, entry(12, 'c2c3')]])]]);
    expect(selectCompleteWasmPvs(groups, 2).map(pv => pv.depth)).toEqual([10, 10]);
  });
  it('falls back to the deepest exact PV1', () => {
    expect(selectCompleteWasmPvs(new Map([[12, new Map([[1, entry(12, 'c2c3')]])]]), 2).map(pv => pv.pv[0])).toEqual(['c2c3']);
  });
});
import { DirectWasmEngine } from '../fallback/wasm-engine';
import { afterEach, vi } from 'vitest';

describe('DirectWasmEngine', () => {
  class FakeWorker {
    static instances: FakeWorker[] = [];
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor() { FakeWorker.instances.push(this); }
    emit(data: string) { this.onmessage?.({ data }); }
  }
  const callbacks = () => ({ onHash: vi.fn(), onInfo: vi.fn(), onDone: vi.fn(), onError: vi.fn() });
  const strategy = { kind: 'best' } as const;
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); FakeWorker.instances = []; });
  it('ignores bound lines in final PVs and passes the requested MultiPV', () => {
    vi.stubGlobal('browser', { runtime: { getURL: (url: string) => url } });
    vi.stubGlobal('Worker', FakeWorker);
    const engine = new DirectWasmEngine();
    const cb = callbacks();
    engine.search('fen', strategy, 500, { hashMb: null, maxMs: null, multipv: 2 }, cb);
    const worker = FakeWorker.instances[0];
    worker.emit('uciok'); worker.emit('readyok');
    expect(worker.postMessage).toHaveBeenCalledWith('setoption name MultiPV value 2');
    worker.emit('info depth 10 multipv 1 score cp 20 pv e2e4');
    worker.emit('info depth 10 multipv 2 score cp 10 pv d2d4');
    worker.emit('info depth 12 multipv 1 score cp 100 lowerbound pv g1f3');
    worker.emit('bestmove e2e4');
    expect(cb.onDone.mock.calls[0][1].map((pv: { depth: number }) => pv.depth)).toEqual([10, 10]);
    engine.dispose();
  });
  it('recreates a worker that does not finish after stop', () => {
    vi.useFakeTimers();
    vi.stubGlobal('browser', { runtime: { getURL: (url: string) => url } });
    vi.stubGlobal('Worker', FakeWorker);
    const engine = new DirectWasmEngine();
    const first = callbacks(); const second = callbacks();
    engine.search('first', strategy, 500, { hashMb: null, maxMs: null }, first);
    const old = FakeWorker.instances[0]; old.emit('readyok');
    engine.search('second', strategy, 500, { hashMb: null, maxMs: null }, second);
    vi.advanceTimersByTime(1500);
    expect(old.terminate).toHaveBeenCalledOnce();
    const current = FakeWorker.instances[1]; current.emit('readyok');
    old.emit('bestmove a2a3');
    expect(second.onDone).not.toHaveBeenCalled();
    current.emit('bestmove e2e4');
    expect(second.onDone).toHaveBeenCalledOnce();
    engine.dispose();
  });
});
