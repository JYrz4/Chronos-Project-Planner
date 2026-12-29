# Cambios de Chronos

## 2.0.0-beta.2 - Candidata correctiva privada

- Corrige la factibilidad de tareas con fin obligatorio MFO, incluidas tareas divididas.
- Limita la programación inversa por las fechas seleccionadas de las sucesoras directas, conservando el cálculo de holguras.
- Añade cuatro regresiones de cartera y estabiliza el orden de una prueba de detección de ciclos.
- Conserva el esquema de datos y la condición beta. Modalidad B autocontenida fuera del alcance; sigue pendiente la validación en proyectos reales.

## 2.0.0-beta.1 · Primera beta pública

- Versión de evaluación derivada de la línea privada 2.0.0-dev.6 (CHR-300), con corrección determinista de la selección de tipos de cambio y revisiones independientes.
- Se publica la instantánea saneada, conservando el esquema de datos y la licencia MIT existente.
- Actualización de seguridad Angular 22.3.2 y TypeScript 6.0.3, sin ampliación funcional. Pruebas específicas de Windows conservadas para CI nativa; Modalidad B autocontenida queda fuera del alcance de esta beta.
- Retroalimentación mediante GitHub Issues; pendiente validación en proyectos reales.


## 2.0.0-dev.6 · Corrección focalizada de distribución Windows x64 antes de auditoría

- **Empaquetador no destructivo (`scripts/build-dist-windows.mjs`):** eliminado `fs.rmSync(outDir)` y la sobrescritura silenciosa de `.zip`; generación exclusiva en directorios nuevos y vacíos rechazando destinos existentes, rutas protegidas/raíces/repositorio/perfiles de datos y enlaces/junctions antes de escribir en disco.
- **Verificador de Windows y esquema estricto:** corregida la expansión anticipada de `%errorlevel%` y variables en bloques entre paréntesis en `VERIFICAR_CHRONOS.cmd`, `INICIAR_CHRONOS.cmd`, `CERRAR_CHRONOS.cmd`, `PREPARAR_CHRONOS.cmd` y `ACTUALIZAR_CHRONOS.cmd`; `verifyWindowsDist` valida estrictamente esquema, rutas relativas POSIX, duplicados insensibles a mayúsculas, tamaños, hashes, ausencia de archivos extra/enlaces y confinamiento `realpathSync`, distinguiendo integridad frente al manifiesto de autenticidad externa.
- **Runtime autocontenido (`node.exe`) y licencias completas:** comprobación previa de cabecera PE Windows x64 (`0x8664`), firma Authenticode `OpenJS Foundation`, `VersionInfo >= 24`, sonda `node:sqlite` y licencia completa oficial `LICENSE` (sin enlaces URL mínimos) antes de ejecutar o empaquetar; inclusión física de `dist/chronos/3rdpartylicenses.txt` además de `LICENSE`, `THIRD-PARTY-NOTICES.md` y `node_modules/fflate/LICENSE`.
- **Cierre seguro y recuperación sin `npm`:** eliminado el fallback `process.kill(..., 'SIGTERM')` sin `shutdownToken` en `scripts/stop-chronos.mjs`; añadido `RECUPERAR_CHRONOS.cmd` y mensajes actualizados en `server/index.ts`, `docs/GUIA-PORTATIL.md`, `docs/DISTRIBUCION-WINDOWS.md` y `docs/ACTUALIZACION-RECUPERACION-V2.md`, aclarando además que cerrar el servidor no guarda cambios aún pendientes en pestañas del navegador.
- **Validación:** añadidas 5 suites negativas y prueba real de Modalidad B sin `node` ni `npm` en `PATH` mediante los `.cmd` reales (`VERIFICAR`, `INICIAR`, `RECUPERAR`, `CERRAR`, offline, guardado, exportación, cierre/reapertura y traslado a carpeta con espacios y caracteres Unicode); regresión completa (`142/142` unitarias + 6 bloques E2E en Chrome).

## 2.0.0-dev.5 · Fase 5A (estabilización, correcciones H01–H07 y distribución ligera)

