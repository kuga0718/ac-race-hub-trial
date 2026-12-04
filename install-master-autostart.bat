@echo off
title AC RACE HUB - Install Master Auto-Start
cd /d "%~dp0"

echo Installing AC RACE HUB Master Server into Windows Startup (minimized)...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $startup = [Environment]::GetFolderPath('Startup'); $lnk = Join-Path $startup 'AC-Race-Hub-Master.lnk'; $s = $ws.CreateShortcut($lnk); $s.TargetPath = (Join-Path (Get-Location) 'start.bat'); $s.WorkingDirectory = (Get-Location).Path; $s.WindowStyle = 7; $s.Description = 'AC RACE HUB Master Server'; $s.Save(); Write-Host ('[OK] Created startup shortcut: ' + $lnk)"

echo.
echo Done! Next time this Master PC boots into Windows, Master Server will start automatically.
pause
