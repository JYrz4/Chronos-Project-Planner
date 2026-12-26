# Correcciones de la auditoría de Chronos v1.2

Referencia auditada `ca748d707de15bde5b6eea3bda23f691593405e1`. Los datos, las bases, los marcadores y los puertos de la verificación fueron sintéticos y aislados. Los resultados se contrastaron con el informe local GP-013 y sus bancos de prueba. El informe de Gemini no estaba en las ubicaciones autorizadas.

## Matriz de los 30 hallazgos

Los nombres abreviados en la última columna apuntan a [motor](../tests/v12-engine.test.ts), [SQLite](../tests/v12-storage.test.ts), [lanzador](../tests/launcher.test.ts), [manual](../tests/tabular-and-lifecycle.test.ts) y [E2E](../scripts/check-v12-e2e.mjs). La evidencia generada queda en la carpeta local de auditoría.

| Hallazgo | Estado | Causa | Corrección y archivos | Prueba y resultado |
|---|---|---|---|---|
| P0-01 | Corregido | Copia independiente de base y WAL | Snapshot oficial, huella de registros, integridad, estado persistente y publicación exclusiva en `server/storage.ts` | SQLite y código real v1.0. El checkpoint y la interrupción preservaron las dos filas y la papelera al reintentar. |
| P0-02 | Corregido | Reemplazo sin revisión | `server/db.ts`, `server/app.ts` y `workspace.store.ts` aplican revisión, SQL condicional, cola y comparación | SQLite obtuvo 200 y 409. E2E conservó A y guardó B como copia. |
| P0-03 | Corregido | Tabla reconstruía hojas sin padres | `engine/tabular.ts` aplica cambios sobre hojas y preserva registros y enlaces | Motor y E2E conservaron IDs, padres, notas y dependencias. |
| P0-04 | Corregido | El primer borrador esperaba el debounce | `drafts.ts`, Tabla y almacén guardan desde la edición, con formato portátil | Motor cubrió varias pestañas y proyectos. E2E recuperó la edición previa al cierre. El cambio de origen requiere exportar el borrador. |
| P1-01 | Corregido | Validación durante el lote | `server/backups.ts`, `server/app.ts` y `server/db.ts` validan antes y confirman en transacción | SQLite. Un lote mixto falló y dejó cero filas nuevas. |
| P1-02 | Corregido | Traslado en dos commits | `server/db.ts` transaccional, con revisión al restaurar | SQLite. El fallo en el borrado conservó la versión activa sin fila en papelera. |
| P1-03 | Corregido | El estado de intento se anunciaba como copia | `server/backups.ts` verifica la escritura y separa destinos. Informes muestra sus estados | SQLite. En fallo externo se preservó la copia local. Con ambos destinos fallidos dio `created: false`. |
| P1-04 | Corregido | Carga de ejemplos sobrescribía IDs | `server/db.ts` inserta solo ejemplos ausentes. El cliente conserva los existentes | SQLite conservó el ejemplo editado tras cargar otra vez. |
| P1-05 | Corregido | Suma de la unión de tareas críticas | `engine/scheduler.ts` y `engine/pert.ts` evalúan la red y estiman su media por simulación | Motor. Paralelo 2, SS +2 da 5, FS +2 da 9. |
| P1-06 | Corregido | Criticidad basada en extremos | `engine/scheduler.ts`, `engine/exporters.ts` y Tabla usan vínculos ajustados y caminos máximos | Motor. Dos tareas críticas con SS −1 no colorearon el arco. |
| P1-07 | Corregido | Jerarquía cíclica persistida antes de enriquecer | Validación EDT y listado aislado en `engine/validation.ts`, `server/app.ts` | SQLite. Rechazó el alta inválida y devolvió el proyecto sano ante un legado defectuoso. |
| P1-08 | Corregido | Corte silente de 15.000 pasos | Conteo por semanas y festivos en `engine/calendar.ts` | Motor. 18.000 días naturales terminan el 12-02-2076. |
| P1-09 | Corregido | El libro omitía el calendario | Hoja Proyecto, identificadores y metadatos en `engine/xlsx.ts` | Motor y E2E conservaron fecha, calendario y vínculos. JSON conserva también el historial. |
| P1-10 | Corregido | Lectura ZIP y análisis sin cuotas | Límites comprimidos, de expansión, entradas y filas en `engine/xlsx.ts`. Importación en worker | Motor rechazó ZIP corrupto y tamaño fuera de límite. E2E importó con worker. |
| P1-11 | Corregido | Lanzador convertía el valor predeterminado en override | `scripts/launch-chronos.mjs`, `scripts/profile.mjs` y `server/storage.ts` conservan la intención del entorno | Código y banco v1.0. El launcher deja sin definir el override cuando el usuario no lo indicó. |
| P1-12 | Corregido | Salud mínima y carrera entre instancias | Bloqueos, PID, versión, perfil, instancia y marcador en `scripts/profile.mjs`, `scripts/launch-chronos.mjs` y `server/index.ts` | Lanzador. Dos arranques concurrentes y otro perfil con puerto ocupado. |
| P1-13 | Corregido | GET omitía Host y la escritura usaba cabecera fija | `server/security.ts` y `server/app.ts` validan origen completo y autenticación de sesión para mutar | SQLite y E2E. Origen distinto y token ausente fueron rechazados. |
| P1-14 | Corregido | Windows terminaba el hijo con `kill()` | IPC cooperativo en lanzador e índice | Consola Windows. Ctrl+C produjo copia `shutdown`, cerró SQLite y retiró el runtime. |
| P2-01 | Corregido | Aviso de éxito pese al error | Resultado del guardado en Tabla y almacén, estado local explícito | E2E. Fallo de transporte dejó borrador y reintento conservó el trabajo. |
| P2-02 | Corregido | La cadencia dejaba cambios en espera y el paquete omitía papelera | Temporizador y paquete v2 en `server/backups.ts` | SQLite verificó contenido completo y el cierre en Windows verificó la copia pendiente. |
| P2-03 | Corregido | Fin inclusivo aplicado a hitos, holgura sin fin común y aviso EDT ausente | `engine/scheduler.ts` conserva último día, fecha final y aviso de resumen | Motor. Tres comprobaciones independientes. |
| P2-04 | Corregido | Sangría binaria en el grafo EDT | `engine/exporters.ts` recorre hijos y dibuja su vínculo real | Motor. Se comprobó profundidad padre, hija y nieta. |
| P2-05 | Corregido | Proyecto nuevo con actividades ficticias | Filas vacías y guardado de cero actividades en Tabla, `demoData.ts` y validación | Motor y E2E. SQLite guardó un proyecto con cero tareas. |
| P2-06 | Corregido | Raster único, recorte y ASCII | `engine/pdf.ts`, `engine/exporters.ts`, Gantt y `diagram-export.ts` conservan caracteres y escala, con paginación | E2E descargó PDF de Gantt y Gantt de 1000 tareas. El texto completo se conserva en las etiquetas SVG. |
| P2-07 | Corregido | Solo se comprobaba presencia de archivos | Huellas de entradas y compilación en `scripts/build-manifest.mjs`; dependencias del lockfile | Lanzador con build manifiesto. Fuentes y artefactos quedan vinculados. |
| P2-08 | Corregido | Retención por nombre y apertura léxica | `server/backups.ts` comprueba carpeta, tipo, identidad y firma | SQLite. Retuvo una propia y mantuvo la copia ajena. |
| P2-09 | Corregido | CSV trataba fórmulas como texto sin protección | `engine/exporters.ts` distingue texto y números | Motor verificó la serialización sin activar fórmulas. |
| P2-10 | Parcial | Versiones de herramientas de desarrollo afectadas | `package.json`, lockfile y pruebas sustituyen Vitest por `node:test` | Cotejo OSV posterior. Eliminados cuatro avisos vinculados a Vitest. Quedan cuatro avisos de herramientas Angular CLI, detallados abajo. |
| P2-11 | Corregido | Indicador oculto y formularios sin etiqueta | App, CSS, Tabla y Gantt con estado visible, etiquetas y foco de teclado | E2E verificó indicador a 390 px y Ctrl+S. |
| P3-01 | Corregido | Redondeo intermedio y piso decimal arbitrario | `engine/pert.ts` conserva valores hasta presentación | Motor y manual. Te 0,05 y varianza 17/9 sin redondeo intermedio. |

