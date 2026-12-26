# CHR-206-C · Pools de recursos compartidos, capacidad global y nivelación multiproyecto

**Rama:** `chr-206-c-recursos-compartidos` (base: `chr-206-b-planificacion-multiproyecto` @ `f55f074a288399670f2a6e5ebc613ee5a146b241`)  
**Estado:** Implementado y verificado en sandbox aislado (`C1`–`C5`). Sin migración de bases reales ni publicación de releases.

---

## 1. Arquitectura implementada

1. **C1 — Pools persistentes, RBS y enlaces explícitos (`639fa7b`, `1d11ca1`):**
   - Esquema SQLite aditivo `schema_version = 4` (`resource_pools`, `pool_resource_groups`, `pool_resources`, `resource_links`, `pools_revision`, `resource_links_revision`).
   - Identidades permanentes por clave cualificada JSON (`encodeRefKey`), nunca por nombre ni código.
   - Enlaces explícitos (`valid`, `suspended`, `stale`, `broken`), promoción de recursos locales a compartidos, referencias locales y reconciliación de linaje.
   - Paquete nativo `chronos-portfolio/v1` con pools, grupos RBS, recursos compartidos, enlaces y firma SHA-256. En restauración limpia se preserva el linaje exportado; al reemplazar un proyecto existente con otro linaje, el enlace pasa honestamente a `stale`.
2. **C2 — Analítica global de capacidad compartida (`084b885`):**
   - `engine/pool-capacity.ts`: capacidad contada **una sola vez** con el calendario del pool (husos IANA, festivos, turnos nocturnos, jornadas partidas, DST), demanda conjunta agregada por barrido disperso de intervalos semiabiertos, conflictos por proyecto/tarea contribuyente, contornos variables, inventario no renovable de materiales y agregados RBS sin doble conteo (`hiddenIndividualConflicts`).
3. **C3 — Nivelador global SGS, verificador independiente y proyección autoritativa (`1fcb79c`):**
   - `engine/pool-projection.ts`, `engine/pool-leveling.ts` (`global-serial-sgs/v1`), `engine/pool-verifier.ts`.
   - Políticas deterministas (prioridades, cortes automáticos opcionales, presupuesto de tiempo/pasos, tareas/proyectos protegidos, comparativa de alternativas y frente de Pareto).
   - Verificador independiente que nunca confía en el estado interno del generador y comprueba identidad, datos históricos/gestión, dependencias internas y externas, restricciones duras, cortes y capacidad residual.
4. **C4 — Jobs en segundo plano, analítica HTTP y transacciones atómicas coordinadas:**
   - `server/leveling-jobs.ts` y `server/leveling-worker.ts`: ejecución fuera del bucle HTTP con `worker_threads`, progreso por fases, cancelación cooperativa (`SharedArrayBuffer` + `Atomics`) y descarte de resultados `stale` si cambia cualquier revisión (`structure`, `externalLinks`, `pools`, `resourceLinks`).
   - **Corrección detectada al probar:** filtrado de `--input-type` en `execArgv` al lanzar `leveling-worker.js` para que los hilos de trabajo no fallen bajo ejecutores de evaluación/prueba.
   - Endpoint de solo lectura `GET /api/portfolio/pool-analytics` exponiendo `computePoolAnalytics` (proyección autoritativa + barrido C2).
   - `POST /api/portfolio/coordinated-transaction` extendido con `expectedPoolsRevision`, `expectedResourceLinksRevision`, `poolUpdates`, `sharedResourceUpdates`, verificación global obligatoria en servidor y deshacer coordinado atómico (proyectos + pools + recursos compartidos en el mismo `BEGIN IMMEDIATE` / LIFO).
5. **C5 — Interfaz «Recursos compartidos» en `/cartera`:**
   - Nuevo componente diferido `src/app/pages/portfolio-pools-panel.component.ts` enlazado desde la pestaña **Recursos compartidos** de `portfolio.page.ts` + métodos tipados en `src/app/services/api.service.ts` (`0 kB` extra en el bundle inicial).
   - Gestión de pools, grupos RBS, recursos compartidos (`unit: '%'` en renovables, `'u'` en materiales), enlaces explícitos/promoción/reconciliación, tabla de conflictos y agregados RBS, ejecución asíncrona de nivelación con progreso/cancelación, comparativa de alternativas y aplicación atómica con borradores recuperables (`AsyncDraftJournal`).
   - Corrección cosmética heredada de `CHR-206-B`: el encabezado `Crítica · plazo` en la tabla virtualizada permite salto de línea limpio a `1280 px` y estilos de tabla `.pf-table` en `portfolio.page.css`.

