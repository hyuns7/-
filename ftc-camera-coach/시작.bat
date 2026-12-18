@echo off
chcp 65001 >nul
title FTC 카메라 코치
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [!] Node.js 가 설치되어 있지 않습니다.
  echo     https://nodejs.org 에서 LTS 버전을 설치한 뒤 다시 실행하세요.
  start "" https://nodejs.org
  pause
  exit /b 1
)

where claude >nul 2>nul
if errorlevel 1 (
  if not exist "%USERPROFILE%\.local\bin\claude.exe" (
    echo [!] Claude Code 가 설치되어 있지 않습니다. 설명서.md 의 2단계를 보세요.
    pause
    exit /b 1
  )
  set "PATH=%USERPROFILE%\.local\bin;%PATH%"
)

if not exist node_modules\ws (
  echo 처음 실행: 필요한 파일을 설치합니다...
  call npm install --omit=dev
)

node server.js
pause
