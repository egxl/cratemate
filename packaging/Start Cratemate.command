#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"

echo "========================================"
echo "  Cratemate Local Chess Engine Bridge"
echo "========================================"
echo

if [[ ! -x "./cratemate" ]]; then
  if [[ -f "./cratemate" ]]; then
    chmod +x "./cratemate"
  else
    echo "[error] cratemate binary not found in this folder."
    echo "        Make sure you extracted the entire zip file first."
    read -r -p "Press Enter to close..." _
    exit 1
  fi
fi

if [[ -f "./drawfish" && ! -x "./drawfish" ]]; then
  chmod +x "./drawfish"
fi

echo "Checking engines (first run downloads Stockfish automatically)..."
./cratemate setup --if-missing || echo "[warn] Setup reported an error. Starting bridge anyway..."

echo
echo "Bridge running! Keep this window open while playing on Chess.com."
echo "Close this window (or press Ctrl+C) to stop."
echo
./cratemate serve
EXIT_CODE=$?
if [[ $EXIT_CODE -ne 0 ]]; then
  echo
  echo "[error] Cratemate bridge stopped with exit code $EXIT_CODE."
  read -r -p "Press Enter to close..." _
fi
exit $EXIT_CODE
