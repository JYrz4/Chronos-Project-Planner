# Chronos 2.0 · Cobertura y evolución

Referencia consultada el 4 de diciembre de 2026. La guía oficial identifica **ProjectLibre Desktop 1.9.8** y cubre tareas, dependencias, recursos, calendarios y vistas. La matriz describe Chronos `2.0.0-dev.5` (Fase 5A: estabilización H01–H07, seguridad XML, adaptación a pantallas de portátil y empaquetado ligero Windows x64). Las capacidades Cloud se registran aparte.
[Guía oficial de Desktop](https://projectlibre.com/projectlibre-documentation/) · [Comparativa oficial Desktop y Cloud](https://projectlibre.com/projectlibre-desktop/).

OpenProj aporta el antecedente de planificación local con CPM, Gantt, red y EDT. Los proyectos publicados de OpenProj y ProjectLibre identifican CPAL 1.0. La consulta se usó como inventario y referencia de comportamiento. La implementación, las vistas y los archivos de prueba son propios de Chronos.
[Proyecto histórico OpenProj](https://sourceforge.net/projects/openproj/) · [Distribución de ProjectLibre Desktop](https://sourceforge.net/projects/projectlibre/).

## Matriz funcional

**Existente** indica que Chronos dispone de una función operativa equivalente en su alcance. **Parcial** indica diferencias verificables en semántica, datos o flujo. **Pendiente** indica una capacidad por desarrollar o validar. **No aplicable** indica una función de otro producto o un formato deliberadamente fuera del objetivo.

| Grupo | Función de referencia | Cobertura y evidencia en Chronos |
|---|---|---|
| Proyecto | Crear, abrir, guardar, clonar mediante archivo, plantillas | Existente. Inicio, tabla y catálogo opcional. SQLite local, papelera, JSON portátil y copias. |
| Proyecto | Proyectos abiertos, tablas de información, notas | Parcial. Listado local, fichas, notas de tareas y búsqueda. Edición centrada en un proyecto activo. |
| Proyecto | Opciones por defecto, proyecto calculado desde inicio o desde fin | Parcial. Fecha de inicio, zona y equivalencias configurables en el motor por minutos. Cálculo desde fin pendiente. |
| Tareas | Tabla y cronograma Gantt, edición directa y panel de propiedades | Parcial. En minutos, tabla y Gantt comparten filas virtuales y selección. Edición directa del nombre y edición contextual de propiedades. |
| Tareas | Insertar, eliminar, sangría y EDT/WBS | Existente. Estructura por fases y tareas resumen, movimientos y edición. Comparar las reglas de EDT con planes externos en fase 4. |
| Tareas | Hitos, duraciones y estimaciones | Existente en su alcance. Hitos, horas, días y semanas, duración laboral y transcurrida. PERT decimal en proyectos diarios. |
| Tareas | Dividir actividades, tareas periódicas y proyectos insertados | Pendiente. Verificar sobre Desktop qué operaciones se exponen y si su intercambio XML es reversible. |
| Tareas | Enlaces fin–inicio, inicio–inicio, fin–fin e inicio–fin con adelantos/retrasos | Existente. Las cuatro relaciones con desfases laborables o transcurridos y unidades explícitas en el motor por minutos. |
| Tareas | Restricciones, calendarios y fecha límite | Existente en el alcance desde inicio. Ocho restricciones, intersección de calendarios y fecha límite como aviso. |
| Tareas | Planificación manual, automática y prioridad de nivelación | Existente en Chronos por minutos. Las fechas manuales se mantienen y los conflictos se muestran. La heurística tiene prioridad y holgura. |
| Tareas | Ruta crítica, holguras y conflicto de agenda | Parcial. CPM diario con rutas múltiples. En minutos, pase hacia atrás y tareas críticas por holgura cero, conflictos y comparación sin disponibilidad. |
| Vistas | Gantt, seguimiento del Gantt, comparación con línea base | Parcial. Escalas horaria, diaria, semanal y mensual, fecha de referencia y línea base temporal por minutos. Seguimiento detallado de trabajo real pendiente. |
| Vistas | Red de precedencias y WBS | Existente. Vistas editables a través del modelo y exportaciones vinculadas a la revisión del proyecto. |
| Vistas | Uso de tareas, uso de recursos, gráfico e histograma | Parcial. Comparación de carga y capacidad con gráfico de barras por intervalo y desglose por tarea y recurso. Series editables y costes temporales pendientes. |
| Vistas | RBS y jerarquía de recursos | Pendiente. Recursos con rol y tipo, sin desglose jerárquico independiente. |
| Vistas | Filtros, ordenación y agrupación por campo | Parcial. En minutos, filtro por nombre, código o responsable, orden por jerarquía, nombre o inicio y agrupación por responsable. |
| Vistas | Columnas, tablas de campos, escalas y configuración de vista | Parcial. Columnas y escala de la vista por minutos persistentes en el navegador. |
| Vistas | Deshacer/rehacer, selección y atajos | Parcial. Historial de deshacer y atajos existentes. Faltan selección múltiple y operaciones de cuadrícula coordinadas. |
| Calendarios | Proyecto, tarea y recurso, excepciones y horarios | Existente en minutos. Reutilización, intersección, turnos nocturnos, festivos y disponibilidad en una zona elegida. |
| Recursos | Trabajo, materiales, disponibilidad y tarifas | Parcial. Cinco tipos de recurso, capacidad renovable o consumo por cantidad, ventanas de disponibilidad y tarifas con fecha en Gestión. |
| Recursos | Asignaciones variables, porcentajes y redistribución por tipo de tarea | Parcial. Trabajo, unidades y duración fijos con dedicación uniforme por asignación. Perfiles de dedicación variable pendientes. |
| Recursos | Sobreasignación y nivelación | Chronos calcula la sobreasignación por intervalos y propone nivelación local con confirmación. La ficha oficial anuncia nivelación automática en Cloud. El alcance en Desktop requiere verificación directa. |
| Recursos | Compartir recursos entre proyectos | Pendiente como objetivo propio. La ficha de Desktop delimita la gestión al proyecto individual. |
| Control | Actualización del avance, trabajo real/restante y fechas reales | Parcial. Avance físico, horas, gastos y estimaciones pendientes por fecha efectiva. Agenda, tablero y previsión aprobada del trabajo restante. |
| Control | Líneas base y desviaciones | Existente en su alcance. Varias líneas base inmutables con fechas, intervalos, calendario, asignaciones, recursos y presupuesto. Comparación de alcance y de fechas. |
| Control | Presupuesto, costes de tarea, tarifas, costes reales y restantes | Parcial. Coste horario, consumos, coste fijo, tarifas datadas, compromisos, moneda y gastos confirmados. Previsiones con la hipótesis de CPI persistente. |
| Control | Valor ganado y tablas/informes de coste | Existente en su alcance. BAC, PV, EV, AC, SV, CV, SPI, CPI, EAC, ETC y VAC, con línea base activa y fecha de estado. Detalle por tarea y serie acumulada. |
| Informes | Informes de proyecto, tareas, recursos, quién-hace-qué e impresión | Existente en su alcance. 17 vistas de informes configurables con filtros y agrupación; HTML imprimible, XLSX (17 hojas incl. Cronograma visual), CSV (14 conjuntos) y 7 diagramas SVG/PNG/PDF en A4/A3/Carta. |
| Intercambio | Abrir y guardar XML de Microsoft Project | Existente en formato MSPDI XML (`engine/mspdi.ts` + `engine/mspdi-xml.ts`) con confirmación de zona horaria e informe explícito de compatibilidad y pérdidas; comprobación directa en el binario ProjectLibre Desktop pendiente en este entorno. |
| Intercambio | MPP, POD, MPX, P6/XER u otros formatos nativos | No aplicable; los archivos `.mpp` y `.pod` se rechazan con instrucción clara de exportar XML (MSPDI) desde ProjectLibre o MS Project. |
| Plataforma | Gestión individual local, sin cuenta | Existente en desarrollo. Navegador del sistema, servidor local Node y SQLite. Empaquetador Windows x64 (`build-dist-windows.mjs`, Modalidades A/B con SHA-256) y 5 lanzadores implementados en Fase 5A; validación en portátil físico pendiente. |
| Cloud | Colaboración, roles empresariales y recursos compartidos remotos | No aplicable a la sustitución local inicial. |
| Chronos | PERT, RACI, importación documental y simulación laboral | Alcance propio. PERT y RACI históricos. Registros estructurados con evidencias, riesgos, incidencias, entregables, escenarios independientes y reloj simulado. |
| Chronos y Cloud | Cartera y recursos entre proyectos | Chronos ofrece una cartera local con filtros, prioridades, hitos de referencia y totales por moneda. Cloud ofrece cartera y recursos compartidos. La capacidad global queda pendiente en Chronos. |

[Tareas](https://projectlibre.com/projectlibre-documentation/tasks/) · [Recursos](https://projectlibre.com/projectlibre-documentation/resources/) · [Vistas e informes](https://projectlibre.com/projectlibre-documentation/views/) · [Filtros, orden y grupos](https://projectlibre.com/projectlibre-documentation/filter-sort-and-group/) · [Apertura y guardado](https://projectlibre.com/projectlibre-documentation/overview/).

## Arquitectura de fase 1

- Angular conserva una navegación por proyecto y una preferencia local de interfaz. Profesional, académico y simulación son categorías guardadas en el proyecto. El nivel visual comparte el mismo objeto y motor.
- Un worker común lee datos. Los extractores devuelven evidencias de documentos, tablas y fragmentos. La asignación de columnas y las reglas de Word producen candidatos con procedencia. La pantalla mantiene selección, conflictos y correcciones en memoria hasta confirmar.
- La propuesta usa la misma validación tabular y el mismo planificador que la edición manual. Un proyecto existente se amplía con códigos nuevos, conservando el resto de sus datos. La creación y ampliación confirmadas usan los POST y PUT existentes con identificador de operación. El PUT exige el linaje y la revisión de la propuesta original.
- El modelo de fase 1 identifica nuevas incorporaciones mediante `modelVersion: 2`. La ausencia del campo conserva el contrato anterior de proyectos v1.3. JSON portátil mantiene el sobre `chronos-project/v1` y las copias su formato v1/v2. SQLite sigue almacenando los proyectos en el mismo esquema físico. Leer proyectos anteriores carece de efectos de escritura.
- La Tabla limita el DOM a 46 filas en proyectos de más de 100. Guarda el borrador al editar y difiere el cálculo visible en ese tamaño. La vista PERT conserva la simulación estadística completa. La Tabla mantiene el CPM y las medias decimales sin ejecutar el muestreo en cada edición.

## Fase 2 · Planificación profesional

Los proyectos por minutos usan el contrato explícito `working-minutes/v1`. Los proyectos diarios conservan sus salidas y la conversión genera una copia verificable. Los oráculos de la fase 2 contrastan el cálculo sobre turnos, cambios de hora, precedencias, restricciones, dedicaciones y nivelación. La matriz recoge las funciones verificadas de cada producto. [Contrato del motor](MOTOR-PROFESIONAL.md) · [Pruebas y rendimiento](VALIDACION-FASE-2.md) · [Guía de Desktop](https://projectlibre.com/projectlibre-documentation/)

## Fase 3 · Gestión y control

El modelo 4 añade gestión al motor por minutos. La implementación conserva observaciones por fecha, histórico de correcciones, presupuestos y líneas base. La previsión del trabajo pendiente se confirma por revisión. Los escenarios son copias identificadas con una referencia propia, reloj simulado y acontecimientos que actualizan la copia. [Contrato económico](CONTROL-ECONOMICO-Y-EVM.md) · [Validación de fase 3](VALIDACION-FASE-3.md)

Desktop documenta línea base con costes y seguimiento. El ejemplo de Academy para EVM mediante una fecha de estado pertenece a Cloud. La cartera local, las reglas documentales, el registro de riesgos y la simulación son funciones de Chronos. [Tareas en Desktop](https://projectlibre.com/projectlibre-documentation/tasks/) · [Valor ganado en la Academia de Cloud](https://projectlibre.com/academy/performance-management-earned-value/)

## Fase 4 · Intercambio e informes (implementado en `2.0.0-dev.4`)

- Implementados `engine/mspdi-xml.ts` y `engine/mspdi.ts` con espacio de nombres `http://schemas.microsoft.com/project`, `UID` separado de `ID`, enlaces `0..3` (`FF/FS/SF/SS`) por `PredecessorUID` y `LinkLag` en décimas de minuto (laborable y transcurrido), calendarios con jornadas partidas/nocturnas/excepciones, recursos, asignaciones, costes, línea base 0 y seguimiento, más informe explícito de compatibilidad y pérdidas (`MATRIZ-COMPATIBILIDAD-MSPDI.md`).
- Implementados `engine/professional-xlsx.ts` (17 hojas incl. `Cronograma visual`), `engine/professional-csv.ts` (14 conjuntos), `engine/professional-reports.ts` (17 informes) y `engine/professional-visuals.ts` + `engine/pdf.ts` ampliado (`A4/A3/Letter`, orientación y escala).
- Validación interna completa (casos A–G, `126/126` unitarias y E2E en Chrome). La verificación interactiva abriendo/reexportando directamente en el binario ProjectLibre Desktop sigue **pendiente de comprobación externa** al no estar instalado ese programa en el equipo de desarrollo (`INTEROPERABILIDAD-PROJECTLIBRE.md`).

[MSPDI de tareas](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/task-elements-and-xml-structure?view=project-client-2016) · [PredecessorLink](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/predecessorlink-element?view=project-client-2016).

## Fase 5A · Estabilización, correcciones y distribución ligera (`2.0.0-dev.5`)

- Corregidos los 7 hallazgos de coordinación (`H01`–`H07`), endurecido el analizador XML (`engine/mspdi-xml.ts`) y completada revisión MSPDI (`ScheduleFromStart=0`, `CrossProject=1`, turnos nocturnos exactos, `<Rates>`, `<AvailabilityPeriods>` y líneas base reales sobre calendario) con paquete manual de 6 casos (`tests/fixtures/projectlibre-manual/`).
- Ajustada la interfaz para `1280×720` / `1366×768`, añadido `skip-link`, tramas accesibles no solo por color y rescate explícito ante `QuotaExceededError`.
- Creado empaquetador Windows x64 reproducible (`Modalidad A`: 3,70 MiB / 1,74 MiB ZIP; `Modalidad B`: 91,70 MiB / 35,19 MiB ZIP) y lanzadores separados (`PREPARAR`, `INICIAR`, `ACTUALIZAR`, `VERIFICAR`, `CERRAR`).

## Siguiente etapa pendiente (externa y auditoría independiente)

Ejecutar auditoría independiente integral sobre `2.0.0-dev.5`, probar los 6 casos XML directamente en el binario de ProjectLibre Desktop, validar el rendimiento y autonomía en el portátil físico Ryzen 5 de 8 GB RAM y realizar evaluación manual de accesibilidad con lector de pantalla antes de declarar Chronos 2.0 estable.
