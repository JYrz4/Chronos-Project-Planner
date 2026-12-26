# CHR-205-B · División automática de tareas y perfiles de dedicación variable (`ResourceContour`)

Rama: `chr-205-b-cortes-y-contornos` (base `chr-205-a-nivelacion-avanzada` @ `9f8bae93213eab89929390292e53b1e2f4be8555`, sin modificar).
Cierre de validación funcional real (**CHR-205-BV**): completado sobre Chrome real, pruebas unitarias, benchmarks y validación de interoperabilidad.

## Resumen de cambios por bloque

### B1 · Reconciliación CHR-205-A y contratos
- `engine/validation.ts`: `isDeepFrozen` y `deepFreezeValue<T>(value): T` para inmutabilidad profunda verificable (`deepFreezeValue` devuelve la referencia congelada).
- `engine/management-validation.ts`: `registerImmutableBaseline` exige `isDeepFrozen(base)` y acredita `validateBaselineBody` antes de registrar en caché.
- `engine/professional-types.ts`: `CutOrigin` (procedencia `user` vs `leveling` con `runId`, motivo y `modifiedByUser`), `ResourceContour` (`flat`, `ramp-up`, `ramp-down`, `front-loaded`, `back-loaded`, `bell`, `custom` con `weights` o `bands` y `normalized`), versión de motor `working-minutes/v5` y promoción/degradación en `engineForPlan`.
- `engine/professional-validation.ts`: soporte `working-minutes/v5` y validación estricta de `origin`, `contour` y `createdCutIds`; los planes `v1..v4` no aceptan contornos no planos ni cortes de nivelación.

### B2 · División automática bidireccional y reversión selectiva
- `engine/professional-leveling.ts`:
  - `tryAutoSplitPlace` en modos avance e inverso respetando `allowSplits` (por defecto `false`), `maxSplitsPerTask`, `minSegmentMinutes`, `minGapMinutes`, `protectExistingCuts` y `splitVsDelay` (`delay-first` / `split-first`).
  - Pausas simétricas `{ basis: 'working', minutes }` para avance e inversa.
  - `isProvablyInfeasible()` reserva `infeasible-under-policy` estrictamente para conflictos inamovibles demostrables; la búsqueda heurística fallida devuelve `no-solution-found` (actualizado `tests/chr205a-leveling.test.ts`).
  - `clearLevelingCommand` revierte selectivamente solo cortes automáticos no modificados por el usuario y conserva cortes manuales o editados manualmente.
  - **Corrección CHR-205-BV**: `isBetterCandidate` recibe `respectPriority` para impedir que ordenaciones alternativas (`lst`, `lft`, `dur-desc`, pasada de retorno) desplacen a la tarea de mayor prioridad en un empate puro de *makespan* (detectado por `E2EPro`).

### B3 · Modelo matemático de `ResourceContour`
- `engine/professional-contours.ts`: `CONTOUR_PRESETS`, `isFlatContour`, `validateContour`, `resolveContourBands`, `contourWorkMultiplier`, `summarizeContour`, `expandAssignmentDemandSegments`, `computeContouredTaskWork` y `contourHidesOverload`.
- Nunca consume dedicación durante pausas explícitas (`TaskCut`).

### B4 · Capacidad, carga, economía, comandos y caché
- `engine/professional-capacity.ts`: `LevelingPolicy`, `SparseResourceProfile` y `verifyLeveledPlan` integrados con contornos y cortes automáticos.
- `engine/professional-resources.ts`: `analyzeMinuteLoad` expande bandas de contorno.
- `engine/management-economics.ts`: `calculatePlanCosts` calcula costes por banda y tarifa temporal en `BigInt` exacto sin duplicar costes fijos ni materiales.
- `engine/professional-split-commands.ts`: `updateTaskCutCommand` marca `modifiedByUser`, `convertCutToUserCommand` convierte a manual y `setAssignmentContourCommand` promueve/degrada la versión del motor.
- `engine/management-planning.ts`: `previewRemaining` conserva `cuts` en tareas futuras no iniciadas, retira `cuts` en tareas ya iniciadas emitiendo advertencia (sin extrapolar cortes de duración total al trabajo restante) y advierte cuando hay contornos no planos.

