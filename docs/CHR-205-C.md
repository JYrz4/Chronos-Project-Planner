# CHR-205-C · Gestión profesional de recursos, RBS, histogramas y comparación de nivelación

Rama: `chr-205-c-gestion-de-recursos` (base: `chr-205-b-cortes-y-contornos` @ `d2d3810fc818bdb3bad5a0208ca1cf1291abbb48`).

## Alcance implementado (C1–C6)

- **C1 · Modelo RBS y validación (`working-minutes/v6`)**
  - `engine/professional-types.ts`: versión de motor `'working-minutes/v6'` para planes con `resourceGroups` o metadatos extendidos de recurso (`ResourceScope = 'local' | 'shared-candidate'`). Los planes previos `v1..v5` no se migran automáticamente al abrirse.
  - `engine/resource-rbs.ts`: CRUD puro de jerarquía RBS (alta, renombrado, reordenación, movimiento, detección de ciclos, duplicación estructural, baja segura `ungroup` / `reparent`, reasignación de recursos, `flattenRbsTree` y contrato `qualifiedResourceRef` para preparar CHR-206 sin activar pools compartidos).
  - `engine/professional-validation.ts`: validación `v6` / `supportsV5` y `validateResourceGroups` (ids únicos, referencias válidas, ausencia de ciclos).
- **C2 · Analítica exacta de capacidad, disponibilidad e histogramas**
  - `engine/resource-analytics.ts`: métricas exactas en `*UnitMinutes` (`demandUnitMinutes`, `capacityUnitMinutes`, `coveredUnitMinutes`, `excessUnitMinutes`, `overloadedClockMinutes`, `utilizationPct: null` en capacidad cero), integración con `ResourceContour`, `detectAvailabilityIssues` (solapes, capacidades contradictorias, capacidad cero), `buildBucketRanges` (`hour` / `day` / `week` / `month` con zona horaria vía `ProjectClock.localText`), `computeResourceHistogram`, `computeRbsGroupHistogram` (sin doble conteo en grupos anidados y con marca `hiddenIndividualConflicts`) y `computeAllGroupAggregations`.
- **C3 · UI de RBS, histograma y conflictos detallados**
  - `src/app/pages/professional.page.{ts,html,css}` (dentro de la ruta *lazy* `professional`, sin penalizar el *bundle* inicial): árbol RBS con búsqueda, colapso, alta, renombrado, duplicación, baja segura y movimiento de recursos integrados con Undo/Redo (`createPlanPatch` + `savePlan`), alertas de disponibilidad, histograma por escalas (`hour`/`day`/`week`/`month`), filtro de sobrecarga, *drilldown* por cubo y lista detallada de conflictos.
  - Ajustes de contraste y maquetación verificados en tema claro y oscuro (`:host-context([data-theme='dark'])` para `.link-btn`, `.level-badge`, nodos activos RBS y separación de enlaces de tareas en conflictos).
- **C4 · Comparación explícita de nivelación (Pareto / sin cortes dominados)**
  - `engine/professional-leveling.ts`: `dominatesLevelingCandidate`, `compareLevelingAlternatives` y salvaguarda `disableNoSplitGuard` para evitar recomendar alternativas estrictamente dominadas al comparar nivelación con y sin cortes automáticos.
  - Tarjetas comparativas lado a lado en `professional.page.{ts,html,css}` con previsualización independiente por alternativa.
- **C5 · Informes, CSV y advertencia honesta MSPDI**
  - `engine/professional-reports.ts`: informe `resource-load` enriquecido con métricas de `resource-analytics.ts` y filas resumen `[Grupo RBS]` sin doble conteo.
  - `engine/professional-csv.ts`: columnas RBS en `resources` y nuevo dataset `rbs-groups`.
  - `engine/mspdi.ts`: advertencia explícita al exportar planes con `resourceGroups` sin inventar etiquetas XML propietarias.
- **C6 · Verificación integral**
  - Pruebas unitarias y oráculos minuto a minuto (`tests/chr205c-rbs-analytics.test.ts`).
  - Benchmarks (`scripts/bench-chr205c.mjs` → `docs/bench-chr205c.json`).
  - Interoperabilidad JSON/CSV/informes y validación XSD frente a `schema1.xsd`.
  - E2E en Chrome real (`scripts/check-chr205c-e2e.mjs` registrado como `E2E205C` en `scripts/with-v2-sandbox.ps1`).

## Verificaciones ejecutadas

| Comprobación | Resultado |
| --- | --- |
| `npm run build` | OK · *bundle* inicial **650.54 kB** raw / **175.25 kB** transfer (`< 800 kB`) |
| `node scripts/run-tests.mjs` | **268/268 pruebas**, **33/33 suites**, 0 fallos |
| `E2E205C` (Chrome real, `1366×768` claro y `1280×720` oscuro) | **5/5 comprobaciones OK**, 0 errores de consola/página, persistencia tras recarga y capturas revisadas visualmente |
| Exportación MSPDI (`working-minutes/v6` con RBS) | 1 advertencia RBS honesta · **`XSD OK: chr205c.xml`** frente a `schema1.xsd` (JDK 21 Temurin) |
| Exportación CSV e informes | `resources` (2 filas), `rbs-groups` (1 fila), `resource-load` (1 grupo, 3 filas) |
| Escaneo de secretos (`scripts/check-repository-secrets.mjs`) | Verificado antes del commit |

## Benchmarks (`docs/bench-chr205c.json`)

| Escenario | Cronograma | Histograma (1 rec.) | Agregación RBS total | Comparación con/sin cortes | Recomendación |
| --- | ---: | ---: | ---: | ---: | --- |
| `1k-tasks-40-resources` (10 grupos) | 19.29 ms | 2.42 ms | 30.08 ms | 1339.21 ms | `no-splits` (Pareto) |
| `5k-tasks-120-resources` (15 grupos) | 33.51 ms | 2.23 ms | 246.36 ms | 4041.64 ms | `no-splits` (Pareto) |

## Contratos preparados para CHR-206 (sin activar pools compartidos)

- `ResourceScope = 'local' | 'shared-candidate'` en cada recurso.
- `qualifiedResourceRef(resource, fallbackProjectId)` para identidad estable entre proyectos cuando se habilite el pool multi-proyecto.

## Limitaciones conocidas

- `E2E205C` cubre la ruta principal RBS + histograma + conflictos + comparación + tema claro/oscuro + persistencia tras recarga. No se ha reejecutado en este cierre la batería completa histórica de los 13 E2E heredados; quedan cubiertos por las 268 pruebas unitarias y por el último corte verde de `chr-205-b-cortes-y-contornos`.
- Los formatos MSPDI no disponen de etiquetas estándar para RBS jerárquica de Chronos; se exporta el resto del plan válido frente a `schema1.xsd` y se emite advertencia explícita.
