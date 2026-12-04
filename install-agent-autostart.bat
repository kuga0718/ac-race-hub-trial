@echo off
title AC RACE HUB - Install Rig Agent Auto-Start
cd /d "%~dp0"

echo Installing AC RACE HUB Rig Agent into Windows Startup (minimized)...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $startup = [Environment]::GetFolderPath('Startup'); $lnk = Join-Path $startup 'AC-Race-Hub-Agent.lnk'; $s = $ws.CreateShortcut($lnk); $s.TargetPath = (Join-Path (Get-Location) 'start-agent.bat'); $s.WorkingDirectory = (Get-Location).Path; $s.WindowStyle = 7; $s.Description = 'AC RACE HUB Rig Agent'; $s.Save(); Write-Host ('[OK] Created startup shortcut: ' + $lnk)"

echo.
echo Done! Next time this PC boots into Windows, Rig Agent will start automatically.
pause