- **Correcciones MSPDI y gráficas (`H01`–`H05` + esquema):**
  - Tarifas desconocidas (`null`) omiten `<StandardRate>` conservando `null` distinto de `0`; tarifas temporales seleccionan la tarifa vigente por fecha (`statusAt`/`plan.start`) y soportan ida y vuelta `<Rates><Rate>`; `<AvailabilityPeriods>` se exportan y reimportan exactamente.
  - Líneas base importadas sin respaldo engañoso al plan actual (`null` si falta en `<Baseline>`) y segmentos calculados con `CalendarIndex`/`WorkAxis` sobre jornadas partidas y festivos; líneas base parciales conservadas como temporales con aviso explícito.
  - Turnos nocturnos emitidos con `00:00:00` al cierre del día sin pérdida de 1 minuto; detección explícita de `<ScheduleFromStart>0</ScheduleFromStart>` y `<CrossProject>1</CrossProject>`.
  - Gantt profesional exportado sin truncado silencioso (`Math.min(1000, ...)` eliminado): rango completo hasta hitos finales y líneas base previas, adaptación automática de escala anunciada en cabecera (espaciado de fechas `>= 72 px`) y selector opcional de escala/ventana en `/reports`.
- **Seguridad XML (`engine/mspdi-xml.ts`):** validación estricta `NCName`/`QName`, pila de ámbitos `xmlns`/`xmlns:prefix` rechazando prefijos sin declarar, URIs inválidas y atributos duplicados en el mismo espacio de nombres; comprobación de espacio de nombres MSPDI en `<Project>` y límite `MAX_XML_ELEMENTS = 350.000` para soportar planes de 5.000 tareas.
- **Usabilidad, portátiles y cuota de borradores:** diseño compacto `@media (max-width: 1400px)` verificado sin desbordamiento en `1280×720`, `1366×768` y `1920×1080`; enlace `Saltar al contenido principal`; patrón diagonal accesible en barras críticas y sobrecargas; fallback explícito en memoria ante `QuotaExceededError` con tarjeta `role="alert"` y descarga JSON inmediata; precedencia `saving` corregida para proyectos grandes.
- **Distribución Windows x64 y lanzadores separados:** empaquetador `scripts/build-dist-windows.mjs` (Modalidades A y B con manifiesto SHA-256 y `--verify`/`--zip`), cierre seguro `POST /api/shutdown` + `scripts/stop-chronos.mjs`, y accesos separados `PREPARAR_CHRONOS.cmd`, `INICIAR_CHRONOS.cmd`, `ACTUALIZAR_CHRONOS.cmd`, `VERIFICAR_CHRONOS.cmd` y `CERRAR_CHRONOS.cmd`.
- **Validación y paquetes:** paquete manual de 6 casos ProjectLibre Desktop (`tests/fixtures/projectlibre-manual/`), `137/137` pruebas unitarias, 6 bloques E2E en Chrome (`E2EV1`, `E2E`, `E2EPro`, `E2EManagement`, `E2EPhase4` con `H07` corregido y `E2EPhase5A` con benchmarks `20..5.000` separados y traslado entre perfiles). Versión única sincronizada (`engine/version.ts`, `package.json`, `package-lock.json`, `H06`).

## 2.0.0-dev.4 · Fase 4

- Interoperabilidad bidireccional XML MSPDI con analizador seguro sin dependencias (`DOCTYPE`, `ENTITY`, XXE, XSLT, ciclos, UIDs duplicados y límites de tamaño/profundidad rechazados) y rechazo explícito de `.mpp` y `.pod` binarios indicando exportar a XML.
- Revisión previa en el Centro de importación para archivos XML (ProjectLibre / MS Project): confirmación obligatoria de zona horaria IANA, calendario con jornadas partidas/nocturnas y excepciones, dependencias `FS/SS/FF/SF` por `PredecessorUID` con `LinkLag` en décimas de minuto (laborable y transcurrido), recursos, asignaciones, costes, línea base 0 y seguimiento, más informe explícito de compatibilidad y pérdidas.
- Exportación MSPDI sin mutar el proyecto origen, con previsualización obligatoria de datos no representables antes de confirmar descarga.
- Libro Excel profesional (`.xlsx`) de hasta 17 hojas seleccionables (incluido `Cronograma visual`), con tipos numéricos/fecha reales, celdas vacías en valores indeterminados y sin macros ni fórmulas activas.
- Exportador CSV profesional de 14 conjuntos de datos, separador configurable (`;`, `,`, `\t`), BOM UTF-8 y protección contra inyección de fórmulas sin corromper importes negativos.
- 17 vistas de informes configurables con filtros, agrupación, separación real/planificado/simulación y exportación a HTML imprimible, PDF, XLSX y CSV; 7 exportaciones visuales vectoriales/PNG/PDF con papel `A4`/`A3`/`Letter`, orientación y escala multipágina.

## 2.0.0-dev.3 · Fase 3

