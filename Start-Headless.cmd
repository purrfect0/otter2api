@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0scripts\install.ps1" (
    echo Extract the entire ZIP first, then run Start-Headless.cmd from the extracted folder.
    pause
    exit /b 1
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -Headless %*
if not errorlevel 1 exit /b 0
pause
exit /b 1