## Resultados de verificación

Pasaron la compilación, el typecheck, 28 pruebas de la suite y 30 comparaciones del banco matemático original adaptado al contrato de v1.2. Se ejecutaron el E2E nuevo y el banco de pantallas anterior con Chrome sin GPU. Con el código real de v1.0, el checkpoint intercalado y la interrupción antes de publicar conservaron proyectos y papelera en el destino verificado. Ctrl+C por el lanzador produjo la copia final y retiró el marcador.

| Tareas | CPM paralelo, ms | CPM en cadena, ms | Filas Gantt montadas | Abrir Gantt desde Tabla, con guardado, ms |
|---:|---:|---:|---:|---:|
| 20 | 0,11 | 0,15 | 21 | 69,89 |
| 100 | 0,47 | 0,71 | 29 | 116,78 |
| 350 | 2,42 | 2,67 | 29 | 121,00 |
| 1000 | 15,96 | 12,90 | 29 | 537,68 |

El caso de 1000 actividades generó un PDF A4 horizontal de 56 páginas. Se revisó visualmente una página interior y el PDF del ejercicio, con caracteres españoles en el encabezado. Los tiempos de CPM son medianas de nueve ejecuciones, y los de navegador corresponden a una tanda.

## Dependencias

El catálogo público OSV del 1 de diciembre UTC se contrastó sin enviar el inventario del repositorio. La retirada de Vitest eliminó GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8, GHSA-5gmw-xhrv-c9v3 y GHSA-85c8-ppgw-ccpr. El lockfile resultante no tiene coincidencias de producción en ese catálogo.

| Aviso residual | Dependencia | Alcance y alternativa |
|---|---|---|
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | glob 13.0.7 | Patrones de exclusión durante tareas de desarrollo de Angular CLI. La corrección publicada requiere glob 14.0.6 o una versión posterior compatible. |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | minimatch 10.2.6 | Semántica de literales en la cadena de herramientas. La corrección publicada requiere minimatch 11.0.8. |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | minimatch 10.2.6 | Consumo de recursos con patrones de herramientas. Corregido en 11.0.1. |
| [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm) | tar 7.5.24 | Extracción en la cadena de paquetes de desarrollo. Corregido en tar 8.0.0. XLSX de ejecución usa otra biblioteca. |

Angular CLI 20.3.43 continúa usando rangos de versiones mayores antiguas en sus herramientas. Se conservó su árbol soportado. Sustituir esas versiones mayores por overrides requiere verificar la CLI y sus funciones de instalación por separado.

## Límites

La migración publica el archivo en un volumen local con soporte de enlaces de archivo y conserva las bases divergentes para revisión. La detección preventiva consulta el puerto conocido de v1.0. Los borradores de navegador requieren el mismo origen o el intercambio explícito del archivo portátil. Una terminación forzada puede omitir el cierre cooperativo y la copia final. Las pruebas verifican Chrome y el importador propio, sin establecer compatibilidad en Excel, LibreOffice u otros sistemas.
