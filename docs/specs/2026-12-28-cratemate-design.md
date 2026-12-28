# Cratemate — Design Specification & Implementation Plan

## Goal Description
Build **`cratemate`** as a brand-new monorepo at `C:\GitHub\cratemate` (leaving `C:\GitHub\chesshook` untouched as reference): a ground-up, clean-room recreation and major upgrade of Chesshook strictly for **Chess.com**.

**Cratemate** uses a **Bridge-First Brain** architecture:
- **`crates/cratemate-bridge` (Rust: `tokio` + `axum` + `shakmaty`)** owns all chess intelligence: multi-engine UCI process orchestration (**Stockfish**, **`nmrugg/Drawfish`**, **Fairy-Stockfish**, custom UCI engines), **`VisibleReality/lichess-worstfish`** `MultiPV` worst-move search, expanded strategies (`best`, `elo_capped`, `drawfish`, `worstfish`, `worst_drawfish`, `equalizer`, `humanized_top_n`, `cccp`, `random`), Polyglot `.bin` opening books, Syzygy endgame tablebases, verified **Automatic Premove** & **Ponder**, **Live Move Quality** classification, and **Multi-Engine Arena** comparison.
- **`packages/extension` (WXT + TypeScript + Preact, Chrome MV3 + Firefox)** provides an event-driven Chess.com adapter (eliminating the legacy 20ms `setInterval` loop), allowlisted puzzle `fetch`/`XHR` interception, humanized Bézier pointer automove/premove, SVG board overlays + Render Threats + Move Quality badges, dual synced UI (**Native Browser Side Panel** + **Collapsible Shadow DOM HUD** + **Docked Eval Bar**), Stealth Panic Hotkey / Legit Mode, Autoqueue, Bot Exploits, and a bundled single-threaded **`Stockfish.wasm`** offline fallback.

---

## User Review Required

> [!IMPORTANT]
> **Engineering Calls Made After Internal Design Review**
> Before approving, please confirm these 7 concrete architectural decisions (all can be changed before coding starts):
> 1. **Single Active / Pinned Tab Ownership**: The Rust bridge serves one active Chess.com tab at a time (auto-following the focused Chess.com tab, with a manual **Pin Tab** toggle in the Side Panel/HUD). Background tabs stay idle unless pinned so multiple tabs never contend for CPU.
> 2. **Strict Unique-Legality `safe` Premove Mode**: To guarantee zero accidental premove hangs if the opponent deviates, `safe` mode approves a ponder premove `my_reply` only when (a) the opponent has 1 legal move, OR (b) `my_reply` is legal after `opp_move` and **illegal after every other legal opponent move** (verified in microseconds via `shakmaty`). Multi-branch risky premoves are reserved for `aggressive` and `low_time` modes.
> 3. **Read-Only `engines.toml` & Strict WS Origin Hardening**: `~/.cratemate/engines.toml` (binary paths, book/Syzygy paths) is managed via file / `cratemate setup` CLI—never writable from WebSocket—and the bridge restricts WebSocket `Origin` strictly to `chrome-extension://` and `moz-extension://` (blocking `https://www.chess.com` page scripts from probing localhost). Runtime UI preferences live in `browser.storage.local`; optional `auth_token` is entered once in extension settings.
> 4. **Async Independent Arena Streaming**: Primary and secondary Arena engines emit independent events (`role: "primary" | "arena"`) so Primary automove never blocks on the slower Arena engine. Arena supports both two distinct engines (e.g., Stockfish vs Drawfish) and two strategies on the same engine ID (spawning a second UCI process and splitting threads automatically).
> 5. **Live Move Quality Scope**: Classifies **both players' moves** by reusing existing Stockfish `MultiPV >= 2` search data whenever present, and running a lightweight capped background Stockfish check (`depth 12` / `200ms` max) when enabled and not in Bullet time scramble (`< 30s`).
> 6. **Bounded Search Default + Continuous Analysis Toggle & Equalizer Width**: When automove is off, searches respect the active time-control profile's depth/time cap by default, with an optional **Continuous Analysis (`go infinite`)** toggle (auto-capped at depth 26 / 30s idle). `equalizer` uses `MultiPV = min(legalMoves, 20)` with the same complete-depth tracker as WorstFish.
> 7. **`cratemate setup` Toolchain Assumption**: `cratemate setup` auto-downloads official Stockfish releases and compiles `nmrugg/Drawfish` using `git`, `g++`, and `mingw32-make`/`make` already on `PATH` (verified present on this machine), while `cratemate doctor` prints exact install instructions if run on a clean machine.
> 8. **License & Upstream Attribution (GitHub Contributors)**: `cratemate` will be licensed **GPL-3.0** (matching `shakmaty`, `en-croissant`, `Drawfish`, `stockfish.js`, and `A.C.A.S`). To surface adapted upstream authors in GitHub's **Contributors** sidebar without dragging in Stockfish's 10k+ commits, we will use:
>    - **Filtered history merges** (`git filter-repo` + `git merge --allow-unrelated-histories`) for directly lifted/adapted source files (`0mlml/chesshook` and any adapted modules from `en-croissant` / `A.C.A.S`), preserving real commit provenance and `git blame`.
>    - **`Co-authored-by:` trailers** (using upstream public git commit emails) on direct cross-language ports (e.g., `VisibleReality` on `worstfish.rs`).
>    - **Standard package/binary management + `THIRD_PARTY_NOTICES.md`** for consumed crates and external engines (`shakmaty`, `shakmaty-syzygy`, `vampirc-uci`, `Stockfish`, `nmrugg/Drawfish`, `nmrugg/stockfish.js`) so git history stays lean.