---

## 2. Verificación ejecutada

- **Build y bundle (`with-v2-sandbox.ps1 -Check Build`):**
  - `typecheck` + `build:server` + `ng build --configuration production` OK.
  - Bundle inicial: **`659,62 kB` raw / `176,24 kB` transferido** (`< 800 kB`).
  - `portfolio-page` diferido: **`161,88 kB` raw / `35,01 kB` transferido**.
- **Pruebas unitarias (`tests/chr206c-pools.test.ts`, `tests/chr206c-capacity.test.ts`, `tests/chr206c-leveling.test.ts`, `tests/chr206c-jobs-and-tx.test.ts` + regresión completa):**
  - Ajustes en `tests/chr206b-dependencies.test.ts`: actualización de la comprobación de versión de esquema (`PORTFOLIO_SCHEMA_VERSION = 4`) y del escenario de restauración limpia con linaje preservado (`1d11ca1`), manteniendo la guardia explícita `LINEAGE_MISMATCH` sobre enlaces `stale`.
  - **Suite completa:** **`373/373` PASS (`0` fallos, `63` suites, `sin restos temporales`)** incluyendo `tests/chr206c-jobs-and-tx.test.ts` (worker real, cancelación cooperativa, descarte `stale`, verificación en servidor, `409 STALE_POOLS_REVISION`, idempotencia y undo atómico proyectos+pools+recursos).
- **E2E real en Chromium (`E2E206C`, `scripts/check-chr206c-e2e.mjs`):** **`5/5` PASS (`0` `pageerrors`)**:
  - Alta de pool, grupo RBS y recurso compartido desde UI.
  - Enlaces explícitos de dos proyectos al mismo recurso compartido.
  - Analítica global detecta sobreasignación (`16.00 / 8.00 h·u`, pico `200.0 %`, conflicto por proyecto/tarea).
  - Nivelación global en segundo plano (`verified-feasible`, 3 alternativas, `8.00 → 0.00 h·u`) y aplicación atómica verificada por servidor.
  - Deshacer coordinado restaura el estado original con sobreasignación y verificación visual en `1366×768` claro y `1280×720` oscuro.
- **Capturas:**
  - [chr206c-1366x768-pool-overload.png](./screenshots/chr206c-1366x768-pool-overload.png)
  - [chr206c-1366x768-leveling-proposal.png](./screenshots/chr206c-1366x768-leveling-proposal.png)
  - [chr206c-1280x720-applied.png](./screenshots/chr206c-1280x720-applied.png)
- **Benchmark (`scripts/bench-chr206c.mjs` → `docs/bench-chr206c.json`):**

| Proyectos | Tareas | Analítica (ms) | Exceso antes (u·min) | Nivelación (ms) | Estado | Exceso después (u·min) | Decisiones | RSS (MiB) |
|---:|---:|---:|---:|---:|---|---:|---:|---:|
| 2 | 16 | 163,12 | 0 | 808,22 | `verified-feasible` | 0 | 0 | 220,3 |
| 5 | 40 | 174,69 | 1.440 | 2.415,25 | `verified-feasible` | 0 | 24 | 313,0 |
| 20 | 160 | 161,08 | 8.640 | 6.911,44 | `verified-feasible` | 0 | 144 | 409,8 |

---

## 3. Límites conocidos

- La nivelación global es una **heurística determinista** (`global-serial-sgs/v1`), nunca una demostración de óptimo global.
- La economía agregada de carteras con tipos de cambio explícitos, EVM consolidado y series temporales se implementa en **`CHR-206-E`**.
- Los pools compartidos son nativos de Chronos y se transportan íntegros en **`chronos-portfolio/v1`** (MSPDI sigue siendo un formato de proyecto individual).
