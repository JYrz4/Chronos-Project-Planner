# Correcciones de Chronos v1.3 tras la tercera auditoría

Responde al informe de auditoría de Claude sobre `5aef837db2da0ac7c7dfc0c378a97c4973d9ba44` (v1.2.0): 56 hallazgos (3 P0, 19 P1, 26 P2, 8 P3). También se revisan de nuevo los 30 hallazgos de Codex. El informe de Gemini no se ha localizado y **no se declara contrastado**.

## Cómo se verificó

- **Suite unitaria.** `npm test` ejecuta 79 pruebas en un sandbox exclusivo con `scripts/run-tests.mjs`. Antes de empezar comprueba que todas las rutas de escritura están dentro del sandbox. Al terminar, 79/79 y sin restos temporales. Las siete pruebas nuevas `tests/v13-*.test.ts` **fallan sobre 5aef837**: al cargar, porque las API que prueban no existen allí. Por eso la demostración por hallazgo procede de los bancos.
- **Bancos de la auditoría.** Se ejecutaron sobre una instantánea `git archive` de la versión corregida, con servidores aislados y `TEMP`/`TMP` dentro del sandbox. Los bancos copiados no modifican los originales de la auditoría.
  - Cuando un banco usa una API o un selector que ha cambiado, o un criterio que marca fallo siempre, se conserva su resultado original y se añade un complemento con sufijo `b`.
  - Los criterios no se han cambiado para acomodar el resultado.
- **E2E.** `scripts/check-v12-e2e.mjs` se actualizó en dos expectativas, documentadas en el propio script. Pasa completo: 7 escenarios, 0 excepciones de página.
- **Estados usados.**
  - **Corregido**: comportamiento nuevo verificado por prueba o banco.
  - **Corregido (inspección)**: sin prueba dinámica.
  - **Mitigado**: el riesgo se reduce y se avisa, pero el caso sigue siendo posible.
  - **Parcial**: una parte sigue abierta.
  - **Pendiente**: no corregido.

Los resultados de los bancos se citan como *auditoría → v1.3*.

## Resumen

| Gravedad | Total | Corregido | Corregido (inspección) | Mitigado | Parcial | Pendiente |
|---|---|---|---|---|---|---|
| P0 | 3 | 3 | 0 | 0 | 0 | 0 |
| P1 | 19 | 19 | 0 | 0 | 0 | 0 |
| P2 | 26 | 26 | 0 | 0 | 0 | 0 |
| P3 | 8 | 6 | 1 | 0 | 0 | 1 |

A-34 se cuenta como corregido en las rutas de la interfaz, pero queda **mitigado** cuando la EDT llega ya formada desde una importación (véase su ficha). El pendiente es A-48: avisos de dependencias de desarrollo que exigen una actualización mayor, que el encargo excluye. No queda ningún P0 ni P1 abierto.

## Fichas

### A-01 · P0 · Importar o restaurar un respaldo ajeno cambia los ajustes y elimina copias
- **Causa estructural:** el paquete transportaba ajustes que `restorePackage` aplicaba, y la retención importada podaba al guardar la siguiente copia.
- **Corrección:** los ajustes de un paquete no se aplican nunca al importar ni al restaurar. Reducir la retención exige `confirmPrune`. Las copias manuales y previas a restaurar no se podan automáticamente.
- **Archivos:** `server/backups.ts`, `server/app.ts`, `src/app/pages/reports.page.ts`.
- **Pruebas:** unitaria A-01 (`v13-storage`). Banco 04 S4 y S4b: FALLA → ok.
- **Estado:** Corregido.

### A-02 · P0 · Cabeceras españolas habituales descartan las predecesoras
- **Causa estructural:** cabeceras reconocidas por subcadena, con una lista corta; las columnas no reconocidas se ignoraban en silencio.
- **Corrección:**
  - Normalización de cabeceras y sinónimos exactos (`HEADER_SYNONYMS`).
  - Analizador RFC 4180 con detección de delimitador.
  - Asignación manual de columnas cuando hay ambigüedad (`needsMapping`).
  - Las filas sin resolver se marcan `unresolved` y no se pueden guardar.
- **Archivos:** `engine/tabular.ts`, `src/app/pages/table.page.ts`.
- **Pruebas:** unitarias A-02 (2). Banco 03 PEG-1 y PEG-1b, con seis sinónimos: FALLA → ok.
- **Estado:** Corregido.

### A-03 · P0 · Predecesoras «0», «NA», «N/A», «none» se borran
- **Causa estructural:** las fichas de «sin predecesora» se evaluaban antes que los códigos reales del proyecto.
- **Corrección:** `parsePredecessorTokens(…, knownCodes)` da prioridad a los códigos existentes y devuelve avisos.
- **Archivos:** `engine/tabular.ts`.
- **Pruebas:** unitaria A-03. Banco 03 PEG-4, PEG-4b y TAB-1: FALLA → ok.
- **Estado:** Corregido.

