# Chronos 2.0 Beta · Planificación temporal, Gantt y PERT/CPM

**Versión `2.0.0-beta.2` · Beta pública, en desarrollo.** Interoperabilidad con ProjectLibre Desktop mediante **XML MSPDI** (importación/exportación revisada en Fase 5A con tarifas desconocidas, periodos `<Rates>` y `<AvailabilityPeriods>`, líneas base sobre calendario y seguridad XML endurecida), **libro Excel profesional (`.xlsx`)** con 17 hojas, **exportación CSV** (14 conjuntos), **17 informes configurables** y **7 diagramas vectoriales/PDF** sin truncado silencioso. Los proyectos diarios conservan íntegro su motor CPM y PERT.


> **Beta pública.** El mantenedor ha comprobado personalmente el funcionamiento inicial de la candidata anterior en Windows; esta beta incluye una actualización de seguridad de las herramientas y bibliotecas de compilación pendiente de su revisión personal. Las pruebas automatizadas no sustituyen una validación con proyectos reales, todavía pendiente. Conserva copias y verifica los resultados; no uses estimaciones como compromisos contractuales. Envía errores y sugerencias mediante GitHub Issues de este repositorio, sin datos de clientes, credenciales ni proyectos privados.

## Beta pública: arrancar desde una descarga de GitHub

Esta beta deriva de Chronos 2.0.0-dev.6 y conserva el esquema de datos. El desarrollo previo se realizó en privado; la historia pública comienza con esta exportación saneada. Consulta [CHR-300](docs/CHR-300.md) para funciones, verificaciones y pendientes.

**Desde código fuente, Windows x64:** descarga la revisión aprobada (ZIP o clon), extrae en una carpeta nueva. Requisitos: Node.js **24 LTS, mínimo 24.15.0 (24.24.0 recomendado)** con npm en PATH, navegador Edge/Chrome y acceso a Internet durante la primera instalación. No se requieren servicios de pago.
1. Abre PowerShell en la carpeta que contiene `package.json`.
2. Ejecuta `node --version` (se ha comprobado con 24.24.0).
3. Ejecuta `npm.cmd ci --ignore-scripts --no-audit --no-fund` y luego `npm.cmd run build`.
4. Ejecuta `.\INICIAR_CHRONOS.cmd` o haz doble clic en ese archivo; se abre el navegador local (el puerto libre se comunica). Alternativa: `node scripts/launch-chronos.mjs --prepared`.
5. Para finalizar, `.\CERRAR_CHRONOS.cmd`. No sobrescribas carpetas de versiones anteriores sin respaldo.

El acceso habitual `PREPARAR_CHRONOS.cmd` equivale a preparar dependencias y compilar. Con un paquete portable preparado **Modalidad A**, no ejecutes npm: extrae el ZIP nuevo, conserva Node 24+ instalado, verifica `VERIFICAR_CHRONOS.cmd` y abre `INICIAR_CHRONOS.cmd`. La modalidad B requiere el runtime oficial firmado y su licencia completa; no se afirma que esté empaquetada. [Guía de distribución](docs/DISTRIBUCION-WINDOWS.md).

Antes de abrir una candidata con una base real, exporta y conserva una copia. Para evaluar con datos independientes, define en una misma ventana PowerShell `$env:CHRONOS_DATA_DIR = "$env:TEMP\Chronos-CHR300-prueba"` y arranca desde ella; se conserva aparte del perfil habitual. No se debe mezclar un perfil de prueba con datos de uso diario.

En **Cartera → Economía** puedes consultar por moneda, cartera/programa y proyecto, ver la serie temporal, declarar tipos directos de cambio solo para ese informe y descargar CSV/XLSX. No se modifican presupuestos, línea base ni proyectos desde la consulta.

