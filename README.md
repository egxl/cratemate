# Cratemate

> **Rust crate + checkmate.** Multi-engine Chess.com toolkit powered by a local async Rust UCI bridge (**Stockfish**, **`nmrugg/Drawfish`**, **`VisibleReality/lichess-worstfish`**, **Arena**, **Polyglot**, **Syzygy**, **Safe Premove**, **Move Quality**) paired with a WXT Chrome MV3 / Firefox extension.

Licensed under **GPL-3.0**. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for upstream credits and provenance.

## Architecture
- **`crates/cratemate-bridge`**: Local async Rust WebSocket↔UCI bridge (`127.0.0.1:27182/ws`, strict extension-only Origin allowlist, read-only `~/.cratemate/engines.toml`).
- **`packages/shared`**: Shared TypeScript protocol types, config schema, time-control profiles, and Chess.com TCN decoder.
- **`packages/extension`**: WXT + Preact browser extension (Chrome MV3 & Firefox) with dual synced **Native Side Panel** + **Collapsible Shadow DOM HUD** + **Docked Eval Bar**, event-driven `<wc-chess-board>` adapter, allowlisted puzzle interceptor, humanized Bézier automove, strict unique-legality `safe` premoves, SVG overlays, Render Threats, Move Quality badges, Bot Exploits, Autoqueue, and offline `Stockfish.wasm` fallback.

## Quick Start

### 1. Build & Set Up Native Engines (Rust)
```powershell
cargo build --release
.\target\release\cratemate.exe setup    # downloads Stockfish, compiles nmrugg/Drawfish, writes ~/.cratemate/engines.toml
.\target\release\cratemate.exe doctor   # verifies toolchain, config, books, Syzygy, and live UCI handshakes
.\target\release\cratemate.exe serve    # starts ws://127.0.0.1:27182/ws
```

### 2. Build & Load Browser Extension (Chrome / Firefox)
```powershell
pnpm install
pnpm build            # Chrome MV3 -> packages/extension/.output/chrome-mv3
pnpm build:firefox    # Firefox    -> packages/extension/.output/firefox-mv2
```
Load `packages/extension/.output/chrome-mv3` via `chrome://extensions` (Developer mode → Load unpacked).

## Hotkeys (Zero Collisions)
- **`Alt+K`**: Toggle / expand Shadow DOM HUD
- **`Alt+Shift+P`**: Stealth Panic Mode (hides HUD, wipes overlays, cancels premove, engages Legit Mode)
- **`Alt+X`**: Clear board overlays
- **`Alt+R`**: Force refresh board state

## Verification
```powershell
cargo test --workspace
pnpm typecheck
pnpm test:ts
pnpm build
pnpm build:firefox
```
