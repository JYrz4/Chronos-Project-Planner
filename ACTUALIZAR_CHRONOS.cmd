@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0."

set "NO_PAUSE=0"

:args_loop
if "%~1"=="" goto check_pkg
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto args_loop

:check_pkg
if not exist "%~dp0package.json" goto missing_pkg
if not exist "%~dp0src" goto prepared_notice

echo [Chronos] Reconstruyendo aplicacion sin modificar los datos del usuario...
call npm.cmd run build
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" goto build_failed
echo [Chronos] Actualizacion completada. Tus proyectos en "%LOCALAPPDATA%\Chronos-v2" siguen intactos.
goto finish_pause

:missing_pkg
echo [Chronos] No se encontro package.json en esta carpeta.
set "EXIT_CODE=1"
goto finish_pause

:prepared_notice
echo [Chronos] Esta es una distribucion preparada sin codigo fuente.
echo Para actualizarla sin dejar archivos obsoletos, extrae la nueva version en una carpeta nueva y limpia.
echo Tus proyectos en "%LOCALAPPDATA%\Chronos-v2" (o en la ruta de CHRONOS_DATA_DIR) se conservan aparte.
set "EXIT_CODE=0"
goto finish_pause

:build_failed
echo [Chronos] Error actualizando artefactos (codigo %EXIT_CODE%).

:finish_pause
if "%NO_PAUSE%"=="0" pause
endlocal & exit /b %EXIT_CODE%
