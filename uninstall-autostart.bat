@echo off
title AC RACE HUB - Uninstall Auto-Start
cd /d "%~dp0"

powershell -NoProfile -Command "$startup = [Environment]::GetFolderPath('Startup'); @('AC-Race-Hub-Agent.lnk','AC-Race-Hub-Master.lnk') | ForEach-Object { $p = Join-Path $startup $_; if (Test-Path $p) { Remove-Item -Force $p; Write-Host ('[OK] Removed: ' + $p) } }"

echo.
echo Auto-start shortcuts removed (if any existed).
pause
