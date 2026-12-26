@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0."

set "NO_PAUSE=0"

:args_loop
if "%~1"=="" goto detect_node
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto args_loop

:detect_node
set "NODE_BIN="
if exist "%~dp0runtime\node\node.exe" set "NODE_BIN=%~dp0runtime\node\node.exe"
if not "%NODE_BIN%"=="" goto run_stop
where node >nul 2>&1
if errorlevel 1 goto missing_node
set "NODE_BIN=node"
goto run_stop

:missing_node
echo [Chronos] No se encontro Node.js ni runtime integrado para ejecutar el cierre limpio.
set "EXIT_CODE=1"
goto finish_pause

:run_stop
"%NODE_BIN%" "%~dp0scripts\stop-chronos.mjs"
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="0" goto finish_pause
echo [Chronos] No se pudo completar el cierre (codigo %EXIT_CODE%).

:finish_pause
if "%NO_PAUSE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
