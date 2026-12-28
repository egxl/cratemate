# Cratemate

> **Rust crate + checkmate.** Multi-engine Chess.com assistant that works right inside **Chrome** and **Firefox** (with a built-in **Stockfish 19** browser engine) and optionally connects to a local native bridge for full-strength **Stockfish**, **Drawfish**, **WorstFish**, **Polyglot** opening books, **Syzygy** tablebases, **Safe Premove**, and **Move Quality**.

Licensed under **GPL-3.0**. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for credits and upstream projects.

---

## Download

Get the latest files from the **[Releases page](https://github.com/egxl/cratemate/releases/latest)**:

| What you want | File to download |
|---|---|
| **Chrome, Edge, Brave, Opera, Arc** | `cratemate-chrome-mv3-*.zip` |
| **Firefox (version 128 or newer)** | `cratemate-firefox-mv2-*.zip` |
| **Optional Local Bridge — Windows (64-bit)** | `cratemate-windows-x64-*.zip` |
| **Optional Local Bridge — Linux (64-bit)** | `cratemate-linux-x64-*.zip` |
| **Optional Local Bridge — macOS (Intel)** | `cratemate-macos-x64-*.zip` |
| **Optional Local Bridge — macOS (Apple Silicon M1–M4)** | `cratemate-macos-arm64-*.zip` *(see note below if unavailable)* |

> **Apple Silicon (`arm64`) note:** Download the `cratemate-macos-arm64-*.zip` archive for M1–M4 Macs. If an arm64 archive is unavailable, the browser extension still works with its built-in Stockfish 19 engine; the Intel archive can also run under Rosetta 2.

---

## Part 1: Install the Browser Extension (2 Minutes, No Extra App Needed)

Both browser downloads include a built-in **offline Stockfish 19 (WASM)** engine, so Cratemate works immediately even if you never install the local bridge.

### Option A: Google Chrome (also Edge, Brave, Vivaldi, Opera)
1. Download **`cratemate-chrome-mv3-*.zip`** from the [Releases page](https://github.com/egxl/cratemate/releases/latest).
2. **Unzip** it into a permanent folder (for example, `Documents\Cratemate-Chrome`).
   - *Windows:* right-click the zip -> **Extract All...** -> **Extract**.
   - *macOS:* double-click the zip file.
   - *Important:* do not delete this folder after installing, or Chrome will unload the extension.
3. Open your browser and go to:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
4. Turn on **Developer mode** (toggle switch in the top-right corner).
5. Click **Load unpacked**.
6. Select the **unzipped folder** (the one that contains `manifest.json`).
7. Pin the Cratemate rook icon in your toolbar (puzzle-piece menu -> pin icon).

### Option B: Mozilla Firefox (128+)
1. Download **`cratemate-firefox-mv2-*.zip`** from the [Releases page](https://github.com/egxl/cratemate/releases/latest).
   - You do **not** need to unzip this file for Firefox.
2. Open a new tab and go to `about:debugging`.
3. Click **This Firefox** in the left sidebar.
4. Click **Load Temporary Add-on...**
5. Choose the downloaded **`cratemate-firefox-mv2-*.zip`** file.
6. The Cratemate rook icon will appear in your toolbar.

> **Keeping Cratemate permanently installed in Firefox:** Standard Firefox removes temporary add-ons when you close the browser. Until Cratemate is signed on Mozilla Add-ons (AMO), you have two easy choices:
> - **Quickest:** Reload the zip from `about:debugging` whenever you want to use it (takes ~5 seconds).
> - **Permanent:** Use **Firefox Developer Edition** or **Firefox Nightly**, open `about:config`, search for `xpinstall.signatures.required`, set it to `false`, then install the `.zip` from `about:addons` (gear icon -> **Install Add-on From File...**).

---

## Part 2: Upgrade to Full Strength (Optional Local Bridge)

Install the local bridge for native **Stockfish**, **Drawfish** (stalemate-focused), **WorstFish**, and the three selectable **Maia-3** models (5M, 23M, 79M), plus a **Polyglot** opening book and **Syzygy** endgame tablebases. The packaged bridge runs without a compiler. Maia-3 setup also needs Git and either uv or Python.

### Windows (64-bit)
1. Download **`cratemate-windows-x64-*.zip`** from the [Releases page](https://github.com/egxl/cratemate/releases/latest).
2. **Extract All...** into a folder (for example, `Documents\Cratemate`).
3. Double-click **`Start Cratemate.bat`**.
   - If Windows SmartScreen says *"Windows protected your PC"*, click **More info** -> **Run anyway** (this happens because the binary is not code-signed yet).
4. On the **first launch**, setup automatically installs the bundled **Drawfish** engine, downloads official **Stockfish**, installs **Maia-3** and its 5M, 23M, and 79M models from [CSSLab/maia3](https://github.com/CSSLab/maia3) in an isolated Python environment, downloads a Polyglot opening book and 3–4-piece Syzygy tables, and creates or updates your config. This can take several minutes and requires an internet connection. Setup prefers `uv` with Python 3.12 when available.
5. Keep that window open while playing on Chess.com. Close it (or press `Ctrl+C`) when you're done.

### macOS
1. Download **`cratemate-macos-arm64-*.zip`** (M1–M4 Macs) or **`cratemate-macos-x64-*.zip`** (Intel Macs) from the [Releases page](https://github.com/egxl/cratemate/releases/latest).
2. Double-click the zip to extract it.
3. **Right-click** **`Start Cratemate.command`** -> click **Open** -> click **Open** again.
   - If macOS still blocks the unsigned files, open **Terminal** once and run:
     ```bash
     xattr -dr com.apple.quarantine /path/to/cratemate-macos-*
     ```
     (Drag the extracted folder into Terminal after `com.apple.quarantine ` to fill in the path automatically.)
4. Keep the Terminal window open while playing on Chess.com. Maia-3 setup needs Python 3.12; `uv` is used when available. Setup also downloads a Polyglot opening book and 3–4-piece Syzygy tables. Run `cratemate setup --skip-maia3` to omit Maia-3, or add `--syzygy-5` to include the larger 5-piece tables.

### Linux (64-bit)
1. Download **`cratemate-linux-x64-*.zip`** from the [Releases page](https://github.com/egxl/cratemate/releases/latest).
2. Extract it to a folder.
3. Run `./start-cratemate.sh` (or run `chmod +x start-cratemate.sh cratemate drawfish && ./start-cratemate.sh` if your unzip tool did not preserve execute permissions).
4. Keep the terminal open while playing on Chess.com. Setup installs Maia-3 with Python 3.12 (`uv` is preferred when available) and downloads a Polyglot book plus 3–4-piece Syzygy tables. Run `./cratemate setup --skip-maia3` to omit Maia-3, or add `--syzygy-5` for the larger 5-piece tables.

---

## Using Cratemate on Chess.com

1. Go to [https://www.chess.com](https://www.chess.com) and open a game, bot match, or puzzle.
2. Open the Cratemate **Side Panel** (click the Cratemate toolbar icon) or press **`Alt+K`** to toggle the floating HUD overlay.
3. Check the connection badge:
   - **Bridge connected:** using native engines on `ws://127.0.0.1:27182/ws`.
   - **WASM fallback:** automatically using the built-in browser Stockfish 19 engine.

The **Engine Resources** section in the extension lets you adjust native CPU threads, hash memory, and a search time cap while the bridge is connected. It also exposes WASM hash and search caps when supported. Clear an override or use **Reset native** / **Reset WASM** to return to automatic defaults.

### Keyboard Shortcuts
| Shortcut | Action |
|---|---|
| **`Alt+K`** | Toggle / expand the floating Shadow DOM HUD |
| **`Alt+Shift+P`** | Stealth Panic Mode (hides HUD, wipes overlays, cancels premove, switches to Legit Mode) |
| **`Alt+X`** | Clear board arrows/overlays |
| **`Alt+R`** | Force refresh board state |

---

## Troubleshooting & FAQ

- **Chrome says "Manifest file is missing or unreadable":** Make sure you unzipped the download first, and pick the inner folder containing `manifest.json` (not the `.zip` file).
- **The extension works, but says the bridge is disconnected:** That's normal if you skipped Part 2 — Cratemate automatically uses its built-in **Stockfish 19 WASM** engine. If you *do* want the native bridge, keep `Start Cratemate` running while you play.
- **Firefox removed Cratemate after I closed the browser:** Normal for temporary add-ons in standard Firefox. See the *Keeping Cratemate permanently installed in Firefox* note above.
- **First bridge launch failed to download Stockfish:** Check your internet connection or firewall and double-click `Start Cratemate` again. It skips anything already installed.
- **How do I update?** Download the newest zip from the [Releases page](https://github.com/egxl/cratemate/releases/latest), extract it, and reload the extension in `chrome://extensions` (or `about:debugging`). Your `~/.cratemate/engines.toml` config is preserved.
- **How do I uninstall?**
  - Remove the extension from `chrome://extensions` or `about:debugging`.
  - Delete the extracted folder(s).
  - Optionally delete the `~/.cratemate` folder (contains downloaded engines and `engines.toml`).
- **Are downloads verified?** Every release includes a `SHA256SUMS.txt` file you can check against your downloaded zip files.

---

## For Developers

<details>
<summary>Architecture, CLI commands, and building from source</summary>

### Architecture
- **`crates/cratemate-bridge`**: Local async Rust WebSocket↔UCI bridge (`127.0.0.1:27182/ws`, strict extension-only Origin allowlist, read-only `~/.cratemate/engines.toml`).
- **`packages/shared`**: Shared TypeScript protocol types, config schema, time-control profiles, and Chess.com TCN decoder.
- **`packages/extension`**: WXT + Preact browser extension (Chrome MV3 & Firefox MV2) with synced Native Side Panel + Shadow DOM HUD + Eval Bar, `<wc-chess-board>` adapter, allowlisted puzzle interceptor, Bézier automove, strict `safe` premoves, SVG overlays, Render Threats, Move Quality badges, Bot Exploits, Autoqueue, and offline `Stockfish.wasm` fallback.

### Build & Run Bridge
```powershell
cargo build --release
.\target\release\cratemate.exe setup --if-missing   # installs bundled Drawfish (if present), downloads Stockfish, writes ~/.cratemate/engines.toml
.\target\release\cratemate.exe doctor               # verifies toolchain, config, books, Syzygy, and live UCI handshakes
.\target\release\cratemate.exe serve                # starts ws://127.0.0.1:27182/ws
```

### Build & Package Extensions
```powershell
pnpm install
pnpm fetch:wasm                                     # downloads nmrugg/stockfish.js lite-single fallback
pnpm build                                          # Chrome MV3 -> packages/extension/.output/chrome-mv3
pnpm build:firefox                                  # Firefox MV2 -> packages/extension/.output/firefox-mv2
pnpm --filter @cratemate/extension zip              # Chrome zip
pnpm --filter @cratemate/extension zip:firefox      # Firefox zip
```

### Verification
```powershell
cargo test --workspace
pnpm typecheck
pnpm test:ts
pnpm build
pnpm build:firefox
```

### Automated Releases
Pushing a `v*` tag triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml), which builds both extension zips (with `Stockfish.wasm`), builds `cratemate` and `nmrugg/Drawfish` across Windows x64, Linux x64, macOS x64, and macOS arm64, generates `SHA256SUMS.txt`, and publishes a GitHub Release.

</details>
