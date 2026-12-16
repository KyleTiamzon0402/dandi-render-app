@echo off
cd /d %~dp0
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this laptop.
  echo Tell Dandi exactly this: "Node not found"
  pause
  exit /b 1
)
node worker.mjs
echo.
echo The worker stopped. Tell Dandi what this window says.
pause
