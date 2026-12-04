@echo off
chcp 65001 >nul
title AC RACE HUB - Rig Agent Setup
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [ERROR] Node.js not found. Please install Node.js LTS from https://nodejs.org/
  pause
  exit /b 1
)

node src\setup-agent.js
echo.
pause
