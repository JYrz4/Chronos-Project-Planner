# Preparar Chronos 2.0 y recuperar proyectos

## Instalar en paralelo

La rama `chronos-v2` utiliza la versión `2.0.0-dev.6` y el perfil Windows `%LOCALAPPDATA%\Chronos-v2`. La instalación estable usa `%LOCALAPPDATA%\Chronos`. Las variables `CHRONOS_DATA_DIR`, `CHRONOS_DB_PATH`, `CHRONOS_BACKUP_DIR` y `CHRONOS_RUNTIME_FILE` permiten elegir otras rutas. Usa un conjunto distinto para cada instalación.

1. Con Node.js 24 o superior y el navegador de Windows, abre una terminal en la copia de desarrollo.
2. Ejecuta `npm ci` y `npm run build` para preparar la instalación. Estos pasos se repiten al actualizar si cambian las dependencias o los artefactos.
3. Inicia con doble clic en `INICIAR_CHRONOS.cmd`. El lanzador comprueba el perfil y la vigencia de los artefactos. En un arranque preparado reutiliza los archivos construidos. Puede ofrecer preparar los que falten.
4. En un equipo sin conexión, conserva el código, los artefactos, las dependencias instaladas para la misma plataforma y una versión compatible de Node. La distribución Windows x64 preparada se evaluará en la fase de validación.

## Trasladar y actualizar

- Guarda los proyectos en SQLite. Si hay un borrador de navegador, recupéralo o descárgalo antes de cambiar de perfil, dirección o puerto.
- Para un proyecto, abre **Herramientas → Informes y Copias → JSON proyecto**. Para varios proyectos, genera o descarga una copia desde Informes. El JSON completo conserva las líneas base, el historial y los campos portátiles.
- Abre el JSON en **Inicio → Importar documentos** y confirma su apertura. En el caso de las copias, revisa los conflictos o entradas en cuarentena antes de confirmar la estrategia. Los ajustes del perfil se administran localmente.
- Comprueba el número de tareas y los enlaces, fecha de inicio, calendario, seguimiento y bases. Los registros históricos se pueden abrir con el mismo CPM y PERT. La categoría Simulación se introdujo en v2. Conserva una exportación v1.3 previa si necesitas regresar al programa estable.
- Si trabajas con una copia del perfil completo, cierra previamente Chronos y conserva juntos SQLite y los archivos asociados que existan. Prefiere la exportación verificada desde la aplicación para traslados entre equipos.

## Trasladar planes por minutos

- Para actualizar dev.1, abre primero una copia con el motor habitual y comprueba sus resultados. El modelo diario sigue disponible. Desde **Inicio → Previsualizar conversión**, puedes revisar la equivalencia del día, el calendario y las fechas calculadas antes de guardar una copia por minutos con otro identificador.
- El motor por minutos se identifica con `modelVersion: 3` y `working-minutes/v1`. Viaja dentro del JSON portátil y de las copias SQLite. Las versiones anteriores rechazan ese modelo. El proyecto diario original es el archivo adecuado si vas a volver a dev.1 o v1.3.
- Restaura primero en otro perfil. Comprueba zona horaria, calendario, unidades, fechas manuales, dependencias, asignaciones y línea base. El JSON admite comparar los campos completos. Los exportadores diarios CSV y XLSX requieren un proyecto diario.

## Conservar la gestión y los escenarios

- Al activar **Gestión**, el proyecto pasa al modelo `4` con `management.version: 1`. Conserva `working-minutes/v1`. Guarda una copia dev.2 antes de activar si necesitas volver a esa versión. Dev.2 rechaza el modelo 4.
- Exporta JSON para un proyecto y una copia completa para mantener escenarios, proyectos de origen y papelera. Cada escenario conserva su referencia capturada. La restauración produce un linaje válido para el perfil de destino.
- Confirma moneda, fecha de estado, historial de ejecución, líneas base y simulación en el perfil restaurado. Ante un fallo de guardado, compara el borrador protegido con la revisión de SQLite. Un perfil con la cuota agotada puede impedir guardar el borrador.

## Recuperar

**Borrador local.** Usa el aviso de recuperación o **Herramientas → Borradores**. Puedes comparar el borrador con la versión SQLite, guardarlo como copia o descargarlo.

**Proyecto eliminado.** Abre **Inicio → Papelera** y restaura la entrada correspondiente.

**Proyecto o lote anterior.** Desde **Informes y Copias**, examina las copias verificadas y elige una con fecha y contenido adecuados. Las copias manuales y previas a restaurar quedan fuera de la poda automática. La vista previa muestra conflictos y qué entradas podrían recuperarse.

**Base dañada.** Cierra el servidor y conserva los archivos de la base original. Desde la carpeta del programa (tanto en código fuente como en paquetes preparados Modalidad A o Modalidad B **sin depender de `npm`**), ejecuta `RECUPERAR_CHRONOS.cmd --list` y `RECUPERAR_CHRONOS.cmd --set-aside --confirm` (o directamente `runtime\node\node.exe scripts\recover-chronos.mjs ...` en Modalidad B / `npm run recover` en código fuente). Sigue el diagnóstico y la restauración desde **Informes › Copias de seguridad**. Para filas dañadas concretas, el panel de integridad permite revisar y descargar la cuarentena.

[Guía de usuario de v1.3](../MANUAL-DE-USUARIO.md) · [Correcciones y garantías de conservación](AUDITORIA-CORRECCIONES-v1.3.md).