### A-04 · P1 · Una fila dañada en SQLite bloquea copias, descarga, restauración y borrado
- **Causa estructural:** las operaciones de lote analizaban todas las filas y abortaban con la primera ilegible.
- **Corrección:**
  - Tabla de cuarentena que conserva el texto original.
  - `inspect()` separa integridad física, lógica y restaurable.
  - Las copias parciales se señalan como tales.
  - Retirada confirmada de la fila y descarga de la cuarentena desde Informes.
- **Archivos:** `server/db.ts`, `server/backups.ts`, `server/app.ts`, `src/app/pages/reports.page.ts`.
- **Pruebas:** unitaria A-04. Banco 04 S1 y S1b: FALLA → ok.
- **Estado:** Corregido.

### A-05 · P1 · Copias «verificadas» que no se pueden restaurar
- **Causa estructural:** la verificación solo comprobaba la lectura del JSON, no el contrato de restauración.
- **Corrección:** la verificación usa el mismo contrato que la restauración (`analyzePackage`). La vista previa muestra lo que no se podría restaurar, y la restauración parcial requiere confirmación explícita.
- **Archivos:** `server/backups.ts`, `src/app/services/import.service.ts`.
- **Pruebas:** unitarias A-05 (2). Banco 08 M3 y M4, y banco 04 S7: ok.
- **Estado:** Corregido.

### A-06 · P1 · La retención cubre unos 2 minutos y elimina copias manuales y previas
- **Causa estructural:** retención por número fijo combinada con la cadencia de 12 s.
- **Corrección:**
  - Retención escalonada: 10 recientes, 24 horarias, 7 diarias y 4 semanales (`DEFAULT_RETENTION`).
  - Las copias manuales y previas a restaurar quedan fuera de la poda.
- **Archivos:** `server/backups.ts`.
- **Pruebas:** unitaria A-06, con una hora simulada: cobertura de al menos 22 h y 24 tramos horarios distintos. Banco 04 S5: ok.
- **Estado:** Corregido.

### A-07 · P1 · Las copias v2 no se pueden importar desde Bienvenida ni Espacios
- **Causa estructural:** tres importadores distintos.
- **Corrección:** un único `ImportService` reconoce proyecto, copias v1/v2, borrador de Tabla y XLSX. Lo usan Bienvenida, Espacios e Informes.
- **Archivos:** `src/app/services/import.service.ts` y las tres páginas.
- **Pruebas:** banco 06 U3: excepción del banco → ok en `06b`. La Bienvenida abre el proyecto importado en el Gantt, así que el banco vuelve a Espacios antes del segundo paso. U3b: ok.
- **Estado:** Corregido.

### A-08 · P1 · Cambiar de proyecto antes del autoguardado de Tabla retira la edición
- **Causa estructural:** el selector cambiaba el proyecto activo sin consultar a los editores con cambios.
- **Corrección:** `requestProjectSwitch` vacía primero los editores pendientes. Si no puede guardar, pregunta y conserva el borrador para recuperarlo.
- **Archivos:** `src/app/services/workspace.store.ts`, `src/app/app.component.ts`, `src/app/pages/table.page.ts`.
- **Pruebas:** banco 06 U18: FALLA → ok.
- **Estado:** Corregido.

### A-09 · P1 · Filas nuevas en blanco desaparecen a los 0,9 s y el foco salta
- **Causa estructural:** tras guardar se recargaba la Tabla desde el proyecto, y los temporizadores no estaban ligados a la generación de la edición.
- **Corrección:** temporizadores ligados a la generación. Las filas conservan `taskId` y no se recarga la Tabla tras guardar.
- **Archivos:** `src/app/pages/table.page.ts`.
- **Pruebas:** banco 06 U1, U1b y U1c: FALLA → ok.
- **Estado:** Corregido.

### A-10 · P1 · Ctrl+Z en Tabla deja la vista obsoleta y la siguiente edición choca consigo misma
- **Causa estructural:** deshacer no sincronizaba la base de la Tabla ni la revisión.
- **Corrección:** sincronización de la Tabla tras deshacer y rehacer, avanzando la revisión y el linaje del borrador (`drafts.advance`).
- **Archivos:** `src/app/pages/table.page.ts`, `src/app/services/drafts.ts`.
- **Pruebas:** banco 06 U4: FALLA → ok.
- **Estado:** Corregido.

### A-11 · P1 · PERT calculado con round(Te)
- **Causa estructural:** un único modelo entero servía para el calendario y para la red PERT.
- **Corrección:**
  - Red PERT decimal (`pertSummary.network`), con Te sin redondear.
  - Regla de camino clásico: único o de mayor varianza en empate, y `non-fs`, `too-many` o `cycle` en otro caso.
  - La vista PERT ofrece los modelos decimal y de calendario.
  - El Gantt mantiene el modelo entero, porque fecha días completos. La convención se documenta en `docs/ALGORITHMS.md`.
