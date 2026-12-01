@echo off
setlocal
title Timegrapher

where node.exe >nul 2>&1
if errorlevel 1 (
    echo Install Node.js 20 or later to run Timegrapher.
    pause
    exit /b 1
)

node "%~dp0server.mjs" --open
set "launch_status=%errorlevel%"
if not "%launch_status%"=="0" pause
exit /b %launch_status%
