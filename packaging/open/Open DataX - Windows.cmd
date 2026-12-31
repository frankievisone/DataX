@echo off
rem Opens DataX from this drive. Nothing is installed or copied.
if not exist "%~dp0app\windows\DataX.exe" (
  echo DataX.exe is not on this drive ^(looked in app\windows^).
  pause
  exit /b 1
)
start "" "%~dp0app\windows\DataX.exe"
