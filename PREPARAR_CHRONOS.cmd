@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0."

set "NO_PAUSE=0"

:args_loop
if "%~1"=="" goto check_tools
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto args_loop

:check_tools
where node >nul 2>&1
if errorlevel 1 goto missing_node
where npm.cmd >nul 2>&1
if errorlevel 1 goto missing_npm

node "%~dp0scripts\launch-chronos.mjs" --prepare --check-only
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" goto prep_failed
echo.
echo [Chronos] Preparacion completada. Ya puedes iniciar con INICIAR_CHRONOS.cmd.
goto finish_pause

:missing_node
echo [Chronos] Se requiere Node.js 24+ para preparar desde codigo fuente.
set "EXIT_CODE=1"
goto finish_pause

:missing_npm
echo [Chronos] No se encontro npm.cmd en el PATH.
set "EXIT_CODE=1"
goto finish_pause

:prep_failed
echo [Chronos] Error durante la preparacion (codigo %EXIT_CODE%).

:finish_pause
if "%NO_PAUSE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
