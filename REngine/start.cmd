@echo off
setlocal
if not exist "%~dp0target\release\rengine.exe" (
  cargo build --manifest-path "%~dp0Cargo.toml" --locked --release
  if errorlevel 1 exit /b 1
)
"%~dp0target\release\rengine.exe" %*
exit /b %errorlevel%
