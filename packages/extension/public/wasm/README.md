Optional offline WASM fallback assets.

Place a single-threaded `stockfish.js` (and companion `stockfish.wasm`, e.g., from `nmrugg/stockfish.js` `lite-single` build) in this folder so the extension can run Stockfish in a Web Worker when `cratemate-bridge` is stopped.
