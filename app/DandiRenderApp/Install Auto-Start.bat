@echo off
cd /d %~dp0
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\Dandi Render App.lnk'); $s.TargetPath='%~dp0Dandi Render App.bat'; $s.WorkingDirectory='%~dp0'; $s.Save()"
if errorlevel 1 (
  echo Auto-start install FAILED. Tell Dandi exactly what this window says.
) else (
  echo Auto-start installed: Dandi Render App will start when you log in to Windows.
  echo To undo it later, double-click "Remove Auto-Start.bat".
)
pause