- **Archivos:** `engine/scheduler.ts`, `engine/pert.ts`, `engine/types.ts`, `engine/exporters.ts`, `src/app/pages/network.page.ts`.
- **Pruebas:**
  - Unitarias A-11 (2).
  - Banco 02 `redondeo_inversion`: el camino clásico es A1-A2-A3. Su campo `caminos` describe el Gantt entero (B), como corresponde.
  - Las 9 redes cumplen |z| ≤ 1,73 frente a 10⁶ muestras.
  - 8 semillas × 9 redes, máximo |z| = 2,34 (`02c_semillas.py`).
- **Estado:** Corregido (cambio de convención documentado).

### A-12 · P1 · Un hito de inicio crea caminos críticos espurios y anula σ
- **Causa estructural:** los caminos podían empezar en cualquier nodo ajustado.
- **Corrección:** regla de origen virtual. Un camino empieza solo donde no hay predecesor ajustado, o en un SNET explícito.
- **Archivos:** `engine/scheduler.ts`.
- **Pruebas:** unitarias A-12 (2). Banco 02 `hito_inicio`: camino único y σ = 0,745.
- **Estado:** Corregido.

### A-13 · P1 · Hitos fechados al siguiente día hábil
- **Causa estructural:** el instante final de la predecesora se convertía en el día siguiente.
- **Corrección:** `milestoneAnchor`. Un hito que depende de un fin (FS/FF ajustado) y no está fijado por su propia restricción se fecha al cierre del día hábil anterior.
- **Cambio de convención:** en `v12-engine`, dos expectativas cambian y conservan anotado el valor de v1.2. El banco 01 original da 1.225 discrepancias de inicio y 1.225 de fin, todas en hitos y debidas a la nueva convención. El oráculo independiente `01b_oraculo_cpm_v13.py` implementa la convención: 311.860 comprobaciones y 0 discrepancias.
- **Archivos:** `engine/scheduler.ts`, `engine/exporters.ts`, `src/app/components/gantt-chart.component.ts`.
- **Pruebas:** unitarias A-13 (3). Banco 03 HITO-1 y banco 06 U28: FALLA → ok.
- **Estado:** Corregido (cambio de convención documentado).

### A-14 · P1 · «Reemplazar tabla» mezcla el ejercicio nuevo con tareas antiguas
- **Causa estructural:** reemplazar se implementaba como fusión por código.
- **Corrección:** `planTableReplacement` calcula qué tareas y dependencias desaparecen. La vista previa del pegado las enumera antes de confirmar, con los modos añadir, actualizar y reemplazar.
- **Archivos:** `engine/tabular.ts`, `src/app/pages/table.page.ts`.
- **Pruebas:**
  - Unitaria A-14.
  - Banco 03 TAB-4 sigue marcando fallo, porque llama a la función de bajo nivel sin la lista de eliminadas (semántica de añadir). Se conserva el resultado.
  - El complemento `03b` TAB-4b usa la ruta de la interfaz: T = 5, 2 tareas, C y D enumeradas: ok.
- **Estado:** Corregido.

### A-15 · P1 · Tipo de dependencia desconocido convertido en FS
- **Corrección:** `parseDepType` traduce CC a SS y CF a SF. Un tipo desconocido es un error de fila.
- **Archivos:** `engine/tabular.ts`, `engine/xlsx.ts`.
- **Pruebas:** unitaria A-15. Banco 03 PEG-3, PEG-3b y PEG-3c: FALLA → ok.
- **Estado:** Corregido.

### A-16 · P1 · Una errata de año en «Inicio mínimo» deja inaccesible la lista de proyectos
- **Causa estructural:** el horizonte del calendario no tenía cota, y un solo proyecto podía agotar memoria al listar.
- **Corrección:**
  - Fechas entre 1900 y 2399 con formato exacto.
  - `checkProjectBounds` comprueba el plan completo (`horizonDays` 36.600).
  - Una fecha de restricción inválida produce el conflicto `bad-constraint` en lugar de una excepción.
  - El listado valida con memoización y marca un proyecto inválido como no disponible, sin caer.
- **Archivos:** `engine/validation.ts`, `engine/scheduler.ts`, `server/app.ts`.
- **Pruebas:**
  - Unitarias A-16 (3).
  - Banco 04 S8: su criterio marca fallo siempre. Lo observado cumple «rechazo o coste acotado»: 2126 → 201 en 2 ms y 1,7 KB; 2999 y 9999 → 400. En la auditoría, 2126 devolvía 9 MB y 9999 tumbaba el proceso.
  - S8b y S8c: ok. Banco 03 HOR-1 (criterio fijo; validación false, como se espera) y HOR-2: ok.
- **Estado:** Corregido.

### A-17 · P1 · Se importan proyectos que después no se pueden guardar
- **Corrección:** el mismo límite (`LIMITS.projectBytes`, 8 MiB) para importar y guardar.
- **Archivos:** `engine/validation.ts`, `server/app.ts`.
- **Pruebas:** unitarias A-17 (2). Banco 04 S6, con 5.500 tareas: ok. Banco 07: el guardado de 5.000 tareas devuelve 200; en la auditoría, 413.
- **Estado:** Corregido.