---

## Upstream Open-Source Reuse Map

| `cratemate` Layer | Upstream Repo / Crate | License | How It Is Reused |
|---|---|---|---|
| **UCI Protocol Parser** | `vampirc/vampirc-uci` | Apache-2.0 | Direct Cargo crate (`vampirc-uci`) replacing custom UCI parser |
| **Chess Rules, Polyglot Hash & Syzygy** | `niklasf/shakmaty` + `niklasf/shakmaty-syzygy` | GPL-3.0 | Direct Cargo crates for legal moves, Polyglot 64-bit Zobrist keys, and WDL/DTZ probing |
| **Rust UCI Pool, Stockfish Downloader & Move Quality** | `franciscoBSalgueiro/en-croissant` | GPL-3.0 | Reference/adapted patterns for `tokio` + `vampirc-uci` process orchestration, OS/CPU Stockfish downloader, and win-probability move quality classification |
| **WorstFish Strategy** | `VisibleReality/lichess-worstfish` | Open Source | Ported `MultiPV = legal_moves` + `min(100ms * N, 10% clock)` worst-move selector in Rust (`worstfish.rs`) |
| **Drawfish Engine** | `nmrugg/Drawfish` | GPL-3.0 | Cloned and compiled natively via `cratemate setup` (not merged into git history) |
| **Offline WASM Fallback** | `nmrugg/stockfish.js` | GPL-3.0 | Single-threaded `stockfish.wasm` worker bundle inside the extension |
| **Chess.com Hooks, TCN, Puzzles & Exploits** | `0mlml/chesshook` (local) | MIT | Filtered history import + cleaned/fixed TypeScript port (`<wc-chess-board>`, `threats()`, `decodeTCN`, puzzle RPC endpoints, Bot Exploits, CCCP) |
| **Board SVG Overlays & MV3 Patterns** | `Psyyke/A.C.A.S` + BetterMint forks | GPL-3.0 | Reference/adapted SVG Multi-PV arrows, Eval Bar, move-quality badge styling, promotion-picker clicks, and MV3 `MAIN`-world messaging |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Browser["Chrome MV3 / Firefox (WXT Extension)"]
        MAIN["chesscom-main.content.ts (MAIN world)<br/>Board Events • Allowlisted fetch/XHR<br/>Bézier Automove & Premove • SVG Overlay"]
        ISO["chesscom-ui.content.ts (ISOLATED world)<br/>Shadow DOM HUD • Docked Eval Bar • Panic Key"]
        BG["background.ts (Service Worker)<br/>WS Client • Tab Ownership • State Sync"]
        SIDE["Native Side Panel<br/>(Shared Preact UI)"]
        WASM["Stockfish.wasm Worker<br/>(Offline Fallback)"]

        MAIN <-->|CustomEvent| ISO
        ISO <-->|runtime.Port| BG
        SIDE <-->|runtime.Port| BG
        BG -.->|Bridge offline| WASM
    end

    subgraph Rust["cratemate-bridge (127.0.0.1:27182)"]
        WS["Axum WS Server<br/>Origin + Token Guard"]
        CORE["Orchestrator & shakmaty<br/>Book • Syzygy • Premove • Quality"]
        STRAT["Strategies<br/>Best • Drawfish • WorstFish • Equalizer<br/>Elo • Top-N • CCCP • Random"]
        POOL["Async UCI Process Pool<br/>Primary + Arena + Quality Slots"]

        WS <--> CORE
        CORE <--> STRAT
        STRAT <--> POOL
    end

    subgraph Engines["Native UCI Binaries (~/.cratemate/engines/)"]
        SF["Stockfish"]
        DF["nmrugg/Drawfish"]
        CUSTOM["Fairy-Stockfish / Custom UCI"]
    end

    BG <==>|"ws://127.0.0.1:27182/ws (JSON v1)"| WS
    POOL <-->|stdio| SF
    POOL <-->|stdio| DF
    POOL <-->|stdio| CUSTOM
