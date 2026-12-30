import { DirectWasmEngine } from '../../src/fallback/wasm-engine';
import type { WasmOffscreenCommand, WasmOffscreenResult } from '../../src/fallback/wasm-engine';

const engine = new DirectWasmEngine();
let activeSearchId: number | null = null;

function sendResult(result: WasmOffscreenResult): void {
  void browser.runtime.sendMessage(result).catch(() => { /* Background may have restarted. */ });
}

browser.runtime.onMessage.addListener((message: unknown, _sender: unknown, sendResponse?: (response: boolean) => void) => {
  const msg = message as WasmOffscreenCommand | null;
  if (msg?.target !== 'cratemate-offscreen') return;

  switch (msg.type) {
    case 'WASM_SEARCH': {
      const { searchId, fen, strategy, movetimeMs } = msg;
      activeSearchId = searchId;
      const reply = { target: 'cratemate-bg', searchId } as const;
      engine.search(fen, strategy, movetimeMs, msg.resources, {
        onHash: (hash) => sendResult({ ...reply, type: 'WASM_HASH', hash }),
        onInfo: (info) => sendResult({ ...reply, type: 'WASM_INFO', info }),
        onDone: (bestMove, topPvs) => sendResult({ ...reply, type: 'WASM_DONE', bestMove, topPvs }),
        onError: (error) => sendResult({ ...reply, type: 'WASM_ERROR', error }),
      });
      break;
    }
    case 'WASM_STOP':
      if (msg.searchId === undefined || msg.searchId === activeSearchId) {
        engine.stop();
        activeSearchId = null;
      }
      break;
    case 'WASM_DISPOSE':
      engine.dispose();
      break;
  }
  sendResponse?.(true);
});
