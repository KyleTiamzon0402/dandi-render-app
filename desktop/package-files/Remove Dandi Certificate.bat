@echo off
title Remove Dandi Certificate
cd /d %~dp0
set THUMBPRINT=CEF28501C58A3841D92EBBD6275E3A8D587866DE
echo ============================================================
echo   REMOVE DANDI CERTIFICATE
echo ============================================================
echo.
echo This removes Dandi's certificate from this laptop's trusted
echo stores. Dandi Render App will show the SmartScreen warning
echo again next time it starts. Nothing else is changed.
echo.
if /i "%~1"=="elevated" goto remove
set /p CONFIRM=Type Y and press Enter to remove it (anything else cancels):
if /i not "%CONFIRM%"=="Y" (
  echo Cancelled. Nothing was changed.
  pause
  exit /b 0
)
net session >nul 2>nul
if errorlevel 1 (
  echo Asking Windows for administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList 'elevated' -Verb RunAs"
  exit /b 0
)
:remove
echo Removing certificate from Trusted Root and Trusted Publishers...
certutil -delstore Root %THUMBPRINT%
certutil -delstore TrustedPublisher %THUMBPRINT%
echo.
echo Done. If both lines above say the certificate was deleted
echo (or was not found), Dandi's certificate is no longer trusted.
echo Screenshot this window and send it to Dandi if anything looks off.
pause
exit /b 0