```

---

## Proposed Changes

All files below are **[NEW]** inside the brand-new repository `C:\GitHub\cratemate`. No files in `C:\GitHub\chesshook` will be modified.

### Workspace Root & Documentation
#### [NEW] `C:\GitHub\cratemate\Cargo.toml`
Rust workspace manifest declaring `members = ["crates/cratemate-bridge"]`, shared workspace dependencies (`tokio`, `axum`, `serde`, `serde_json`, `toml`, `clap`, `shakmaty`, `shakmaty-syzygy`, `vampirc-uci`, `reqwest`, `tracing`, `thiserror`, `rand`), and release profile settings (`lto = "thin"`, `strip = true`).

#### [NEW] `C:\GitHub\cratemate\LICENSE` & `THIRD_PARTY_NOTICES.md`
**GPL-3.0** license file plus full attribution table listing all upstream projects, crates, licenses, and commit provenance.

#### [NEW] `C:\GitHub\cratemate\package.json` & `pnpm-workspace.yaml`
pnpm monorepo config for `packages/*` with root convenience scripts (`dev:bridge`, `dev:ext`, `build`, `build:firefox`, `typecheck`, `test`).

#### [NEW] `C:\GitHub\cratemate\docs\specs\2026-12-28-cratemate-design.md`
Persisted design specification documenting architecture, protocol, upstream provenance, and engineering calls.

---

### Component 1: Rust Native UCI Bridge (`crates/cratemate-bridge`)

#### [NEW] `crates/cratemate-bridge/src/main.rs`
CLI powered by `clap`:
- `cratemate serve [--config <path>] [--port <u16>]`: loads `engines.toml`, verifies engines, starts Axum WS server on `127.0.0.1:27182/ws`, handles graceful `Ctrl+C` shutdown (sending `quit` and reaping all child UCI processes).
- `cratemate setup [--skip-drawfish] [--skip-stockfish]`: auto-installs Stockfish & compiles `nmrugg/Drawfish`, writes default `~/.cratemate/engines.toml`.
- `cratemate doctor`: checks `git`, `g++`, `mingw32-make`/`make`, `engines.toml`, Polyglot/Syzygy paths, and runs live `uci` → `uciok` probes on every registered engine.
- `cratemate engines list | test <id>`: inspects or benchmarks configured UCI engines.

#### [NEW] `crates/cratemate-bridge/src/config.rs`
Strongly-typed `engines.toml` schema (`ServerConfig`, `BookConfig`, `SyzygyConfig`, `EngineEntry`). Expands `~` paths cleanly on Windows/Unix.

#### [NEW] `crates/cratemate-bridge/src/protocol.rs`
Versioned JSON WebSocket protocol (`protocol_version: 1`):
- **Client → Bridge (`ClientMessage`)**:
  - `Hello { auth_token?: string, client_version: string }`
  - `Analyze { request_id: u64, tab_id: u32, fen: string, history_uci: string[], strategy: StrategySpec, arena?: StrategySpec, clocks?: ClockState, continuous?: bool, premove_mode?: PremoveMode, quality_enabled?: bool }`
  - `Ponder { request_id: u64, tab_id: u32, fen: string, clocks?: ClockState, premove_mode: PremoveMode }`
  - `Stop { tab_id?: u32 }`
  - `ListEngines`
- **Bridge → Client (`ServerMessage`)**:
  - `Ready { protocol_version: 1, engines: EngineSummary[], has_book: bool, has_syzygy: bool }`
  - `EngineInfo { request_id: u64, role: "primary" | "arena" | "ponder", engine_id: string, depth: u16, multipv: u16, score: Score, nps?: u64, time_ms?: u64, pv: string[] }`
  - `Recommendation { request_id: u64, role: "primary" | "arena", engine_id: string, strategy: string, uci_move: string, score?: Score, source: "engine" | "book" | "syzygy" | "heuristic", book_candidates?: BookCandidate[], top_pvs?: PvSummary[] }`
  - `PremoveVerdict { request_id: u64, opp_expected: string, reply_move: string, approved: bool, reason: string, mode: PremoveMode }`
  - `MoveQuality { ply_fen: string, played_uci: string, classification: QualityClass, win_prob_loss: number, best_uci?: string }`
  - `Error { request_id?: u64, code: string, message: string }`

#### [NEW] `crates/cratemate-bridge/src/uci/codec.rs`, `process.rs`, `pool.rs`
- `codec.rs`: thin adapter over `vampirc-uci` (`parse_one` / `UciMessage`) mapping `Info`, `BestMove`, `Id`, `Option`, `UciOk`, and `ReadyOk` into `cratemate`'s typed `Score`/`PvLine` structs (handling `score cp`, `score mate`, `lowerbound`/`upperbound`, `multipv`, and `pv` cleanly without hand-rolled regexes).
- `process.rs`: single async UCI process actor (`tokio::process::Command` with `kill_on_drop(true)` and `CREATE_NO_WINDOW` on Windows so no stray console windows flash). Supports clean cancellation (`stop` + draining until stale `bestmove` arrives before starting next `go`).
- `pool.rs`: manages engine slots (`primary`, `arena`, `quality`), informed by `en-croissant`'s multi-engine process lifecycle. Automatically spawns a secondary process with halved thread count when Arena compares two strategies on the same engine ID, and ensures atomic `request_id` cancellation when a new FEN arrives.

#### [NEW] `crates/cratemate-bridge/src/strategy/` (`mod.rs`, `worstfish.rs`, `equalizer.rs`, `humanized.rs`, `cccp.rs`, `random.rs`)
- **`worstfish.rs`** (also powers `worst_drawfish` when pointed at `engine_id = "drawfish"`):
  - Enumerates all legal moves `N = pos.legal_moves().len()` via `shakmaty`.
  - Sets `MultiPV = N`; budgets `movetime = min(per_move_ms * N, remaining_clock_ms / 10)` (clamped to `[min_ms, max_ms]`, default fallback `1500ms` when untimed).
  - Tracks complete-depth PV maps (`len == N`) and ranks scores from worst to best: `-M1 < -M2 < ... < -cp < 0 < +cp < ... < +M2 < +M1`.
- **`equalizer.rs`**: runs `MultiPV = min(N, 20)` and selects the move minimizing `|eval_cp|` (avoiding forced mates unless all moves are mate).
- **`humanized.rs`**: `MultiPV = top_n` (default 3–5); filters moves within `best_cp - threshold_cp` and samples via temperature-weighted softmax.
- **`cccp.rs`**: faithful, bug-fixed Tom7 Checkmate → Check (if no good capture) → MVV-LVA Capture (fixing original Chesshook's `b.piece` bug) → Center/Advancement Push using `shakmaty`.
- **`random.rs`**: uniform random legal move via `shakmaty`.

#### [NEW] `crates/cratemate-bridge/src/book.rs` & `syzygy.rs`
- `book.rs`: native Polyglot `.bin` binary-search reader using `shakmaty::zobrist::Zobrist64`, returning weighted move pick + top book candidates for board arrows.
- `syzygy.rs`: `shakmaty-syzygy` `Tablebase<Chess>` loader when `[syzygy].paths` is configured, returning instant DTZ-optimal moves and exact WDL eval.

#### [NEW] `crates/cratemate-bridge/src/premove.rs`
- Evaluates opponent-turn ponder results (`opp_move = pv[0]`, `my_reply = pv[1]`):
  - `safe`: verifies via `shakmaty` that either opponent has 1 legal move, OR `my_reply` is legal after `opp_move` and **illegal after every other legal opponent move** (zero accidental premove hangs).
  - `aggressive`: approves `my_reply` when `(pv1_cp - pv2_cp) >= min_gap_cp`.
  - `low_time`: uses `safe` above `threshold_ms`, upgrades to `aggressive` below `threshold_ms` (default `15_000ms`).

#### [NEW] `crates/cratemate-bridge/src/quality.rs`
- Logistic win-probability delta (`wp(cp) = 50 + 50 * (2 / (1 + exp(-0.00368208 * cp)) - 1)`) classifying `brilliant`, `great`, `best`, `excellent`, `good`, `inaccuracy`, `mistake`, `blunder`, with material-sacrifice check for `brilliant`.

#### [NEW] `crates/cratemate-bridge/src/server.rs`
- Axum WebSocket server bound to `127.0.0.1:27182/ws`.
- Enforces `Origin` allowlist (`chrome-extension://`, `moz-extension://`, or absent Origin for local CLI diagnostics — explicitly rejecting `https://www.chess.com`).
- Optional constant-time `auth_token` verification on `Hello`.

#### [NEW] `crates/cratemate-bridge/src/setup.rs`
- Downloads official Stockfish release binary matching host OS/CPU (`avx2` / `sse41-popcnt` / fallback) into `~/.cratemate/engines/`.
- Clones `https://github.com/nmrugg/Drawfish` into `~/.cratemate/src/drawfish` and compiles via `mingw32-make -C src build ARCH=x86-64-modern COMP=mingw` on Windows (fallback `ARCH=x86-64`) or `make` on Unix, copying `drawfish.exe` to `~/.cratemate/engines/`.
- Generates `~/.cratemate/engines.toml` without clobbering existing user customizations unless `--force` is passed.

---

### Component 2: Shared TypeScript Package (`packages/shared`)

#### [NEW] `packages/shared/src/protocol.ts`, `config.ts`, `profiles.ts`, `tcn.ts`
- Mirrors `protocol.rs` discriminated unions strictly.
- Default configuration schema (fixing all original Chesshook key-naming bugs and `Alt+L` hotkey collisions).
- Time-control profile resolver (`bullet`, `blitz`, `rapid`, `daily`, `bot`) auto-tuning depth, movetime, automove delay range, and premove threshold.
- Chess.com TCN move list decoder + square enum converter (tested with unit tests).

---

### Component 3: WXT Browser Extension (`packages/extension`)

#### [NEW] `packages/extension/wxt.config.ts`
- WXT config targeting both Chrome MV3 and Firefox (`@wxt-dev/module-preact`), configuring `sidePanel` / `sidebar_action`, `storage`, `tabs`, `host_permissions` (`https://www.chess.com/*`, `http://127.0.0.1/*`, `ws://127.0.0.1/*`), and bundling static `stockfish.wasm` worker assets cleanly.

#### [NEW] `packages/extension/entrypoints/background.ts`
- Single resilient WebSocket client to `ws://127.0.0.1:27182/ws` with exponential backoff (`500ms` → `10s`) and automatic failover to `src/fallback/wasm-engine.ts` (`Stockfish.wasm` worker).
- Active/Pinned Tab Ownership controller (`activeTabId`, `pinnedTabId`) routing analysis requests and streaming `EngineInfo`, `Recommendation`, `PremoveVerdict`, and `MoveQuality` to both the active tab's Shadow DOM HUD and the Native Side Panel.
- Single source of truth for user config persisted in `browser.storage.local`.

#### [NEW] `packages/extension/entrypoints/chesscom-main.content.ts` (`world: "MAIN"`, `runAt: "document_start"`)
Coordinates the modular Chess.com adapters under `src/chesscom/`:
- `network-hook.ts`: patches `window.fetch` and `XMLHttpRequest` **strictly** on allowlisted puzzle endpoints (`/rpc/chesscom.puzzles.v1.PuzzleService/GetNextRated`, `/service/battle/games/*/puzzles`, `/callback/tactics/rated/next`, `/callback/tactics/challenge/puzzles`) before cloning JSON.
- `board-adapter.ts`: `MutationObserver` for `<wc-chess-board>` SPA navigation + `board.game.on('Move' | 'Load' | 'Reset' | 'GameOver')` event listeners + 250ms drift safety check; extracts FEN, player color, live white/black clocks, increment, time-control category, and game-over state.
- `pointer-driver.ts`: humanized cubic Bézier `PointerEvent` drag/click automove & premove driver with micro-jitter, log-normal complexity-aware thinking delay, promotion modal clicking, and premove cancellation (right-click) when a deeper verdict invalidates a queued premove.
- `overlay-svg.ts`: dedicated `<svg>` overlay locked to `<wc-chess-board>`'s bounding box (synced via `ResizeObserver`) rendering:
  - Opacity-weighted Multi-PV arrows (rank 1 bold → rank N translucent)
  - Dual-color Arena arrows (Primary vs Secondary engine)
  - Dashed Ponder / Premove preview arrow
  - Book candidate arrows
  - Live Move Quality SVG badges on destination squares
- `threats.ts`: Render Threats (pins, undefended, underdefended, mates via `board.game.getJCEGameCopy().threats()`), rendered cleanly on the overlay layer so it never clashes with engine arrows.
- `puzzles.ts`: DOM humanized solver (waiting for board animation completion) + RPC API solver (`SubmitRatedSolution` + `GetNextRated` with `zero`/`legit`/`hour` duration modes).
- `autoqueue.ts`: bug-fixed auto-requeue state machine with bounded retries and resilient Chess.com button selectors.
- `exploits.ts`: Bot Scholar's Mate and Force Draw (guarded to `/play/computer` + turn 1 checks).

#### [NEW] `packages/extension/entrypoints/chesscom-ui.content.ts` (`world: "ISOLATED"`)
- Bridges `MAIN`-world `CustomEvent` channel ↔ `background.ts` `runtime.Port`.
- Mounts the **Collapsible Shadow DOM HUD** + **Docked Vertical Eval Bar** via WXT's `createShadowRootUi` (100% CSS-isolated from Chess.com).
- Global keyboard listener for **Stealth Panic Hotkey** (`Alt+Shift+P`), HUD toggle (`Alt+K`), Clear Arrows (`Alt+X`), and Force Refresh (`Alt+R`) — zero hotkey collisions!

#### [NEW] `packages/extension/entrypoints/sidepanel/` & `src/ui/`
- Shared Preact UI rendered identically in both **Native Browser Side Panel** and **Shadow DOM HUD**:
  - Header: Bridge status pill (`Rust Connected` / `WASM Fallback`), Active/Pin Tab selector, Panic / Legit Mode quick toggle.
  - **Engines Tab**: Primary engine & strategy (`Best`, `Elo-Capped`, `Drawfish`, `WorstFish`, `Worst-Drawfish`, `Equalizer`, `Humanized Top-N`, `CCCP`, `Random`), Elo/Top-N/WorstFish sliders, Continuous Analysis toggle, Book/Syzygy status.
  - **Play & Premove Tab**: Automove toggle, delay curve (`min`/`max`, opening speedup, complexity scaling), Automatic Premove mode (`Off` / `Safe` / `Aggressive` / `Low-Time` + clock threshold), Ponder preview toggle, Auto-detected Time-Control Profile overrides, Autoqueue.
  - **Visuals Tab**: Multi-PV arrow count & colors, Eval Bar toggle, Render Threats toggles/colors, Live Move Quality badges toggle.
  - **Puzzles & Exploits Tab**: Puzzle Solver (DOM / RPC API + time mode), Computer Bot Exploits (Force Scholar's Mate, Force Draw).
  - **Arena & Console Tab**: Secondary Arena engine + strategy selector, live Multi-PV table (depth, score, NPS, SAN/UCI lines), filterable bridge/UCI log viewer.

#### [NEW] `packages/extension/src/fallback/wasm-engine.ts`
- Single-threaded `stockfish.wasm` Web Worker wrapper automatically engaged when the Rust bridge is offline, supporting `best`, `elo_capped`, basic `worstfish`, `cccp`, and `random`.

---

## Verification Plan

### Automated Tests
1. **Rust Bridge Unit & Integration Suite** (`cargo test --workspace` in `C:\GitHub\cratemate`):
   - `uci/codec.rs`: `vampirc-uci` adapter tests for `info` lines with `multipv`, `score cp`, `score mate`, `lowerbound`/`upperbound`, and `bestmove ... ponder ...`.
   - `strategy/worstfish.rs`: complete-depth MultiPV selection, mate score ordering (`-M1 < -M2 < -cp < +M2 < +M1`), time-budget calculation (`min(100ms * N, clock / 10)`), single-legal-move short-circuit.
   - `strategy/equalizer.rs`, `humanized.rs`, `cccp.rs`, `random.rs`: deterministic legality and expected move selection on curated FENs (including regression test for Chesshook's CCCP capture-sort bug).
   - `premove.rs`: strict unique-legality `safe` mode invariant tests — proves premoves are **approved** on unique forced recaptures and **rejected** when a 2nd opponent move can also land on the target square; verifies `aggressive` and `low_time` transitions.
   - `quality.rs`: win-probability curve accuracy and classification boundaries (`brilliant` sacrifice vs `great` vs `blunder`).
   - `book.rs`: Polyglot Zobrist hash match against known starting-position Polyglot hash (`0x463b96181691fc9c`) and binary search on a test `.bin` fixture.
   - `server.rs` + `pool.rs`: end-to-end WebSocket test using a mock UCI script/executable verifying `Origin` rejection for `https://www.chess.com`, acceptance for `chrome-extension://`, single-flight cancellation, and async independent Arena streaming.
