@echo off
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Dandi Render App.lnk" 2>nul
if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Dandi Render App.lnk" (
  echo Could not remove the auto-start shortcut. Tell Dandi.
) else (
  echo Auto-start removed. The app will no longer start on login.
)
pause