- [Correcciones de fase 5A (H01–H07 y mejoras)](docs/CORRECCIONES-FASE-5A.md)
- [Validación, benchmarks y capturas de fase 5A](docs/VALIDACION-FASE-5A.md)
- [Distribución ligera Windows x64 y licencias](docs/DISTRIBUCION-WINDOWS.md)
- [Guía rápida para el portátil de clase](docs/GUIA-PORTATIL.md)
- [Pruebas externas pendientes y paquete manual (6 casos)](docs/PRUEBAS-EXTERNAS-PENDIENTES.md)
- [Interoperabilidad con ProjectLibre Desktop (MSPDI)](docs/INTEROPERABILIDAD-PROJECTLIBRE.md)
- [Matriz de compatibilidad MSPDI](docs/MATRIZ-COMPATIBILIDAD-MSPDI.md)
- [Manual de informes y exportaciones](docs/MANUAL-INFORMES-Y-EXPORTACIONES.md)
- [Validación, rendimiento y evidencia de fase 4](docs/VALIDACION-FASE-4.md)
- [Cobertura frente a ProjectLibre y hoja de ruta](docs/CHRONOS-2-COBERTURA.md)
- [Manual de importación documental](docs/IMPORTACION-DOCUMENTAL.md)
- [Preparación, actualización y recuperación](docs/ACTUALIZACION-RECUPERACION-V2.md)
- [Manual de planificación profesional](docs/MANUAL-PLANIFICACION-PROFESIONAL.md)
- [Contrato del motor profesional](docs/MOTOR-PROFESIONAL.md)
- [Manual de seguimiento y simulación laboral](docs/MANUAL-SEGUIMIENTO-Y-SIMULACION.md)
- [Control económico y valor ganado](docs/CONTROL-ECONOMICO-Y-EVM.md)
- [Validación, rendimiento y capturas de fase 3](docs/VALIDACION-FASE-3.md)
- [Validación, rendimiento y capturas de fase 2](docs/VALIDACION-FASE-2.md)

**Chronos** es una aplicación web profesional y académica para planificar proyectos complejos y ejercicios de clase, calcular rutas críticas (CPM), holguras y estimaciones PERT de tres puntos, distribuir recursos y responsabilidades RACI, coordinar tableros Kanban sincronizados y exportar diagramas e informes sin conexión a Internet una vez instalada.

> **Inicio rápido en Windows:** haz **doble clic** en **[INICIAR_CHRONOS.cmd](INICIAR_CHRONOS.cmd)** *(usa **[PREPARAR_CHRONOS.cmd](PREPARAR_CHRONOS.cmd)** la primera vez desde código fuente, **[VERIFICAR_CHRONOS.cmd](VERIFICAR_CHRONOS.cmd)** para comprobar integridad, **[RECUPERAR_CHRONOS.cmd](RECUPERAR_CHRONOS.cmd)** para diagnóstico y recuperación sin `npm`, **[ACTUALIZAR_CHRONOS.cmd](ACTUALIZAR_CHRONOS.cmd)** para recompilar sin tocar datos y **[CERRAR_CHRONOS.cmd](CERRAR_CHRONOS.cmd)** para cierre limpio)*.
>
> **Guías de utilización en español:**
> - Guía práctica para portátil y traslado entre PCs: **[GUIA-PORTATIL.md](docs/GUIA-PORTATIL.md)**
> - Guía rápida de arranque y cierre seguro: **[LEEME.txt](LEEME.txt)**
> - Manual completo paso a paso (con capturas reales y ejemplo académico reproducible): **[MANUAL-DE-USUARIO.md](MANUAL-DE-USUARIO.md)**
>
> **Aviso metodológico:** Las estimaciones PERT, fechas calculadas, curvas de progreso y costes orientativos introducidos por el usuario son instrumentos conceptuales de apoyo y **no constituyen predicciones garantizadas ni compromisos contractuales**. Las instalaciones nuevas arrancan completamente vacías; los proyectos de ejemplo son opcionales y ficticios.

---

## Novedades de Chronos v1.3

- **Copias que no se pierden.**
  - Importar un archivo ajeno no cambia tus ajustes.
  - La retención escalonada guarda horas, días y semanas. Las copias manuales y las previas a restaurar no se borran solas.
  - Antes de restaurar, una vista previa muestra lo que entra, lo que coincide y lo que no se puede recuperar.
- **Recuperación.** Una fila dañada queda en cuarentena sin bloquear el resto. Una base dañada se diagnostica al arrancar, con pasos y `npm run recover`.
- **Cálculo.**
  - Red PERT decimal, separada del calendario entero.
  - Los hitos de entrega se fechan el día en que termina la tarea.
  - Probabilidad de finalización.
- **Importación y pegado.**
  - Un importador común en Bienvenida, Espacios e Informes.
  - XLSX robusto, procesado en segundo plano.
  - Cabeceras en español reconocidas, asignación manual de columnas y reemplazo de tabla con vista previa.
- **Guardado honesto.** El estado es por proyecto. Un cambio de proyecto protege primero la edición pendiente.

Detalle y trazabilidad: [correcciones v1.3](docs/AUDITORIA-CORRECCIONES-v1.3.md).

## Novedades de Chronos v1.2

