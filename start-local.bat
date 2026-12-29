@echo off
cd /d "%~dp0"

where node >nul 2>&1
if %ERRORLEVEL% EQU 0 (
  start "" "http://localhost:8000"
  node local-server.mjs
  goto :end
)

where python >nul 2>&1
if %ERRORLEVEL% EQU 0 (
  start "" "http://localhost:8000"
  python -m http.server 8000
  goto :end
)

echo Neither Node.js nor Python was found in PATH.
echo Install Node.js or Python, or host this folder on GitHub Pages.
pause

:end