### A-18 · P1 · La validación descarta o sustituye contenido y responde «válido»
- **Causa estructural:** la validación saneaba en lugar de validar.
- **Corrección:** reescritura con un contrato explícito:
  - Un campo ausente toma su valor por defecto.
  - Un valor presente e inválido es un error.
  - Un vacío explícito se conserva.
- **Archivos:** `engine/validation.ts`.
- **Pruebas:** unitaria A-18. Banco 03 VAL-1 a VAL-15: FALLA → ok.
- **Estado:** Corregido.

### A-19 · P1 · XLSX: celdas vacías con formato desplazan columnas
- **Causa estructural:** el lector usaba expresiones regulares y la posición de la celda.
- **Corrección:** tokenizador XML lineal con referencias de celda.
- **Archivos:** `engine/xlsx.ts`.
- **Pruebas:** unitaria A-19. Banco 03 XLSX-2 y XLSX-2b: FALLA → ok.
- **Estado:** Corregido.

### A-20 · P1 · XLSX: entidades numéricas sin descodificar
- **Corrección:** `decodeXmlText` decodifica entidades decimales y hexadecimales.
- **Pruebas:**
  - Unitaria A-20.
  - Bancos 05 y 05b con openpyxl 3.1.5, sobre una exportación regenerada con v1.3; la de 5aef837 se conserva como `export-control-5aef837.xlsx`.
  - Cinco variantes (guardado simple, bordes, hojas reordenadas, fecha nativa) importan, con 0 campos distintos y CPM 24 → 24.
- **Estado:** Corregido.

### A-21 · P1 · Tras rehacer la base, una pestaña antigua sobrescribe sin conflicto
- **Corrección:** columna de linaje, un UUID opaco que se renueva al insertar y al restaurar. El PUT exige revisión y linaje.
- **Archivos:** `server/db.ts`, `server/app.ts`, `src/app/services/api.service.ts`.
- **Pruebas:** unitaria A-21. Banco 04 S10: FALLA → ok.
- **Estado:** Corregido.

### B-01 · P1 · Un XLSX de 966 bytes congela la interfaz 22 s
- **Corrección:** tokenizador lineal con presupuesto de fichas y tiempo (`XlsxBudgetError`). XLSX siempre en un worker con límite de 12 s, en las tres vistas.
- **Pruebas:** unitaria B-01. Banco 13 B2: ok. Banco `14b`: espera del hilo principal de 2, 1 y 1 ms en Bienvenida, Espacios e Informes.
- **Estado:** Corregido.

### A-22 · P2 · Restaurar la misma copia duplica la papelera
- **Corrección:** `hasEquivalentTrash` e `importTrashSnapshot`.
- **Pruebas:** unitaria A-22. Banco 04 S2: ok.
- **Estado:** Corregido.

### A-23 · P2 · Restaurar una copia idéntica con ejemplos crea «(copia restaurada)»
- **Corrección:** se comparan huellas canónicas (`projectFingerprint`). Un proyecto idéntico se omite; uno distinto se trata según la estrategia elegida (conservar ambos, omitir o reemplazar).
- **Pruebas:** unitaria A-23. Banco 04 S3: ok.
- **Estado:** Corregido.

### A-24 · P2 · Indicador de guardado global
- **Corrección:** estado de guardado por proyecto (`saveStates`), una marca «(cambios sin confirmar)» en el selector y la píldora del proyecto activo.
- **Defecto encontrado en la revalidación:** el título y el responsable del inspector solo se guardaban al confirmar el campo. Mientras tanto la píldora decía «Guardado».
  - Ahora son un editor pendiente: muestran «Cambios pendientes», se guardan tras una pausa de 0,9 s y se vacían antes de cambiar de proyecto o cerrar.
  - Lo tecleado durante un guardado lento no se pisa.
  - Los campos tienen `maxlength`, de modo que un valor demasiado largo ya no puede escribirse.
- **Archivos:** `src/app/services/workspace.store.ts`, `src/app/app.component.ts`, `src/app/pages/gantt.page.ts`.
- **Pruebas:**
  - Banco 06 U2 sigue marcando fallo: su premisa, un título de 230 caracteres que no se puede guardar, ya no es posible. Ahora se guardan 200 caracteres y «Guardado» es cierto, como confirma SQLite.
  - Complemento U2c: si el guardado de Alfa falla en el servidor, Alfa muestra «Borrador local (sin SQLite)» y la marca en el selector, mientras Beta muestra «Guardado»: ok.
  - U13, U13b, U14, U14b, U16 y U30: ok tras la corrección del inspector. U14b, U16 y U30 fallaban antes de ella.
- **Estado:** Corregido.

### A-25 · P2 · Una respuesta perdida provoca conflicto con la propia escritura
- **Corrección:** `last_operation` y la cabecera `X-Chronos-Operation`. El cliente reintenta una vez con el mismo identificador.
- **Pruebas:** unitaria A-25. Banco 06 U29: ok.
- **Estado:** Corregido.

