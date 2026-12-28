@echo off
setlocal
cd /d "%~dp0"
title Cratemate Bridge

echo ========================================
echo   Cratemate Local Chess Engine Bridge
echo ========================================
echo.

if not exist "cratemate.exe" (
    echo [error] cratemate.exe not found in this folder.
    echo         Make sure you extracted the entire zip file first.
    echo.
    pause
    exit /b 1
)

echo Checking engines (first run downloads Stockfish automatically)...
cratemate.exe setup --if-missing
if errorlevel 1 (
    echo.
    echo [warn] Setup reported an error. Starting bridge anyway...
)

echo.
echo Bridge running! Keep this window open while playing on Chess.com.
echo Close this window (or press Ctrl+C) to stop.
echo.
cratemate.exe serve
set EXIT_CODE=%ERRORLEVEL%
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [error] Cratemate bridge stopped with exit code %EXIT_CODE%.
    pause
)
exit /b %EXIT_CODE%
