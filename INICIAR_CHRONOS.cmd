@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0."

set "NO_PAUSE=0"
set "CHRONOS_ARGS="
if exist "%~dp0dist-manifest.json" set "CHRONOS_ARGS=--prepared"

:args_loop
if "%~1"=="" goto detect_node
if /i "%~1"=="--no-browser" goto arg_no_browser
if /i "%~1"=="--no-pause" goto arg_no_pause
if /i "%~1"=="--check-only" goto arg_check_only
if /i "%~1"=="--prepared" goto arg_prepared
shift
goto args_loop

:arg_no_browser
set "NO_PAUSE=1"
set "CHRONOS_ARGS=%CHRONOS_ARGS% --no-browser"
shift
goto args_loop

:arg_no_pause
set "NO_PAUSE=1"
shift
goto args_loop

:arg_check_only
set "CHRONOS_ARGS=%CHRONOS_ARGS% --check-only"
shift
goto args_loop

:arg_prepared
set "CHRONOS_ARGS=%CHRONOS_ARGS% --prepared"
shift
goto args_loop

:detect_node
set "NODE_BIN="
if exist "%~dp0runtime\node\node.exe" set "NODE_BIN=%~dp0runtime\node\node.exe"
if not "%NODE_BIN%"=="" goto check_artifacts
where node >nul 2>&1
if errorlevel 1 goto missing_node
set "NODE_BIN=node"
goto check_artifacts

:missing_node
echo.
echo [Chronos] No se encontro Node.js 24+ en el sistema ni runtime integrado en "%~dp0runtime\node\node.exe".
echo Instala Node.js LTS (v24 o superior) o usa el paquete autocontenido (Modalidad B).
echo.
set "EXIT_CODE=1"
goto finish_pause

:check_artifacts
if exist "%~dp0dist-server\server\index.js" goto launch_server
echo.
echo [Chronos] Faltan los artefactos preparados en "dist-server".
if exist "%~dp0src" goto hint_prepare
echo Vuelve a extraer el paquete de distribucion completo en una carpeta limpia.
echo.
set "EXIT_CODE=1"
goto finish_pause

:hint_prepare
echo Ejecuta primero PREPARAR_CHRONOS.cmd desde esta carpeta.
echo.
set "EXIT_CODE=1"
goto finish_pause

:launch_server
"%NODE_BIN%" "%~dp0scripts\launch-chronos.mjs" %CHRONOS_ARGS%
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="0" goto finish_ok
echo.
echo [Chronos] No se pudo iniciar correctamente (codigo %EXIT_CODE%).
goto finish_pause

:finish_ok
endlocal & exit /b 0

:finish_pause
if "%NO_PAUSE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
