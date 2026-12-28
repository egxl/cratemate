# Maia-3 Engine Integration — Design Spec

## Intent & Goal
Add [`CSSLab/maia3`](https://github.com/CSSLab/maia3) as a first-class external chess engine family in Cratemate alongside `stockfish` and `drawfish`, exposing all three released model variants (`maia3-5m`, `maia3-23m`, `maia3-79m`) as independent selectable engines in both Primary and Arena dropdowns.

## Constraints & Upstream Findings
- **Runtime:** Python/PyTorch UCI package (`requires-python >= 3.10`, dependencies: `huggingface-hub>=0.23`, `numpy`, `python-chess`, `torch`). No standalone native binary exists.
- **License:** **AGPL-3.0**. Keep `maia3` external under `~/.cratemate/venvs/maia3` (same pattern as `Stockfish` and `nmrugg/Drawfish`), never vendored into this GPL-3.0 repository.
- **Host hardware:** Windows x64, Intel Iris Xe Graphics (no NVIDIA GPU → CPU-only PyTorch), 16 GB RAM, `uv 0.12.17` installed, system Python 3.14.7. Using `uv venv --python 3.12` avoids Python 3.14 PyTorch wheel gaps.
- **Hugging Face checkpoints** (`maia3/model_registry.py`):
  - `maia3-5m` → `UofTCSSLab/Maia3-5M` / `maia3-5m.pt`
  - `maia3-23m` → `UofTCSSLab/Maia3-23M` / `maia3-23m.pt`
  - `maia3-79m` → `UofTCSSLab/Maia3-79M` / `maia3-79m.pt`
  - Pre-cache explicitly with `--model` flags (not `--all`) to skip `maia3-3m-ablation`.
- **UCI protocol differences** (`maia3/uci.py`):
  - Advertises: `Elo` (`0–5000`, default `1500`), `SelfElo`, `OppoElo`, `Temperature` (presets pass `--temperature 0`), `TopP` (`1.0`), `MultiPV` (`1–20`, default `5`).
  - Does **not** advertise `Threads`, `Hash`, `SyzygyPath`, `UCI_LimitStrength`, or `UCI_Elo`.
  - Lazy loading: `uci` returns `uciok` after Python/`torch` import; `isready` loads the full PyTorch checkpoint into RAM.
  - Emits `info depth 1 multipv <rank> score cp <cp> wdl <w> <d> <l> pv <uci>` (single-ply PV per candidate).

## Non-Goals & Anti-Goals
- No vendoring of `maia3` source or model weights in git.
- No browser WASM port (`maia3-js` / ONNX) in this change.
- Do not overwrite existing `stockfish`, `drawfish`, `book`, `syzygy`, or custom `[[engines]]` entries in `~/.cratemate/engines.toml`.
- Do not download `maia3-3m-ablation`.

## Approaches Considered
1. **Local setup only (`engines.toml` edit):** Lowest code change, but `elo_capped` silently does nothing, cold-start `6s`/`5s` timeouts fail on CPU, and `cratemate setup` does not install Maia-3. *(Rejected by user.)*
2. **Single `maia3` engine entry:** One dropdown item, manual model swap in `engines.toml`. *(Rejected by user.)*
3. **Full first-class integration with 3 separate entries (`maia3-5m`, `maia3-23m`, `maia3-79m`):** *(Selected.)* Clean venv install via `cratemate setup`, native `Elo` option support, safe startup timeouts, accurate UI Elo bounds, and independent Primary/Arena selection.

## Design

### 1. Config (`crates/cratemate-bridge/src/config.rs`)
- Add helper `maia3_engine_binary(size: &str) -> PathBuf` resolving `~/.cratemate/venvs/maia3/Scripts/maia3-{size}.exe` (Windows) or `~/.cratemate/venvs/maia3/bin/maia3-{size}` (Unix).
- Append default `EngineEntry` items to `BridgeConfig::default()` for:
  - `maia3-5m` (`Maia-3 (5M)`)
  - `maia3-23m` (`Maia-3 (23M)`)
  - `maia3-79m` (`Maia-3 (79M)`)
- Keep `threads` / `hash_mb` fields populated for schema compatibility (`process.rs` already guards with `has_option`).

### 2. Setup & Doctor (`crates/cratemate-bridge/src/setup.rs`, `main.rs`)
- Add `skip_maia3: bool` to `SetupOptions` and `--skip-maia3` CLI flag on `cratemate setup`.
- `install_maia3()`:
  1. Create isolated Python 3.12 venv at `~/.cratemate/venvs/maia3` using `uv` (preferred, with `--python 3.12`) or fallback `py -3`/`python3 -m venv`.
  2. Install CPU PyTorch (`torch` from PyTorch CPU index on non-CUDA hosts, or default pip wheel when GPU is present) and `git+https://github.com/CSSLab/maia3.git`.
  3. Run `maia3-cache --model maia3-5m --model maia3-23m --model maia3-79m` to pre-download all 3 Hugging Face checkpoints.
  4. Verify all 3 launcher binaries exist.
- Add `patch_config_engines(cfg, entries)` to append missing `maia3-*` entries to an existing `engines.toml` without modifying existing entries.
- Update `cratemate doctor` to check `uv` (optional) / Python venv presence and probe configured `maia3-*` engines with the extended timeouts.

### 3. UCI Process & Codec (`crates/cratemate-bridge/src/uci/process.rs`, `codec.rs`)
- Raise `handshake()` timeout from `6s` to `30s` (Python + `torch` import).
- Raise `is_ready()` timeout from `5s` to `120s` (PyTorch CPU checkpoint load for `79m`).
- Update `set_elo(elo: Option<u16>)`:
  - If engine advertises `UCI_LimitStrength` or `UCI_Elo`, keep existing Stockfish behavior.
  - Else if engine advertises `Elo`:
    - `Some(target)` → `setoption name Elo value <target>` (sets both `SelfElo` and `OppoElo` in Maia-3).
    - `None` → leave Maia-3's `Elo` unchanged (do not fail or spam unsupported options).
- Verify `parse_line()` in `codec.rs` extracts `depth`, `multipv`, `score cp`, and `pv` from Maia-3's `info depth 1 multipv 1 score cp 20 wdl 400 200 400 pv e2e4` lines; add a fallback/fix if `vampirc-uci` rejects or skips `wdl`.
- Also track `current_elo` cleanly when `Elo` is used.

### 4. Extension UI (`packages/extension/src/ui/App.tsx`)
- Primary dropdown already renders all `state.engines` dynamically; add fallback defaults only when bridge is offline? Keep offline fallback list concise (`stockfish`, `drawfish`, `maia3-5m`, `maia3-23m`, `maia3-79m`? — mark or show all 3 Maia-3 variants cleanly).
- Arena dropdown: show `(missing)` consistently for any engine with `exists === false` (not just `drawfish`).
- Elo input under `elo_capped`: when active primary engine starts with `maia3-`, adjust `min={600} max={2600}` and label `Target Elo (Maia-3)`; keep `1320–3190` for Stockfish/Drawfish.
- Update strategy option label from `Elo-Capped (UCI_Elo)` to `Elo-Capped (UCI_Elo / Maia-3)`.
- Note: `packages/extension/src/ui/App.tsx` does not restrict `engine_id`; `server.rs` already resolves any configured ID from `engines.toml`.

### 5. Attribution (`THIRD_PARTY_NOTICES.md`)
- Add `CSSLab/maia3` (`AGPL-3.0`) row describing external install via `cratemate setup`.

## Builder Decisions (My Calls)
- Use `uv` with Python 3.12 and PyTorch CPU wheel (`https://download.pytorch.org/whl/cpu`) since this PC has no NVIDIA GPU.
- Use `maia3-*` launcher executables directly in `engines.toml` (no `.bat` wrapper needed on Windows).
- Leave `useBook` controlled by the user toggle (do not silently disable Polyglot book for Maia-3).

## Verification Plan
1. Unit tests (`cargo test --workspace`):
   - `codec.rs`: parses Maia-3 `info ... wdl ... pv ...` line.
   - `config.rs`: default config includes `maia3-5m`, `maia3-23m`, `maia3-79m` with OS-appropriate paths.
   - `setup.rs`: `patch_config_engines` appends missing entries without clobbering existing engines/options.
   - `process.rs`: `set_elo` option selection logic (unit-tested or verified against mock/real `maia3-5m`).
2. TypeScript checks (`pnpm typecheck && pnpm test:ts && pnpm build`).
3. Live local install:
   - Run `cratemate setup --skip-stockfish --skip-drawfish --skip-book --skip-syzygy` (or run `cargo run -- setup --if-missing` to install Maia-3 without re-downloading existing assets).
   - Run `cargo run -- doctor` and verify `uciok` + `readyok` for `maia3-5m`, `maia3-23m`, and `maia3-79m`.
   - Confirm `~/.cratemate/engines.toml` retains existing `stockfish`, `drawfish`, `book`, and `syzygy` entries alongside all 3 Maia-3 entries.
   - Quick live smoke test: send `position startpos` + `setoption name Elo value 1200` + `setoption name MultiPV value 3` + `go movetime 1000` to `maia3-5m` and verify valid `info` + `bestmove`.
