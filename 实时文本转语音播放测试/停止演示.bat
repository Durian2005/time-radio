@echo off
rem ---------------------------------------------------------------
rem  Time Machine M2 - stop demo services
rem
rem  ASCII-only on purpose (see the note in the launcher .bat).
rem  Stops whatever node is listening on 7788 / 7797.
rem  tools\stop_ports.js refuses to kill a non-node process,
rem  so an unrelated program holding those ports stays alive.
rem ---------------------------------------------------------------
chcp 65001 >nul
cd /d "%~dp0"
title Time Machine M2 - stop

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [x] Node.js not found. Nothing to stop from here.
  echo.
  pause
  exit /b 1
)

node tools\stop_ports.js

echo.
pause
