# Third-Party Notices & Attribution

Cratemate is licensed under **GPL-3.0**. It incorporates, adapts, ports, or
orchestrates the following open-source projects and libraries:

| Project / Crate | Author(s) | License | Role in Cratemate |
|---|---|---|---|
| [0mlml/chesshook](https://github.com/0mlml/chesshook) | 0mlml | MIT | Full git history imported via `git subtree` (before porting & cleanup) for `<wc-chess-board>` API hooks, TCN decoding, puzzle RPC endpoints, bot exploits, threat rendering, and CCCP logic |
| [VisibleReality/lichess-worstfish](https://github.com/VisibleReality/lichess-worstfish) | VisibleReality (`visible@duck.com`) | Open Source | WorstFish strategy (`MultiPV = legal_moves`, `min(100ms * N, 10% clock)` time budget, lowest-score selection) ported to Rust in `strategy/worstfish.rs` |
| [franciscoBSalgueiro/en-croissant](https://github.com/franciscoBSalgueiro/en-croissant) | Francisco Salgueiro (`fbsal@proton.me`) | GPL-3.0 | Architecture patterns for async Rust UCI process pool, OS/CPU-aware Stockfish downloader, and win-probability move quality classification |
| [Psyyke/A.C.A.S](https://github.com/Psyyke/A.C.A.S) | Haka (`76921756+Hakorr@users.noreply.github.com`) & contributors | GPL-3.0 | Design reference for SVG Multi-PV arrows, Eval Bar, and Chess.com MV3 overlay patterns |
| [nmrugg/Drawfish](https://github.com/nmrugg/Drawfish) | Nathan Rugg (`nmrugg@gmail.com`) | GPL-3.0 | External Stockfish fork (stalemate = win) cloned and built locally via `cratemate setup` |
| [CSSLab/maia3](https://github.com/CSSLab/maia3) | UofT CSSLab | AGPL-3.0 | External Python/PyTorch human-like UCI engine (5M/23M/79M) installed into `~/.cratemate/venvs/maia3` via `cratemate setup` |
| [nmrugg/stockfish.js](https://github.com/nmrugg/stockfish.js) | Nathan Rugg & Stockfish contributors | GPL-3.0 | Single-threaded WASM engine used for offline browser fallback |
| [official-stockfish/Stockfish](https://github.com/official-stockfish/Stockfish) | Stockfish contributors | GPL-3.0 | Primary native UCI chess engine downloaded via `cratemate setup` |
| [niklasf/shakmaty](https://github.com/niklasf/shakmaty) | Niklas Fiekas | GPL-3.0 | Chess rules, legal move generation, FEN/UCI, and Polyglot Zobrist hashing |
| [niklasf/shakmaty-syzygy](https://github.com/niklasf/shakmaty-syzygy) | Niklas Fiekas | GPL-3.0 | Syzygy WDL/DTZ endgame tablebase probing |
| [vampirc/vampirc-uci](https://github.com/vampirc/vampirc-uci) | Matija Šuklje / vampirc contributors | Apache-2.0 | UCI protocol message parser |
