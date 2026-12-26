@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0."

set "NODE_BIN="
if exist "%~dp0runtime\node\node.exe" set "NODE_BIN=%~dp0runtime\node\node.exe"
if not "%NODE_BIN%"=="" goto run_recover
where node >nul 2>&1
if errorlevel 1 goto missing_node
set "NODE_BIN=node"
goto run_recover

:missing_node
echo [Chronos] No se encontro Node.js 24+ ni runtime integrado en "%~dp0runtime\node\node.exe".
set "EXIT_CODE=1"
goto finish_exit

:run_recover
"%NODE_BIN%" "%~dp0scripts\recover-chronos.mjs" %*
set "EXIT_CODE=%errorlevel%"

:finish_exit
endlocal & exit /b %EXIT_CODE%
