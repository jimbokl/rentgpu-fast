@echo off
setlocal
cd /d "%~dp0"
if not exist "target\release\rengine.exe" (
  cargo build --locked --release
  if errorlevel 1 exit /b 1
)
"target\release\rengine.exe" %*
exit /b %errorlevel%
