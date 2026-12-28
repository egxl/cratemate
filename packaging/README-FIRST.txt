Cratemate Local Bridge - Quick Start
====================================

1. Extract this ENTIRE zip file into a folder (do not run from inside the zip).
2. Double-click the launcher for your OS:
   - Windows: Start Cratemate.bat
   - macOS:   Right-click "Start Cratemate.command" -> Open
   - Linux:   Run ./start-cratemate.sh in a terminal
3. On first launch, it automatically:
   - Installs the bundled Drawfish engine
   - Downloads the latest official Stockfish engine
   - Attempts to install Maia-3, PyTorch and three models using uv or Python
     and Git. This may take several minutes. If setup fails for Maia-3,
     the other engines can still run.
   - Writes your config to ~/.cratemate/engines.toml
4. Keep the window open while playing on https://www.chess.com.
5. Make sure you also installed the Cratemate browser extension for Chrome or Firefox:
   https://github.com/egxl/cratemate/releases/latest

Note: Even without this bridge running, the browser extension includes an
offline Stockfish.wasm fallback engine.