- Seguimiento con fecha de estado, avance físico, horas, gastos, fechas reales, correcciones y previsión confirmada de trabajo pendiente.
- Presupuesto, costes por tarifa y periodo, compromisos, varias líneas base económicas y valor ganado con datos ausentes identificados.
- Agenda y tablero de ejecución, listas de comprobación, entregables, riesgos, incidencias, cambios y cartera local.
- Escenarios independientes con reloj, acontecimientos y comparación con una referencia capturada. Importación de registros estructurados y conservación en JSON y copias.

## 2.0.0-dev.2 · Fase 2

- Motor por minutos con calendarios de proyecto, tarea y recurso, turnos nocturnos, excepciones, desfases y ocho restricciones. Las tareas manuales conservan sus instantes y muestran conflictos.
- Tipos de tarea de duración, trabajo y unidades fijas. Recursos renovables y materiales, carga por intervalos y nivelación con vista previa y comprobación de revisión.
- Tabla y cronograma profesional compartidos, con virtualización, escalas por hora, día, semana o mes, línea base, holgura y preferencias de columnas.
- Importación documental por minutos con unidades explícitas y procedencia. Conversión voluntaria mediante copia de planes históricos. JSON portátil, borradores y respaldo SQLite conservan el contrato de minutos.

## 2.0.0-dev.1 · Fase 1

- Inicio con creación de proyectos, importación documental y simulación identificada. Niveles sencillo y profesional sobre los mismos datos.
- Centro de importación con selección de hojas y tablas XLSX, DOCX estructurado, archivos de texto y apertura de archivos portátiles. Revisión de procedencia, conflictos y datos ausentes antes de aplicar cambios.
- Incorporación atómica de tareas a proyectos nuevos o existentes. Revisión y linaje se verifican al confirmar una ampliación.
- Tabla virtualizada, vista previa diferida en proyectos grandes y cálculo PERT estadístico disponible en su vista.
- Perfil de desarrollo separado de la instalación estable. Inventario de cobertura, manuales y pruebas de fase 1.

## 1.3.0

- **Copias.**
  - Los ajustes de un paquete no se aplican al importar.
  - Retención escalonada (10/24/7/4). Las copias manuales y previas a restaurar no se podan; reducir la retención pide confirmación.
  - Vista previa y restauración parcial confirmada, con estrategia ante conflictos.
  - Descarga en partes, borrado de copias, cuarentena de filas dañadas e integridad en tres niveles.
- **SQLite.**
  - Linaje de proyecto y operación idempotente.
  - Diagnóstico de base dañada y `npm run recover`.
  - Una migración de v1.0 ya publicada no se repite sin autorización.
- **Cálculo.**
  - Red PERT decimal y regla del camino clásico. El hito de inicio ya no crea caminos falsos.
  - Hitos de fin fechados al cierre del día. Probabilidad de finalización.
  - La holgura de un resumen es la mínima de sus hijos.
  - Validación estricta con límites de fecha y horizonte.
- **Importación.**
  - Importador común en Bienvenida, Espacios e Informes.
  - XLSX con tokenizador lineal en un worker, hojas por nombre y fechas nativas.
  - Pegado con sinónimos de cabecera, asignación manual de columnas, CC/CF y reemplazo explícito con vista previa.
- **Interfaz.**
  - Estado de guardado por proyecto, cambio de proyecto seguro y cambios del inspector con aviso de pendiente.
  - Recursos editables, calendario de 42 días, arrastre preciso y confirmaciones en Kanban y en el borrado definitivo.
  - Contraste AA en los dos temas.
- **Exportación.** Páginas con columna y escala repetidas, sangría EDT, CSV con «;» y coma decimal, y rótulos partidos entre palabras.
- **Pruebas.** Ejecutor en sandbox con verificación de rutas y control de restos, y siete suites nuevas. [Trazabilidad y limitaciones](docs/AUDITORIA-CORRECCIONES-v1.3.md)

## 1.2.0

- Migración SQLite por snapshot verificado, revisiones optimistas y recuperación de borradores desde la edición.
- Papelera y restauración transaccionales. Copias completas v2, estado por destino y retención limitada a copias propias.
- Correcciones de holguras, calendarios largos, ruta crítica, EDT y PERT en redes con solapes o caminos paralelos.
- Metadatos de calendario en XLSX, importación acotada en un worker, CSV con protección de literales y PDF paginado.
- Lanzador por perfil, manifiesto de compilación y apagado cooperativo en Windows.
- Suite con `node:test` y regresiones con datos sintéticos. [Trazabilidad y limitaciones](docs/AUDITORIA-CORRECCIONES-v1.2.md)

## 1.1.0

- Tabla estilo Excel, ejemplos opcionales, inicio mediante lanzador de Windows y copias JSON.