- **Arranque simplificado de doble clic (`INICIAR_CHRONOS.cmd` + `scripts/launch-chronos.mjs`):** comprueba dependencias/compilación, evita instancias duplicadas, selecciona el puerto libre real (`4300+`) y abre el navegador cuando SQLite está listo, sin permisos de administrador.
- **Aplicación inicialmente vacía y ejemplos seguros:** las bases de datos nuevas arrancan con `0` proyectos y muestran una pantalla de bienvenida; los ejemplos opcionales se cargan bajo demanda y se retiran con confirmación sin tocar nunca proyectos reales ni repoblarse al reiniciar.
- **Tabla rápida estilo Excel (`Tabla`):** introducción ágil en *Modo sencillo (clase)* o *Modo completo*, pegado directo desde Excel/Calc (`Ctrl+V`), validación de códigos/predecesoras/ciclos/PERT y cálculo instantáneo en **días laborables configurables (con festivos)** o **días naturales (L–D)**.
- **Protección de datos.** SQLite aplica revisiones por proyecto y conserva el borrador cuando hay conflicto. La migración de v1.0 verifica una instantánea, y las copias completas incluyen proyectos, papelera y ajustes portátiles.
- **Cálculo y exportación.** Las rutas críticas siguen vínculos ajustados. PERT distingue el camino clásico de la estimación de la red. XLSX conserva fecha y calendario, y los diagramas grandes se dividen en páginas PDF o PNG.

---

## Capturas reales de ejemplos

Las capturas de esta sección documentan interfaces de fases anteriores con proyectos de demostración; pueden variar respecto a la candidata actual. El flujo de carteras y economía de CHR-300 se describe en su [nota técnica](docs/CHR-300.md).

### Bienvenida vacía, Tabla rápida estilo Excel y Cronograma Gantt

| Bienvenida inicial vacía | Tabla completa con PERT/CPM |
| :---: | :---: |
| ![Bienvenida vacía en Chronos](docs/screenshots/manual-01-bienvenida.png) | ![Tabla editable con PERT/CPM e indicador Guardado](docs/screenshots/manual-04-tabla-completa-pert.png) |

![Cronograma Gantt del ejercicio académico en días naturales](docs/screenshots/manual-05-gantt-ejercicio.png)

![Cronograma Gantt en tema claro sobre proyecto de ingeniería](docs/screenshots/desktop-gantt-light.png)

![Cronograma Gantt en tema oscuro](docs/screenshots/desktop-gantt-dark.png)

### Red PERT / Precedencias, EDT/WBS, Tablero Kanban, Académico y Copias de Seguridad

![Red PERT/CPM y calculadora de tres puntos](docs/screenshots/manual-06-pert-cpm-holguras.png)

![Árbol EDT / WBS](docs/screenshots/desktop-wbs.png)

![Tablero Kanban sincronizado](docs/screenshots/desktop-kanban.png)

![Planificación académica y matriz RACI](docs/screenshots/desktop-academic.png)

![Informes y exportación de proyectos de ejemplo](docs/screenshots/desktop-reports.png)

La configuración y restauración de copias se explica en el [manual de usuario](MANUAL-DE-USUARIO.md).

### Tablet (834×1194) y Móvil (390×844)

| Tablet | Móvil (Gantt) | Móvil (Espacios) |
| :---: | :---: | :---: |
| ![Gantt en tablet](docs/screenshots/tablet-gantt.png) | ![Gantt en móvil](docs/screenshots/mobile-gantt.png) | ![Espacios en móvil](docs/screenshots/mobile-workspaces.png) |

---

## Modelo único y 10 vistas sincronizadas

Todas las vistas comparten un único estado reactivo (`ChronosProject`) calculado de forma determinista por `engine/` y protegido en SQLite local:

- **Espacios y Bienvenida (`workspaces`)**: pantalla inicial limpia, gestión multiproyecto, archivado, creador **"Gantt rápido en 3 pasos"** (laborables o naturales), 7 plantillas reutilizables, carga/retirada segura de ejemplos opcionales y **papelera de proyectos eliminados con recuperación**.
- **Tabla rápida (`table`)**: edición estilo Excel para clase, pegado tabulado (`Ctrl+V`), modo sencillo o completo, selector claro **Días laborables / Días naturales** y autoguardado con `Ctrl+S`.
- **Cronograma Gantt (`gantt`)**: escalas diaria/semanal/mensual/trimestral, zoom, arrastre y redimensionado de barras, dependencias `FS/SS/FF/SF`, hitos, línea base, ruta crítica con trama diagonal accesible y virtualización por encima de 50 filas.
- **PERT y EDT/WBS (`network`)**: diagrama AON (`ES/EF/LS/LF`, holguras y varianza), calculadora PERT (`O`, `M`, `P`) y organigrama EDT/WBS.
- **Tablero Kanban (`kanban`)**: 5 columnas sincronizadas bidireccionalmente con estado y progreso.
- **Académico y trabajo grupal (`academic`)**: asignaturas, exámenes, prácticas, entregas y matriz RACI.
- **Recursos (`resources`)**: capacidad diaria, indisponibilidades, sobreasignaciones y costes orientativos opcionales introducidos por el usuario.
- **Calendario (`calendar`)**: vistas Mensual, Semanal y Agenda con filtros académicos.
- **Seguimiento (`tracking`)**: progreso planificado frente a real, líneas base, Curva S e historial de cambios.
- **Informes, Modo Presentación (`P`) y Copias (`reports`)**: pantalla completa interactiva, exportación **PDF, PNG, SVG, Excel (`.xlsx`), CSV, JSON e HTML imprimible**, copias automáticas con retención configurable, carpeta externa y descarga/restauración completa.

