@echo off
title Trust Dandi Certificate
cd /d %~dp0
set EXPECTED=4329E68772CCF870090C5398D1F1A69C590D972172942A802CC44BB97478B701
echo ============================================================
echo   TRUST DANDI CERTIFICATE
echo ============================================================
echo.
echo This makes Windows trust apps signed by Dandi on THIS laptop,
echo so Dandi Render App opens without the SmartScreen warning.
echo Only do this because you know Dandi built this app for you.
echo You can undo it any time with "Remove Dandi Certificate.bat".
echo.
echo Expected certificate SHA256 fingerprint:
echo   43:29:E6:87:72:CC:F8:70:09:0C:53:98:D1:F1:A6:9C:
echo   59:0D:97:21:72:94:2A:80:2C:C4:4B:B9:74:78:B7:01
echo.
echo Checking the certificate file in this folder...
for /f "usebackq delims=" %%H in (`powershell -NoProfile -Command "(Get-FileHash -Algorithm SHA256 'DandiRenderApp.cer').Hash"`) do set ACTUAL=%%H
echo Actual fingerprint:
echo   %ACTUAL%
echo.
if /i not "%ACTUAL%"=="%EXPECTED%" (
  echo STOP: the fingerprint does NOT match.
  echo Do not trust this certificate. Screenshot this window and send it to Dandi.
  pause
  exit /b 1
)
echo Fingerprint matches.
echo.
if /i "%~1"=="elevated" goto install
set /p CONFIRM=Type Y and press Enter to trust it (anything else cancels):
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
:install
echo Installing certificate into Trusted Root and Trusted Publishers...
certutil -addstore -f Root "%~dp0DandiRenderApp.cer"
if errorlevel 1 goto failed
certutil -addstore -f TrustedPublisher "%~dp0DandiRenderApp.cer"
if errorlevel 1 goto failed
echo.
echo SUCCESS: Dandi's certificate is now trusted on this laptop.
echo You can close this window and double-click "Dandi Render App.exe".
pause
exit /b 0
:failed
echo.
echo FAILED: Windows refused to install the certificate.
echo Screenshot this window and send it to Dandi.
pause
exit /b 1