### A-26 · P2 · Fechas de 5 dígitos y lags enormes rompen el cálculo
- **Corrección:** el almacén valida cada cambio antes de aplicarlo. El plan se calcula dentro de try/catch y el error se muestra en un banner (`scheduleError`). Los campos de fecha tienen rangos min/max.
- **Pruebas:**
  - Unitaria A-26. Banco 06 U6: ok. Banco 03 VAL-15: ok.
  - U8 falló en el banco original porque la etiqueta de accesibilidad pasó de «Lag» a «Adelanto o retraso en días». En `06b`: ok.
- **Estado:** Corregido.

### A-27 · P2 · La calculadora PERT altera estimaciones no tocadas
- **Corrección:** edición por campo, aplicada al confirmar. Un valor inválido se rechaza con mensaje y los demás no cambian.
- **Pruebas:** banco 06 U7 rellenaba sin confirmar el campo. En `06b`, confirmando con Tab: O = 0,5 aceptado; la errata 33 → 3 deja M = 4 y P = 6: ok.
- **Estado:** Corregido.

### A-28 · P2 · Kanban inventa avance
- **Corrección:** `statusForProgress`, `reconcileTaskUpdate` y `kanbanMove`. Kanban pide confirmación cuando un movimiento cambia el avance.
- **Pruebas:** unitaria A-28. Banco 06 U9 y U9b: ok.
- **Estado:** Corregido.

### A-29 · P2 · «Eliminar def.» sin confirmación
- **Corrección:** confirmación con nombre y número de tareas.
- **Pruebas:** banco 06 U10: el nombre accesible del botón incluye ahora el proyecto. En `06b`: 1 diálogo y papelera intacta: ok.
- **Estado:** Corregido.

### A-30 · P2 · Errores sin mensaje
- **Corrección:** `attempt()` y `notify(msg, kind)` en el almacén. Mensajes en la restauración, en el PDF que supera `MAX_PDF_PAGES` y en el Gantt rápido sin fecha.
- **Pruebas:** banco 06 U11 y U25: ok. Banco 09 X1 «gra»: ok.
- **Estado:** Corregido.

### A-31 · P2 · El inspector admite ciclos y bloquea ediciones posteriores
- **Corrección:** `addDependency` rechaza un ciclo antes de aplicarlo. Las ediciones siguientes se guardan.
- **Pruebas:** unitaria A-31. Banco 06 U12 leía el indicador a los 800 ms, antes del guardado tras pausa (900 ms), cuando «Cambios pendientes» es lo cierto. En `06b`, esperando 1,6 s: vínculo rechazado, aviso, ediciones posteriores guardadas: ok.
- **Estado:** Corregido.

### A-32 · P2 · Calendario: días ocultos, sin fechas límite, mes fijo
- **Corrección:** 42 celdas, eventos de fecha límite, mes local, navegación semanal y «+N más».
- **Pruebas:** banco 06 U5: ok.
- **Estado:** Corregido.

### A-33 · P2 · Arrastrar en Gantt suelta en un día distinto
- **Corrección:** `dropTarget` común a la vista previa y a la suelta. Control por teclado con Alt+flechas.
- **Pruebas:** banco 10 E3: 7 días de vista previa → 7, y 2026-11-09: ok. El banco se adaptó porque la API ya no devuelve `schedule`; el original se conserva como `10_extra.original.mjs`.
- **Estado:** Corregido.

### A-34 · P2 · EDT: subtareas, borrado de hijos y restricciones en resúmenes cambian el plan sin control
- **Corrección:**
  - `addSubtask` traslada al hijo las dependencias, las asignaciones y el SNET.
  - `summaryConversionImpact` avisa antes de convertir.
  - `removeTasks` mantiene la duración de un resumen que queda sin hijos.
  - Un SNET en un resumen genera el aviso `unapplied-constraint`.
- **Pruebas:**
  - Unitarias A-34 (3). Banco 03 EDT-2, EDT-4 y TAB-5: ok.
  - EDT-1 sigue marcando fallo porque añade el hijo manipulando datos crudos. Ese caso produce 2 conflictos visibles.
  - Complemento `03b` EDT-1b por la ruta de edición: orden A → B1 → C conservado, T = 15 con hijo de 5 d y T = 13 con hijo de 3 d: ok.
- **Estado:** Corregido en las rutas de la interfaz. **Mitigado** (con aviso) cuando la EDT llega ya formada desde un archivo.

### A-35 · P2 · Borrar y añadir en Gantt genera códigos duplicados
- **Corrección:** `nextTaskCode`.
- **Pruebas:** unitaria A-35. Banco 06 U24: ok.
- **Estado:** Corregido.

### A-36 · P2 · Recursos: no se pueden editar ni quitar; selección obsoleta
- **Corrección:** CRUD completo de recursos y asignaciones, interfaz de indisponibilidad y limpieza de la selección al cambiar de proyecto.
- **Pruebas:**
  - Unitaria A-36.
  - Banco 06 U27 tenía un selector ambiguo. En `06b`: la asignación con la selección del otro proyecto queda bloqueada («Seleccione una tarea y un recurso.») y el indicador sigue en «Guardado».
  - El criterio también contaba botones para quitar una asignación que ya no se crea. Quitar existe y se prueba en la unitaria.
