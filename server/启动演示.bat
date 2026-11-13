@echo off
rem ---------------------------------------------------------------
rem  Time Machine M2 - demo launcher
rem
rem  This file is intentionally ASCII-only.
rem  cmd.exe parses .bat by bytes with the active code page, and
rem  Chinese text here breaks lines apart at runtime (verified: half
rem  a line ends up executed as a command). Every Chinese message is
rem  printed by the node scripts instead.
rem
rem  The actual work is in tools\start_demo.js:
rem    preflight -> start TTS(7788) -> start scheduler(7797)
rem    -> wait for /health -> wait for planning -> print address
rem ---------------------------------------------------------------
chcp 65001 >nul
cd /d "%~dp0"
title Time Machine M2 - demo

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [x] Node.js not found.
  echo      Install Node 18 or newer from https://nodejs.org
  echo      then reopen this window.
  echo.
  pause
  exit /b 1
)

node tools\start_demo.js --ask
set RC=%ERRORLEVEL%

echo.
if not "%RC%"=="0" (
  echo  [x] Launcher exited with code %RC%. See the messages above.
  echo.
)
pause
