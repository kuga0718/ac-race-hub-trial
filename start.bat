@echo off
chcp 65001 >nul
title AC RACE HUB - Step 1 MVP
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [錯誤] 尚未安裝 Node.js，請先至 https://nodejs.org/ 下載安裝 LTS 版本。
  pause
  exit /b 1
)
echo 正在啟動 AC RACE HUB...
node src\server.js
pause
