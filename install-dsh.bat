@echo off
setlocal EnableExtensions DisableDelayedExpansion
if not "%~2"=="" (
    echo Usage: install-dsh.bat [path-to-project.uproject]
    exit /b 1
)
set "PROJECT=%~f1"
pushd "%~dp0" || exit /b 1
set "PATH=%CD%\unreal\DSHUnrealBridge\Runtime\Win64;%PATH%"
set "NPM_ENTRY="
for /f "delims=" %%I in ('where npm.cmd 2^>nul') do if not defined NPM_ENTRY (
    rem npm.cmd prefers its sibling node.exe over the pinned runtime on PATH.
    if exist "%%~dpInode_modules\npm\bin\npm-cli.js" set "NPM_ENTRY=%%~dpInode_modules\npm\bin\npm-cli.js"
    if exist "%%~dpInpm-cli.js" set "NPM_ENTRY=%%~dpInpm-cli.js"
)
call :run_npm ci --no-audit --no-fund
if errorlevel 1 goto :fail
call :run_npm run package:dsh
if errorlevel 1 goto :fail
if defined PROJECT (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -Project "%PROJECT%"
) else (
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1"
)
if errorlevel 1 goto :fail
popd
if not defined DSH_BRIDGE_NO_PAUSE pause
exit /b 0

:run_npm
if defined NPM_ENTRY (
    node.exe "%NPM_ENTRY%" %*
) else (
    call npm.cmd %*
)
exit /b %errorlevel%

:fail
echo Installation failed. See the message above.
popd
if not defined DSH_BRIDGE_NO_PAUSE pause
exit /b 1
