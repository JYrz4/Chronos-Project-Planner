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
if not "%NODE_BIN%"=="" goto choose_target
where node >nul 2>&1
if errorlevel 1 goto missing_node
set "NODE_BIN=node"

:choose_target
if exist "%~dp0dist-manifest.json" goto verify_dist
goto verify_source

:missing_node
echo [Chronos] No se encontro Node.js 24+ ni runtime integrado.
set "EXIT_CODE=1"
goto finish_pause

:verify_dist
"%NODE_BIN%" "%~dp0scripts\build-dist-windows.mjs" --verify "%~dp0."
set "EXIT_CODE=%errorlevel%"
goto check_exit

:verify_source
"%NODE_BIN%" "%~dp0scripts\launch-chronos.mjs" --prepared --check-only
set "EXIT_CODE=%errorlevel%"
goto check_exit

:check_exit
if not "%EXIT_CODE%"=="0" goto verify_failed
echo [Chronos] Verificacion de entorno e integridad completada sin errores.
goto finish_pause

:verify_failed
echo [Chronos] Verificacion fallida (codigo %EXIT_CODE%).
goto finish_pause

:finish_pause
if "%NO_PAUSE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