- **Estado:** Corregido.

### A-37 · P2 · Línea base con nombre de más de 200 caracteres inutiliza el proyecto
- **Corrección:** la creación de líneas base se valida (nombre de 200 caracteres como máximo).
- **Pruebas:** unitaria A-37. Banco 04 S7: ok.
- **Estado:** Corregido.

### A-38 · P2 · Plantillas con avance, línea base y fechas de los ejemplos
- **Corrección:** `templateFromExample`:
  - Pone el avance a cero y desplaza las fechas.
  - Descarta, con nota, los festivos y las indisponibilidades fechados.
  - Crea una línea base nueva.
- **Pruebas:** unitaria A-38. Banco 03 TPL (7 plantillas): ok.
- **Estado:** Corregido.

### A-39 · P2 · Curva S «real» fabricada
- **Corrección:** la serie real se construye solo con instantáneas de líneas base y el punto actual. La proyección se muestra aparte.
- **Pruebas:** unitaria A-39. Banco 03 CURVA-1 tiene un criterio que marca fallo siempre. Lo observado cumple «sin historia no hay serie real»: solo la fecha de referencia tiene valor real.
- **Estado:** Corregido.

### A-40 · P2 · La descarga completa puede superar el límite de importación
- **Corrección:** descarga en partes restaurables (`?part=N`, cabeceras `X-Chronos-Parts` y `X-Chronos-Omitted`, límite de 64 MiB).
- **Pruebas:** unitaria A-40. Banco 04 S15: ok.
- **Estado:** Corregido.

### A-41 · P2 · Base principal dañada sin arranque asistido
- **Corrección:** el servidor se detiene con diagnóstico (código 3) y pasos ejecutables. `npm run recover` admite `--list`, `--set-aside --confirm` y `--remigrate-v10 --confirm`, sin borrar nada.
- **Pruebas:**
  - Unitaria A-41. Banco 08 L7: ok.
  - L8 exige que arranque. El diagnóstico con pasos también satisface su criterio («arranque asistido o instrucción»), pero el banco solo captura líneas de error.
  - Complemento `08b` sobre la ruta completa: diagnóstico sin tocar el archivo, `--list`, apartado conservado, arranque y restauración desde la copia, con el proyecto recuperado: ok.
- **Estado:** Corregido.

### A-42 · P2 · Exportaciones grandes poco legibles
- **Corrección:**
  - Páginas con regiones congeladas: columna de tareas y escala repetidas.
  - Rectángulos de contenido sin páginas vacías.
  - Sangría por nivel de EDT.
  - PNG en una imagen o en un ZIP `-N-imagenes.zip`.
  - CSV con «;» y coma decimal, o separador elegido.
  - **Defecto encontrado en la revalidación:** el rótulo del Gantt exportado se partía a mitad de palabra. Ahora se parte en un espacio.
- **Pruebas:**
  - Unitarias A-42 (2) y del salto entre palabras.
  - Banco 09 X1: med, gra y barra ok. Revisión visual de la página 5 de 9 del Gantt de 60 tareas: rótulos, escala y barras presentes.
  - X1 «peq» falla solo en el CSV, y también fallaba en 5aef837. Chrome no entrega la undécima descarga en pocos segundos, sea cual sea el archivo; con una pausa de 6 s el CSV se descarga dos veces seguidas. Es protección de descargas del navegador, no de Chronos.
- **Estado:** Corregido.

### A-43 · P2 · Pegado: fila de datos tomada por cabecera y otras lecturas erróneas
- **Corrección:** cabecera solo con coincidencia exacta de sinónimos, analizador RFC 4180 y detección de delimitador.
- **Pruebas:**
  - Unitaria A-43. Banco 03 PEG-2, PEG-2b, PEG-5, PEG-6, PEG-7 y TAB-2: ok.
  - PEG-8 tiene el criterio invertido: marca fallo cuando el resultado es válido. Lo observado son 2 filas, como espera su texto.
- **Estado:** Corregido.

### A-44 · P2 · XLSX: valores inválidos sustituidos, hojas por posición, sin fechas nativas
- **Corrección:** hojas resueltas por nombre mediante las relaciones del libro, `date1904` y números de serie de Excel. Un valor inválido es un error con mensaje.
- **Pruebas:** unitarias A-44 (3). Banco 03 XLSX-4, XLSX-5 y XLSX-6: ok. Banco 05: la fecha nativa escrita con openpyxl se lee como 2026-12-24.
- **Estado:** Corregido.

### A-45 · P2 · Accesibilidad
- **Corrección:** nombres accesibles, foco y Esc en modales, y paleta con contraste AA (`--on-accent`). **Defectos encontrados en la revalidación:**
  - En tema oscuro, la navegación activa y las barras críticas quedaban en 2,7:1.
  - Las tablas de Informes desbordaban a 390 px.
  - Ambos se corrigieron.
