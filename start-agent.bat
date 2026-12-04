@echo off
chcp 65001 >nul
title AC RACE HUB - Rig Agent
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "PATH=C:\Program Files\nodejs;%PATH%"
  ) else (
    echo [ERROR] Node.js not found. Please install Node.js LTS from https://nodejs.org/
    pause
    exit /b 1
  )
)

:run_agent
echo Starting AC RACE HUB Rig Agent...
node src\agent.js %*
set EXIT_CODE=%errorlevel%

if "%EXIT_CODE%"=="42" (
  echo.
  echo [UPDATE] Rig Agent updated via remote command. Restarting in 2 seconds...
  ping -n 3 127.0.0.1 >nul
  goto run_agent
)

echo.
echo Rig Agent exited with code %EXIT_CODE%.
pause
