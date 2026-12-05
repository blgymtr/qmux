@echo off
rem qmux launcher.
rem   qmux                    starts the hub and opens the browser with a one-time token URL
rem   qmux --port N ...       the same, with hub options
rem   qmux <command> ...      runs a command on the running hub (qmux ls, qmux send-keys -t 1 "dir" Enter)
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH.
  pause
  exit /b 1
)
set "QMUX_ARG1=%~1"
if not defined QMUX_ARG1 goto hub
if "%QMUX_ARG1%"=="--help" goto cli
if "%QMUX_ARG1:~0,2%"=="--" goto hub
:cli
node src\cli.js %*
exit /b %errorlevel%
:hub
node src\server.js %*
if errorlevel 1 pause