- **Pruebas:** banco 09 A1 = 0, A2 = 0 en los dos temas, A3 = 0 en las 10 vistas, A4 y A5: ok.
- **Estado:** Corregido.

### B-02 · P2 · Apartar la base dañada tras la migración vuelve a publicar los datos de v1.0
- **Corrección:** una migración ya publicada cuyo destino falta queda bloqueada con aviso. Reintentar exige `npm run recover -- --remigrate-v10 --confirm`.
- **Pruebas:** unitaria B-02. Banco 13 B1: ok.
- **Estado:** Corregido.

### B-03 · P2 · «Nuevo ejercicio en blanco» descarta una edición sin guardar
- **Corrección:** el nuevo ejercicio protege antes la edición pendiente.
- **Pruebas:** banco 13 B3: ok.
- **Estado:** Corregido.

### A-46 · P3 · Documentación desactualizada
- **Corrección:** se actualizaron LEEME, MANUAL, README, CHANGELOG, ARCHITECTURE, ALGORITHMS, TESTING-AND-PERFORMANCE, LICENSES (sin vitest) y el informe GP-013. Las leyendas «v1.1» de las capturas se sustituyen por texto sin versión.
- **Pruebas:** revisión documental. Las cifras del ejemplo del manual (§11) coinciden con el banco 11: T = 21, fin 2026-11-22 y 2026-12-01, σ = 1,374.
- **Estado:** Corregido.

### A-47 · P3 · Robustez del servidor estático
- **Corrección:** la lectura estática tolera que el archivo desaparezca entre la comprobación y la lectura. La CSP añade `base-uri 'self'; form-action 'self'; object-src 'none'`.
- **Pruebas:** banco 04 S11 (matriz de seguridad) y S11b: ok. La carrera de retirada no se ha reproducido dinámicamente.
- **Estado:** Corregido (inspección).

### A-48 · P3 · Avisos en dependencias de desarrollo
- **Estado actual** (`npm audit`, 2026-12-03): 0 vulnerabilidades en producción (`--omit=dev`). En desarrollo, 11 avisos (10 moderados, 1 alto en `tar`), todos bajo `@angular/cli` 20.
- **Motivo de no corregir:** la corrección que propone npm es `@angular/cli` 22, una versión mayor. El encargo excluye `npm audit fix --force` y las actualizaciones destructivas.
- **Riesgo:** solo afecta a las herramientas de compilación (manipulación de paquetes al instalar); no se distribuye en la aplicación.
- **Estado:** Pendiente (residual declarado).

### A-49 · P3 · Fechas UTC, referencias fijas y costes innecesarios
- **Corrección:**
  - `localToday` y fecha de referencia del seguimiento.
  - Montículo binario en Kahn y DFS iterativo.
  - Validación memoizada del listado.
  - **Defecto encontrado en la revalidación:** la Tabla buscaba la fila del calendario de forma lineal en cada fila. Ahora usa mapas memorizados.
- **Pruebas:**
  - Unitarias A-49 (2). Banco 03 GRAFO-1: ok.
  - Banco 07: Espacios con 5.000 tareas tarda 508 ms (4.466 ms en la auditoría); la tecla en el Gantt, 33 ms (366 ms).
  - Límite medido: véase «Limitaciones».
- **Estado:** Corregido.

### A-50 · P3 · Vaciar el responsable en Tabla se revierte
- **Corrección:** indicadores `provided`. Un vacío explícito se conserva.
- **Pruebas:** unitarias A-50 (2). Banco 03 TAB-3: ok.
- **Estado:** Corregido.

### A-51 · P3 · Caracteres de control generan SVG inválido
- **Corrección:** `esc` elimina los caracteres de control y los sustitutos aislados.
- **Pruebas:** unitaria A-51. Banco 03 SVG-1: ok. Banco 09 X2: ok.
- **Estado:** Corregido.

### A-52 · P3 · No existe cálculo de probabilidad de finalización
- **Corrección:**
  - `normalCdf` y `completionProbability`: aproximación normal sobre el camino clásico y distribución empírica de la red simulada.
  - Herramienta en la vista PERT.
- **Pruebas:** unitaria A-52, P(T ≤ μ) = 50 % en camino único.
- **Estado:** Corregido.

### B-04 · P3 · La suite no cubre las garantías que más fallan y deja restos
- **Corrección:**
  - Ejecutor `scripts/run-tests.mjs` con sandbox obligatorio y verificación de rutas, incluido un proceso hijo de prueba.
  - Salida compilada dentro del sandbox, informe de restos (código 3) y limpieza con `after()`.
  - Siete archivos de prueba nuevos.
- **Pruebas:** 79/79 en v1.3. Los siete archivos nuevos fallan sobre 5aef837 (`evidencias/v13-tests-sobre-5aef837.txt` de la revalidación).
- **Estado:** Corregido.

## Hallazgos de Codex (30), estado en v1.3