---

## Decisiones tecnológicas y separación de datos

En el equipo destino se verificó la disponibilidad de **Node.js `v24.16.0`**, **npm `11.13.0`** y el módulo SQLite nativo integrado **`node:sqlite` (`DatabaseSync`)**, mientras que `javac`, `mvn` y `gradle` no estaban instalados (únicamente un JRE 8 insuficiente para Spring Boot 3+). En coherencia con las indicaciones del proyecto:

- **Frontend:** **Angular 20 LTS (`20.3.35`)** + **TypeScript `5.8`** + **SVG y CSS3 nativo**, con tipografías self-hosted SIL OFL 1.1 (`@fontsource/fraunces`, `@fontsource/ibm-plex-sans`, `@fontsource/ibm-plex-mono`).
- **Backend y persistencia real:** **Servidor HTTP local en Node.js 24 (`127.0.0.1`) + SQLite (`node:sqlite` con WAL y `synchronous = FULL`)** con datos del usuario almacenados fuera del repositorio (`%LOCALAPPDATA%\Chronos\` en Windows).
- **Motor compartido (`engine/`).** TypeScript para Angular, servidor SQLite y pruebas con `node:test`.

---

## Instalación y ejecución local (sin conexión tras instalar)

### Opción recomendada en Windows
Haz **doble clic** en **[INICIAR_CHRONOS.cmd](INICIAR_CHRONOS.cmd)** en la raíz del proyecto.

### Opción por terminal
```bash
npm install
npm run build
npm start
```

| Comando | Descripción |
| :--- | :--- |
| `npm run typecheck` | Verificación estricta TypeScript (Angular + servidor) |
| `npm run build` | Compila servidor (`dist-server/`) y aplicación Angular (`dist/chronos/`) |
| `npm start` | Inicia servidor local protegido con SQLite externo en `127.0.0.1:4300` |
| `npm test` | Compila y ejecuta las pruebas con Node.js dentro de `CHRONOS_TEST_SANDBOX` (carpeta exclusiva obligatoria) |
| `npm run recover` | Diagnóstico y recuperación de una base dañada (`--list`, `--set-aside --confirm`) |

---

## Documentación técnica y de usuario

El lanzador usa el puerto preferido si está libre y valida la identidad del perfil al reutilizar una instancia. Cierra con Ctrl+C y espera el resultado de la copia de cierre. Para desarrollo con el proxy Angular, inicia el servidor con `CHRONOS_DEV_ORIGIN` igual al origen loopback exacto que uses para abrir la interfaz, por ejemplo `http://localhost:4200`.

Las matrices de correcciones [v1.3](docs/AUDITORIA-CORRECCIONES-v1.3.md) y [v1.2](docs/AUDITORIA-CORRECCIONES-v1.2.md) recogen los casos de auditoría con su verificación. El [historial de cambios](CHANGELOG.md) resume el alcance.

- [Guía rápida en español (LEEME.txt)](LEEME.txt)
- [Manual de usuario detallado con ejemplo reproducible (MANUAL-DE-USUARIO.md)](MANUAL-DE-USUARIO.md)
- [Arquitectura del sistema](docs/ARCHITECTURE.md)
- [Algoritmos de planificación CPM, PERT y convenciones temporales](docs/ALGORITHMS.md)
- [Inventario de licencias y derechos](docs/LICENSES.md)
- [Pruebas, rendimiento multiescala y limitaciones de exportación](docs/TESTING-AND-PERFORMANCE.md)
- [Informe técnico GP-013](docs/INFORME-GP-013.md)

## Licencia

Distribuido bajo licencia [MIT](LICENSE).
