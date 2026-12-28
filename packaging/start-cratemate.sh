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
    exit 1
  fi
fi

if [[ -f "./drawfish" && ! -x "./drawfish" ]]; then
  chmod +x "./drawfish"
fi

echo "Checking engines (first run downloads Stockfish automatically)..."
./cratemate setup --if-missing || echo "[warn] Setup reported an error. Starting bridge anyway..."

echo
echo "Bridge running! Keep this terminal open while playing on Chess.com."
echo "Press Ctrl+C to stop."
echo
exec ./cratemate serve
