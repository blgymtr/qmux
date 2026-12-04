@echo off
rem qmux launcher: starts the hub and opens the browser with a one-time token URL.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH.
  pause
  exit /b 1
)
node src\server.js %*
if errorlevel 1 pause