### B5 · Interfaz profesional
- `src/app/pages/professional.page.ts`, `.html` y `.css`:
  - Políticas de división automática en el panel de nivelación, resumen de pausas propuestas, distintivo de origen del corte y botón «Fijar como manual».
  - Editor inline de `ResourceContour` con métricas (media, pico, trabajo acumulado, capacidad) y advertencias de sobrecarga oculta o perfil sin normalizar.
  - **Correcciones CHR-205-BV**: `.fields label:not(.check)` en `professional.page.css` para que las casillas de verificación no queden apiladas verticalmente; enlaces `[selected]` explícitos en los `<option>` de `contourDraftKind` y `levelPolicy().splitVsDelay`.

### B6 · Interoperabilidad, pruebas y benchmarks
- `engine/mspdi.ts`: advertencias honestas sobre pérdida de `ResourceContour` y procedencia de pausas automáticas al exportar MSPDI, sin inventar etiquetas XML.
- `tests/chr205b-splits-contours.test.ts`: pruebas de contornos, oráculo minuto a minuto, `SparseResourceProfile`, `calculatePlanCosts` BigInt, promoción/degradación `v1`/`v5`, división automática en avance e inversa, reversión selectiva, `registerImmutableBaseline`, distinción `no-solution-found` / `infeasible-under-policy`, exportación MSPDI y 2 regresiones permanentes (`respectPriority` en empate y dividir vs desplazar).
- `scripts/check-chr205b-e2e.mjs`: nueva suite `E2E205B` registrada en `scripts/with-v2-sandbox.ps1`.
- `scripts/bench-chr205b.mjs`: benchmark dedicado de cortes automáticos y contornos (`docs/bench-chr205b.json`).

## Matriz de reconciliación (CHR-205-B + heredados CHR-205-A)

| Área | Estado | Evidencia |
| --- | --- | --- |
| División automática (`allowSplits` off/on, límites, protección) | Verificado | Unitarias + `E2E205B` (Chrome real) |
| Procedencia `leveling` vs `user`, `Fijar como manual`, `Quitar nivelación` selectivo | Verificado | Unitarias + `E2E205B` + SQLite |
| `working-minutes/v5` (promoción y degradación) | Verificado | Unitarias + `E2E205B` + round-trip JSON |
| `infeasible-under-policy` vs `no-solution-found` | Verificado | `isProvablyInfeasible` + unitarias |
| `registerImmutableBaseline` con inmutabilidad profunda | Verificado | `deepFreezeValue<T>` + `E2E205B` |
| `previewRemaining` con cortes y contornos | Verificado | Código inspeccionado + unitarias (futuras conservan `cuts`; en curso retiran `cuts` con advertencia) |
| `ResourceContour` (presets, `custom`, sobrecarga oculta, validación) | Verificado | Unitarias + `E2E205B` + captura `1280×720` oscuro |
| Regresión `respectPriority` en empate de fin | Corregido | `engine/professional-leveling.ts` + regresión permanente + `E2EPro` |
| Visual checkbox/select en editor de contorno | Corregido | `professional.page.{html,css}` + captura `chr205b-1280x720-contour-dark.png` |
| Interoperabilidad MSPDI XML / CSV / XLSX / informes | Verificado | `schema1.xsd` (JDK 21 Temurin) + advertencias honestas + JSON sin pérdida |

## Verificación ejecutada

- **Compilación de producción**: `npm run build` (`build:server` + `build:web` + `build-manifest.mjs`) correcto. Paquete inicial: `642.95 kB` sin comprimir (`173.37 kB` transferencia estimada), por debajo del límite de `800 kB`.
- **Pruebas automatizadas**: `node scripts/run-tests.mjs` -> **262/262 pruebas correctas** (32 suites, 0 fallos, sin restos temporales).
- **Suites E2E en Chrome real (`1280×720` y `1366×768`)**: **13/13 suites PASS**: `E2E`, `E2EV1`, `E2EManagement`, `E2EPhase4`, `E2EPhase5A`, `E2E203`, `E2E203R`, `E2E204A`, `E2E204B`, `E2E204C`, `E2E205A`, `E2EPro` (tras el fix de `respectPriority`) y la nueva `E2E205B` (verificando además tema oscuro real `#theme-toggle-btn` / `data-theme="dark"` y desborde horizontal `<= 1px`).
- **Capturas inspeccionadas visualmente**:
  - `docs/screenshots/chr205b-1366x768-split-preview.png`
  - `docs/screenshots/chr205b-1366x768-cut-origin.png`
  - `docs/screenshots/chr205b-1280x720-contour-dark.png` (tema oscuro real, `<select>` en `Carga inicial (front-loaded)` y checkbox alineado en línea).