2. **TypeScript Shared & Extension Tests** (`pnpm typecheck && pnpm test && pnpm build && pnpm build:firefox` in `C:\GitHub\cratemate`):
   - Vitest unit tests for `tcn.ts` decoding, `profiles.ts` time-control auto-selection, `pointer-driver.ts` Bézier curve bounds & delay clamping, and `protocol.ts` message validation.
   - Clean production builds for both Chrome MV3 (`.output/chrome-mv3`) and Firefox (`.output/firefox-mv2` or `mv3`).
3. **Live Binary Setup & Doctor Verification**:
   - Run `cargo run -- setup` followed by `cargo run -- doctor` to verify Stockfish download, `nmrugg/Drawfish` MinGW build, and live `uci` → `uciok` handshakes for both engines.

### Manual Verification (Chess.com)
1. Start `cratemate serve`, load `.output/chrome-mv3` unpacked in Chrome/Edge, open Chess.com `/play/computer`.
2. Verify both **Native Side Panel** and **Collapsible Shadow DOM HUD** sync live state and display `Bridge: Connected (Rust)`.
3. Switch strategies live (`Best`, `Drawfish`, `WorstFish`, `Worst-Drawfish`, `Equalizer`, `Humanized Top-N`, `CCCP`) and verify Multi-PV arrows, Eval Bar, and Arena dual-color comparison arrows render cleanly over `<wc-chess-board>`.
4. Enable **Humanized Automove** and **Automatic Premove (`Safe`)** against a bot; confirm smooth pointer movement, zero illegal/hanging premoves, and live Move Quality badges.
5. Press **Stealth Panic Hotkey** (`Alt+Shift+P`): verify instant HUD hide, arrow/badge wipe, and Legit Mode engagement.
6. Stop `cratemate serve` mid-game: verify graceful failover to `WASM Fallback` without page reload, and automatic reconnect when `cratemate serve` restarts.
7. Test `/puzzles` (DOM mode) and Bot Exploits (`Force Draw` / `Force Scholar's Mate` on `/play/computer`).
