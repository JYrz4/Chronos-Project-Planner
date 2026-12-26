# Validación y Rendimiento — Chronos `2.0.0-dev.6` (Fase 5A + Corrección de Distribución)

> [!IMPORTANT]
> **Alcance honesto de esta validación:**
> Este documento recoge la **autovalidación técnica** realizada en el equipo de desarrollo Windows x64 (`Node v24.16.0`, Chrome `158.0.8127.89`). **Chronos `2.0.0-dev.6` continúa en desarrollo**: la auditoría independiente integral, la verificación interactiva en **ProjectLibre Desktop** y la prueba física en el **portátil Ryzen 5 (8 GB RAM)** siguen **pendientes** ([`PRUEBAS-EXTERNAS-PENDIENTES.md`](PRUEBAS-EXTERNAS-PENDIENTES.md)).

---

## 1. Resumen de regresiones sobre la compilación final (`2.0.0-dev.6`)

| Comprobación | Resultado | Alcance |
|---|---|---|
| `with-v2-sandbox.ps1 -Check Build` | **Código 0** | `tsc` strict app + server, `ng build --configuration production` (`834,29 kB` inicial), `build-manifest.mjs` |
| `with-v2-sandbox.ps1 -Check Unit` | **142 / 142 superadas** (`13` suites, 0 fallos, 0 omitidas) | 137 pruebas previas + 5 suites nuevas de endurecimiento (`phase5a-dist-hardening.test.ts`: empaquetador no destructivo, ejecución real de `VERIFICAR_CHRONOS.cmd` ante alteraciones, `verifyWindowsDist` estricto, validación PE x64 + Authenticode + licencia completa de `node.exe`, negativa `stop-chronos.mjs` sin `shutdownToken` y prueba real completa de Modalidad B mediante `.cmd` reales sin `node`/`npm` en `PATH` y traslado a carpeta Unicode con espacios) |
| `E2EV1` (`Chrome 158.0.8127.89`) | **7 / 7 recorridos**, 0 excepciones | Regresión completa v1.2/v1.3 |
| `E2E` (Fase 1) | **6 / 6 grupos**, 0 excepciones | Importación XLSX/Word, atomicidad, conflictos `409`, 1.000 y 5.000 tareas |
| `E2EPro` (Fase 2) | **4 / 4 grupos**, 0 excepciones | Planificación por minutos, nivelación, conversión voluntaria y escala 5.000 tareas |
| `E2EManagement` (Fase 3) | **5 / 5 grupos**, 0 excepciones | Economía EVM, riesgos, incidencias, escenarios, recuperación y 5.000 tareas |
| `E2EPhase4` (Fase 4) | **4 / 4 bloques**, 0 excepciones | MSPDI revisión/`409`, XLSX/CSV/HTML/PDF/SVG/PNG y separación Node vs Chrome 4× |
| `E2EPhase5A` (Fase 5A) | **5 / 5 bloques**, 0 excepciones | Lanzador preparado (`191,6 ms` listo, `57,1 MiB` servidor), benchmarks 20–5.000, traslado entre 2 perfiles, pantallas portátil `1280×720`/`1366×768`/`1920×1080`, `QuotaExceededError` e inspección PDF |
| `node scripts/check-repository-secrets.mjs` | **0 hallazgos** (`185` archivos escaneados) | Cero secretos, bases personales ni binarios |

> [!NOTE]
> **Bloqueo conocido del sandbox restringido de terminal en Windows (`fs.linkSync` y Authenticode):**
> Dentro del terminal restringido estándar, las 3 pruebas de migración SQLite (`tabular-and-lifecycle.test.ts`, `v12-storage.test.js` y `v13-storage.test.js`) fallan con `EPERM: operation not permitted, link` al intentar `fs.linkSync` en `server/storage.ts`, y `Get-AuthenticodeSignature` requiere acceso normal al servicio de confianza de Windows. La corrida completa (`142/142`) se ejecutó mediante `scripts/with-v2-sandbox.ps1 -Check Unit` fuera de dicha restricción del sandbox del terminal, conservando intacto el aislamiento en carpetas `chronos-v2-check-*` fuera de `%LOCALAPPDATA%`.

---

## 2. Rendimiento comparable (Node puro vs navegador sin throttling vs Chrome 4×)

### 2.1 Arranque preparado aislado y CPU en reposo (`E2EPhase5A`)

- **Arranque en frío de distribución preparada Modalidad A** (`launch-chronos.mjs --prepared --no-browser`): **`292,3 ms`** hasta HTTP `200 /api/health`.
- **Consumo del servidor en reposo (medido 2 s sobre proceso Node real):** **`0 %` CPU**, Working Set **`57,4 MiB`**.

### 2.2 Motor en Node.js sin limitación CDP (`v24.16.0`, proyecto profesional + economía + EVM)

| Tareas | Diario (`scheduleProject`) | Minutos (`scheduleProfessional`) | Economía (`projectEconomics`) | Exportar XML MSPDI | Importar XML MSPDI | Exportar CSV | Exportar XLSX | Visual Gantt SVG | Informe SVG | RSS Node |
|---|---|---|---|---|---|---|---|---|---|---|
| **20** | 0,32 ms | 0,49 ms | 3,22 ms | 6,61 ms | 12,08 ms | 1,36 ms | 15,40 ms | 1,91 ms | 2,98 ms | 130 MiB |
| **100** | 1,03 ms | 0,85 ms | 0,52 ms | 13,40 ms | 16,66 ms | 1,63 ms | 25,77 ms | 1,89 ms | 4,11 ms | 149 MiB |
| **350** | 2,32 ms | 1,62 ms | 0,91 ms | 32,97 ms | 44,72 ms | 3,86 ms | 94,90 ms | 2,38 ms | 5,71 ms | 192 MiB |
| **1.000** | 5,62 ms | 3,93 ms | 2,38 ms | 75,28 ms | 107,73 ms | 8,09 ms | 214,65 ms | 5,90 ms | 15,52 ms | 275 MiB |
| **5.000** | 24,83 ms | 15,26 ms | 11,29 ms | 369,01 ms | 517,77 ms | 40,96 ms | *no medido* | *no medido* | *no medido* | 400 MiB |

