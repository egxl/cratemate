import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeConfig } from '@cratemate/shared';
import { DirectWasmEngine, WasmFallbackEngine } from '../fallback/wasm-engine';
import { nativeOverrides } from '../resources';

afterEach(() => vi.unstubAllGlobals());

describe('engine budgets', () => {
  it('keeps defaults, rejects malformed settings and respects the connected bridge', () => {
    const engine = { id: 'stockfish', name: 'Stockfish', exists: true, path: '', threads: 2, hash_mb: 256 };
    const cfg = normalizeConfig({ nativeThreads: 8, nativeHashMb: 512, nativeMaxMs: 75 });
    expect(nativeOverrides(cfg, [engine])).toEqual({});
    const engines = [{ ...engine, max_threads: 4, max_hash_mb: 256 }];
    expect(nativeOverrides(cfg, engines)).toEqual({ threads: 4, hash_mb: 256, max_movetime_ms: 75 });
    expect(normalizeConfig({ wasmMaxMs: -1, nativeThreads: 2.5 })).toMatchObject({ wasmMaxMs: null, nativeThreads: null });
    expect(nativeOverrides(normalizeConfig({}), engines)).toEqual({});
  });

  it('forwards settings and receives capabilities via the offscreen worker', async () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('chrome', { runtime: {}, offscreen: { hasDocument: async () => true } });
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const addListener = vi.fn();
    vi.stubGlobal('browser', { runtime: { getURL: () => '', sendMessage, onMessage: { addListener } } });
    const cb = { onHash: vi.fn(), onInfo: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
    const engine = new WasmFallbackEngine();
    const resources = { hashMb: 32, maxMs: 100 };
    engine.search('fen', { kind: 'best' }, 500, resources, cb);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    const [msg] = sendMessage.mock.calls[0];
    expect(msg).toMatchObject({ type: 'WASM_SEARCH', resources });
    const hash = { min: 1, max: 512, standard: 16, applied: 32 };
    addListener.mock.calls[0][0]({ target: 'cratemate-bg', type: 'WASM_HASH', searchId: msg.searchId, hash });
    expect(cb.onHash).toHaveBeenCalledWith(hash);
  });

  it.each([true, false])('negotiates WASM hash support (%s), caps time and restores defaults', supported => {
    const sent: string[] = [];
    class FakeWorker {
      onmessage!: (event: { data: string }) => void;
      postMessage(line: string) { sent.push(line); }
    }
    const worker = new FakeWorker();
    vi.stubGlobal('Worker', class { constructor() { return worker; } });
    vi.stubGlobal('browser', { runtime: { getURL: () => '' } });
    const engine = new DirectWasmEngine();
    const cb = { onHash: vi.fn(), onInfo: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
    engine.search('fen', { kind: 'best' }, 500, { hashMb: 256, maxMs: 50 }, cb);
    if (supported) worker.onmessage({ data: 'option name Hash type spin default 16 min 1 max 128' });
    worker.onmessage({ data: 'uciok\nreadyok' });
    expect(sent.at(-1)).toBe('go movetime 50');
    expect(cb.onHash).toHaveBeenCalledWith(supported ? { min: 1, max: 128, standard: 16, applied: 128 } : null);
    worker.onmessage({ data: 'bestmove e2e4' });
    engine.search('fen', { kind: 'best' }, 500, { hashMb: null, maxMs: null }, cb);
    expect(sent.filter(s => s.includes('name Hash'))).toEqual(supported
      ? ['setoption name Hash value 128', 'setoption name Hash value 16'] : []);
    expect(sent.at(-1)).toBe('go movetime 500');
  });
});
