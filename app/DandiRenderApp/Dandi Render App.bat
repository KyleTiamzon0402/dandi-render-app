@echo off
title Dandi Render App
cd /d %~dp0
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this laptop.
  echo Tell Dandi exactly this: "Node not found"
  pause
  exit /b 1
)
echo ==============================================
echo   DANDI RENDER APP
echo   Leave this window open and the laptop plugged in.
echo   Dandi connects over your private Tailscale network.
echo   Updates install themselves - you do nothing.
echo   To stop the app: close this window.
echo ==============================================
:loop
node app\supervisor.mjs
echo.
echo The app stopped. Restarting in 5 seconds...
echo (Close this window if you want it to stay stopped.)
timeout /t 5 /nobreak >nul
goto loop