- **Pico máximo RSS del proceso Node en `E2EPhase5A` (`nodePeakRssMiB`):** **`400 MiB`**.

### 2.3 Acciones reales en navegador Chrome `158.0.8127.89`

- **Navegador sin limitación CDP (`E2EPhase5A`):**
  - Apertura de `/plan` con **1.000 tareas**: **`115,7 ms`**
  - Apertura de `/plan` con **5.000 tareas**: **`26,8 ms`** (tabla virtualizada)
  - Cambio de fecha de estado y confirmación en SQLite: **`36,0 ms`**
  - Descarga UI de JSON (1.000 tareas): **`274,3 ms`**
  - Descarga UI de Gantt largo H04 PDF (3 págs.): **`148,7 ms`**
  - Descarga UI de Informe PDF (2 págs.): **`77,0 ms`**
  - Memoria Chrome al finalizar `E2EPhase5A`: Working Set **`683 MiB`**, **Pico (`PeakWorkingSet64`) `871 MiB`**.
- **Navegador bajo limitación CDP CPU 4× (`E2EPhase4`):**
  - Cambio a proyecto importado y render de `/reports` (1.000/proyecto rico): **`409,42 ms`**
  - Descarga UI de PDF Gantt paginado a 4×: **`1.312,41 ms`**
  - Memoria Chrome en `E2EPhase4`: Working Set **`599 MiB`**, **Pico `719 MiB`**.
- **Edición e hilo principal a escala (`E2EPro` / `E2EManagement`):**
  - `E2EPro` 5.000 tareas: render **`791,54 ms`**, 30 filas montadas, handler edición **`86,6 ms`**, 2 frames **`281,5 ms`**, persistencia SQLite **`644,7 ms`**.
  - `E2EManagement` 5.000 tareas: handler **`230,5 ms`**, 2 frames **`290 ms`**, persistencia SQLite **`1.117 ms`** (incluyendo aviso controlado de cuota excedida en `localStorage` > 5 MB sin impedir confirmación SQLite).

---

## 3. Pantallas de portátil, accesibilidad y persistencia

- **Pantallas probadas en Chromium real (`1280×720`, `1366×768`, `1920×1080`):** en `/workspaces`, `/plan`, `/gestion` y `/reports`, `scrollWidth === innerWidth` exacto en las 12 combinaciones (`1280/1280`, `1366/1366`, `1920/1920`, cero desbordamiento horizontal de página). Capturas `1280×720` y `1366×768` inspeccionadas visualmente sin recortes ni solapamientos de barras.
- **Revisión sistemática de accesibilidad (sin declarar conformidad WCAG completa):**
  - Añadido enlace de salto por teclado (`Saltar al contenido principal` -> `#main-content`), verificado con primera pulsación `Tab`.
  - Indicadores de guardado (`role="status"`, `aria-live="polite"`) y alertas críticas (`role="alert"` en errores de cálculo, importación y `QuotaExceededError`).
  - Diferenciación visual no dependiente solo del color: patrón diagonal en tareas críticas y barras en sobrecarga (`professional.page.css`) junto a etiquetas textuales.
  - Queda pendiente una auditoría de lector de pantalla real (NVDA/Narrator) para declarar conformidad WCAG 2.1 AA completa.
- **Traslado entre dos perfiles independientes (A -> B):** verificado importando JSON y restaurando copia completa desde un perfil SQLite aislado a otro perfil distinto, conservando `AvailabilityPeriods`, tarifas datadas, presupuestos, línea base, ejecución, riesgos e incidencias sin acoplamiento de rutas.

---

## 4. Inspección visual de páginas PDF (`read_file`)

Se renderizaron a PNG e inspeccionaron visualmente **todas** las páginas producidas por los dos PDFs representativos de `E2EPhase5A`:

1. **`gantt-h04.pdf` (escala 150 %, A4 horizontal, > 1.000 h H04):** **3 de 3 páginas inspeccionadas** (`pdf-h04-gantt-p1.png`, `pdf-h04-gantt-p2.png`, `pdf-h04-gantt-p3.png`).
   - En la primera inspección se detectó solape de etiquetas de fecha (`2026-11-012026-11-01`) cuando el paso adaptado era de 12 h; corregido en `engine/professional-visuals.ts` (`>= 72 px` entre etiquetas) y reverificadas las **3 páginas** regeneradas con fechas limpias, barras completas y rombo dorado del hito final en pág. 3.
2. **`informe-h04.pdf` (escala 150 %, A4 horizontal):** **2 de 2 páginas inspeccionadas** (`pdf-h04-informe-p1.png`, `pdf-h04-informe-p2.png`).
   - **Hallazgo real observado en pág. 1 y 2:** cuando el usuario deja seleccionada escala `150 %` en un informe tabular ancho, el corte horizontal por mosaico divide la columna 8 (`Crítica`) entre la página 1 y la página 2 (aunque usando `Escala: Ajustar a página` cabe completo en 1 página). Queda registrado como limitación conocida para mejora de ajuste a límites de columna en futuras fases.
- **Páginas no inspeccionadas directamente en esta corrida:** las de otros informes no generados en este lote (p. ej. `E2EPhase4` generó sus propias 14 + 1 + 1 páginas validadas en Fase 4 y re-ejecutadas con `0` errores en su suite).
