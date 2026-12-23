@echo off
setlocal
set "NoDefaultCurrentDirectoryInExePath=1"
cd /d "%~dp0\.."
if not exist "packages\bridge\dist\src\cli.js" (
  echo Building Levitate workspace...
  call npm.cmd run build
  if errorlevel 1 exit /b 1
)
node "packages\bridge\dist\src\cli.js" daemon
pause