### Interoperabilidad verificada
- **JSON nativo**: round-trip `exportProjectJson` → `validateProjectPayload` **sin pérdida** (`working-minutes/v5`, `origin.kind === 'leveling'`, `contour.kind === 'front-loaded'` y `custom.weights`).
- **MSPDI XML**: exportado con advertencias honestas sobre `ResourceContour` y pausas automáticas (sin etiquetas `<Contour>` ni `<CutOrigin>` inventadas), reimportable en Chronos y validado con **JDK 21 Temurin** contra `schema1.xsd` (`XSD OK: chr205b.xml`).
- **CSV / XLSX / Informes**: `exportProfessionalCsv` (`tasks` y `assignments`), `exportProfessionalXlsx` (`16.455` bytes), `buildProfessionalReport({ kind: 'executive' })` + `renderProfessionalReportHtml` (`3.359` bytes) + `exportProfessionalReportXlsx` (`3.171` bytes) generados sin errores.
- **Limitación conocida de intercambio**: MSPDI/ProjectLibre no garantiza conservar curvas `ResourceContour` ni procedencia de pausas automáticas al exportar una sola barra continua. El JSON nativo sigue siendo el formato de máxima fidelidad.

### Benchmarks (`scripts/bench-chr205a.mjs`)

| Escenario | Estado | Exceso antes → después | Tareas movidas | Intentos | Tiempo total (ms) |
| --- | --- | --- | --- | --- | --- |
| `1000-sparse-forward-r4-c60` | `feasible-heuristic` | `21582 → 0` | `772` | `3` | `109.88` |
| `1000-dense-forward-r8-c80` | `feasible-heuristic` | `30153 → 0` | `996` | `3` | `86.59` |
| `1000-sparse-backward-r4-c60` | `feasible-heuristic` | `20880 → 0` | `962` | `3` | `82.13` |
| `1000-dense-backward-r20-c100` | `feasible-heuristic` | `44790 → 0` | `996` | `3` | `86.41` |
| `5000-sparse-forward-r10-c60` | `feasible-heuristic` | `108582 → 0` | `4996` | `4` | `591.79` |
| `5000-dense-forward-r20-c80` | `feasible-heuristic` | `164880 → 0` | `4995` | `3` | `239.52` |
| `5000-sparse-backward-r20-c60` | `budget-exhausted` | `104880 → 48528` | `4996` | `4` | `554.18` (antes `665.57`) |
| `5000-dense-backward-r40-c60` | `feasible-heuristic` | `104826 → 0` | `4995` | `3` | `377.86` |

Invariantes intactos en los 8 escenarios (`invariantsIntact: true`).

### Benchmarks CHR-205-B (`scripts/bench-chr205b.mjs` → `docs/bench-chr205b.json`)

| Escenario | Motor | Estado | Exceso antes → después | Cortes nuevos | Tareas movidas | Tiempo (ms) | RSS (MiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `1000-fwd-nosplit-flat` | `v1` | `partial-residual` | `233400 → 161760` | `0` | `301` | `581.74` | `96.0` |
| `1000-fwd-split2-flat` | `v5` | `partial-residual` | `233400 → 163920` | `10` | `297` | `566.89` | `137.6` |
| `1000-fwd-split4-contour` | `v5` | `partial-residual` | `233400 → 221340` | `1` | `51` | `572.09` | `147.9` |
| `1000-fwd-split2-recurrence` | `v5` | `partial-residual` | `233340 → 210840` | `0` | `94` | `601.70` | `222.4` |
| `1000-bwd-split2-contour` | `v5` | `infeasible-under-policy` | `0 → 0` | `0` | `0` | `4.86` | `223.1` |
| `5000-fwd-nosplit-contour` | `v5` | `partial-residual` | `1186800 → 1131480` | `0` | `234` | `3353.18` | `245.7` |
| `5000-fwd-split2-contour` | `v5` | `partial-residual` | `1186800 → 1133160` | `14` | `234` | `3520.69` | `251.2` |

Invariantes intactos en los 7 escenarios (`invariantsIntact: true`). En `1000-bwd-split2-contour`, los bloqueadores manuales al inicio chocan con la política inversa (`infeasible-under-policy`), un resultado honesto de la validación previa de factibilidad.

## Veredicto para CHR-205-C

**Apto para avanzar a CHR-205-C.** CHR-205-B y CHR-205-BV quedan cerrados con `262/262` pruebas unitarias, `13/13` suites E2E en Chrome real, capturas inspeccionadas en claro y oscuro, benchmarks registrados e interoperabilidad MSPDI/XSD/JSON/CSV/XLSX/informes verificada. No se modifica `chr-205-a-nivelacion-avanzada` ni se inicia CHR-205-C en esta rama.