| Hallazgo | Estado en 5aef837 | Estado en v1.3 | Base |
|---|---|---|---|
| P0-01 Migración omite datos | Corregido, residuo B-02 y A-05 | Corregido | B-02, A-05 |
| P0-02 Sobrescritura entre pestañas | Corregido, residuo A-21, A-25 y A-10 | Corregido | A-21, A-25, A-10; U14 |
| P0-03 Tabla borra la EDT | Corregido, residuo A-34 y A-14 | Corregido; EDT desde archivo mitigada | A-14, A-34 |
| P0-04 Edición sin borrador | Parcial | Corregido | A-08, B-03, A-24 |
| P1-01 Lotes parciales | Corregido; introduce A-05 | Corregido | A-05 |
| P1-02 Papelera a medias | Corregido, residuo A-22 | Corregido | A-22 |
| P1-03 Copia inexistente anunciada | Corregido, residuo A-05 | Corregido | A-05 |
| P1-04 Ejemplos reemplazan ediciones | Corregido, residuo A-23 | Corregido | A-23 |
| P1-05 Media PERT suma críticas | Corregido, residuo A-11 y A-12 | Corregido | A-11, A-12 |
| P1-06 Arcos críticos falsos | Caminos con residuo | Corregido | A-12 |
| P1-07 EDT cíclica bloquea el listado | Corregido, residuo A-16 | Corregido | A-16 |
| P1-08 Horizonte truncado | Nuevo efecto A-16 y A-26 | Corregido | A-16, A-26 |
| P1-09 XLSX cambia calendario | Corregido en salida propia | Corregido también con libros externos | A-19, A-20, A-44 |
| P1-10 XLSX sin cuotas | Parcial | Corregido | B-01 |
| P1-11 Lanzador desactiva migración | Corregido | Corregido | 13 B5 |
| P1-12 Sesión de otro perfil | Corregido | Corregido | 08 L1, L4, L5 |
| P1-13 GET sin Host | Corregido | Corregido | 04 S11 |
| P1-14 Ctrl+C sin copia | Corregido | Corregido; cierre con X sin copia final (documentado) | 15 en consola privada |
| P2-01 Aviso de guardado falso | Residuo A-24 y U27 | Corregido | A-24 (U2c), A-36 (U27) |
| P2-02 Copia atrasada | Interacción A-06 | Corregido | A-06 |
| P2-03 Hito, holguras y alertas | Convención discutible (A-13) | Corregido con convención nueva | A-13 |
| P2-04 Árbol EDT de un nivel | Sangría del Gantt en un nivel | Corregido | A-42 |
| P2-05 Formulario vacío con ejemplos | Corregido | Corregido | 13 B3 |
| P2-06 Exportación ilegible | Parcial | Corregido | A-42 |
| P2-07 Artefactos obsoletos | Corregido | Corregido | 08 L6 |
| P2-08 Retención sobre ajenos | Corregido; A-01 | Corregido | A-01, 13 B4 |
| P2-09 CSV con fórmulas | Corregido | Corregido | 03 CSV-1 |
| P2-10 Avisos de desarrollo | Parcial | **Parcial** (0 en producción) | A-48 |
| P2-11 Accesibilidad | Parcial | Corregido | A-45 |
| P3-01 Redondeo PERT | Redondeo en CPM | Corregido (red decimal; Gantt entero documentado) | A-11 |

## Limitaciones y residuos conocidos

- **Tabla con 5.000 filas.**
  - Abrir tarda 2,3 s y cada tecla unos 186 ms, porque la vista previa revalida y recalcula el plan completo (unos 150 ms en el motor, de ellos unos 110 ms de simulación PERT).
  - Con 1.000 filas o menos, la tecla tarda 33 a 36 ms.
  - La búsqueda cuadrática retirada en esta revalidación redujo la apertura de 2,9 a 2,3 s. El resto del coste de montar 5.000 filas editables no se ha aislado.
- **Cierre con la X de la consola.** Los datos quedan íntegros en SQLite, pero Windows no deja tiempo para la copia final y el marcador de ejecución puede quedar. El siguiente arranque comprueba su identidad antes de reutilizarlo.
- **Descargas seguidas en Chrome.** Chrome bloquea la undécima descarga en pocos segundos. Basta con esperar unos segundos entre exportaciones masivas.
- **A-47:** la carrera de retirada del archivo estático no se ha probado dinámicamente.
- **A-48:** avisos de desarrollo pendientes de una actualización mayor de Angular CLI.
- **Gemini:** su informe no se encontró. Ningún hallazgo de Gemini se declara cerrado.

## Incidencia durante la revalidación

Durante el banco 08 (L1), el lanzador de la instantánea encontró dependencias incompletas y ejecutó `npm ci`, como hace su lógica normal.

- Instaló los paquetes públicos fijados en `package-lock.json` dentro de la carpeta de revalidación.
- Usó la caché de npm del perfil de usuario, que queda **fuera del sandbox**.
- No se enviaron datos del proyecto: solo nombres y versiones de los paquetes del lockfile.
- Las ejecuciones posteriores usaron `npm_config_cache` dentro del sandbox.
