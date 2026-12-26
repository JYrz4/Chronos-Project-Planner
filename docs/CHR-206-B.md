# CHR-206-B · Dependencias externas persistentes y planificación multiproyecto

**Rama:** `chr-206-b-planificacion-multiproyecto` (base: `chr-206-a-arquitectura-carteras` @ `7ecd008035c679556aa4bba5d8777765d3443bfa`)  
**Estado:** Implementado y verificado en sandbox aislado. No activa pools de recursos compartidos ni nivelación multiproyecto (reservados a `CHR-206-C`). Sin migración de bases reales ni publicación de releases.

---

## 1. Decisiones de arquitectura

1. **Dependencias externas persistentes, nunca por nombre ni posición.** Cada enlace es una fila de `external_dependencies` con `id` permanente, proyectos y tareas de origen/destino, tipo (`FS`, `SS`, `FF`, `SF`), desfase entero con signo en minutos (`±3 660 × 1 440`), base (`working` con calendario explícito `source`/`target`, o `elapsed`), estado explícito (`valid`, `suspended`, `stale`, `broken`), motivo de estado y marcas de tiempo. Si una dependencia referencia un proyecto o tarea inexistente, se marca honestamente; no se empareja por título ni código.
2. **Claves cualificadas sin delimitadores ambiguos.** `taskNodeKey(projectId, taskId)` es `JSON.stringify(['task', projectId, '', taskId])` (vía `encodeRefKey`), inmune a `:`, `/`, espacios o Unicode. El diseño `CHR-206-D` usaba `<projectId>:<taskId>`; para `CHR-206-C` los identificadores de pool deben adoptar el mismo mecanismo. El grafo global conserva procedencia (`projectId`/`lineage`), admite componentes desconectados, recurrencias materializadas con identidad nominal y tareas divididas con intervalos y pausas reales.
3. **Esquema SQLite aditivo y versionado (`schema_version` 2 → 3).** `schema_meta` incorpora `schema_version`, `portfolio_structure_revision` y `external_links_revision`; se rechazan versiones futuras incompatibles. Tablas nuevas: `external_dependencies` (sin claves foráneas a proyectos; `UNIQUE(source_project_id, source_task_id, target_project_id, target_task_id, type)`; `CHECK` de tipo, base, calendario y estado; índices por origen, destino y estado) y `coordinated_undo_log` (instantáneas por proyecto y operación). La migración es idempotente.
4. **Detección de ciclos global sobre el grafo unificado.** `detectGlobalCycle` inspecciona enlaces internos y externos a la vez y devuelve una traza legible (proyecto, tarea, tipo, dirección) antes de persistir cualquier alta o cambio; un ciclo devuelve `400 GLOBAL_CYCLE`. También se comprueba al reconciliar/reactivar y al editar dependencias internas de un proyecto enlazado.
5. **Reconciliación honesta de enlaces.** Borrar un proyecto lo marca `broken` con motivo `Proyecto eliminado (movido a papelera).`; `reconcileExternalDependencies()` marca `broken` proyectos/tareas/sumas ausentes, `stale` si cambió el linaje y restaura `broken → valid` cuando la tarea o el proyecto vuelven con el linaje esperado. Los enlaces `suspended` no se tocan y un enlace ya `broken` **conserva su motivo original** (reconciliar repetidamente no incrementa `external_links_revision`).
6. **Planificador multiproyecto determinista y con calendarios heterogéneos.** `engine/portfolio-scheduler.ts::scheduleMultiProject` trabaja en minutos UTC con el eje laboral de cada proyecto (zonas IANA, turnos partidos, festivos, turnos nocturnos y cambios de horario de verano resueltos por `ProjectClock`/`WorkAxis`). Cada dirección se apoya en el eje de su proyecto; el desfase `working` se desplaza en el eje del calendario elegido (`source`/`target`) y el `elapsed` suma minutos naturales. Las restricciones duras (`MSO`, `MFO`, `SNET`, `FNLT`, manuales, plazos) y las preferencias de colocación se distinguen; las combinaciones no soportadas (p. ej. direcciones mixtas incompatibles con la dirección de Proyecto) se bloquean con un conflicto `unsupported` explicado. Si se supera el presupuesto de días visitados (`budgetLimit`, por defecto `1 200 000`, rango `50 000..5 000 000`) el resultado es `limit-exceeded`, y la cancelación cooperativa (`shouldCancel`) devuelve `cancelled`; ninguno se presenta como plan factible.
7. **Holguras, criticidad y cadenas reales.** Se calculan ES/EF/LS/LF, holgura total, holgura libre y holgura negativa por tarea; la ruta crítica se deriva de enlaces impulsores (una tarea crítica cuyo avance de un minuto empuja a una sucesora crítica), no de «la tarea que termina más tarde». Las cadenas críticas se reconstruyen desde raíces críticas sin predecesor impulsor crítico mediante DFS sobre el grafo impulsor y se emiten como máximo 25, con claves cualificadas.
8. **Propuesta conjunta no mutante y aplicación atómica.** `buildMultiProjectProposal` / `computeMultiProjectProposal` devuelven proyectos y tareas afectados, enlaces impulsores, desplazamientos frente al cronograma individual, holguras, plazos incumplidos, conflictos, efectos económicos por proyecto y referencias obsoletas; nunca escriben. Solo se puede aplicar si `status === 'feasible'` y no hay motivos bloqueantes. La escritura usa `POST /api/portfolio/coordinated-transaction` → `PortfolioStore.applyCoordinatedTransaction()`, que valida forma (`400 VALIDATION_FAILED`/`PROJECT_ID_MISMATCH`), revisiones de proyecto (`409 STALE_REVISION`), linaje (`409 LINEAGE_MISMATCH`), `expectedStructureRevision` (`409 STALE_STRUCTURE_REVISION`) y `expectedExternalLinksRevision` (`409 STALE_EXTERNAL_LINKS_REVISION`) antes de escribir una sola fila; cualquier fallo revierte todo (`BEGIN IMMEDIATE`/`ROLLBACK`). El `operationId` es el `proposalId`: repetirlo con el mismo contenido devuelve la operación sin reaplicar y con contenido distinto devuelve `409 OPERATION_CONFLICT`.
9. **Deshacer coordinado encadenado.** Cada aplicación con `recordUndo: true` guarda instantáneas previas en `coordinated_undo_log`. `undoLastCoordinatedOperation()` exige que todos los proyectos afectados sigan en la revisión posterior esperada y con el mismo linaje; si un proyecto fue editado después, se niega atómicamente. Tras deshacer, las instantáneas pendientes anteriores se reanudan (rebind de `expectedAfterRevision`) para permitir deshacer en orden LIFO varias aplicaciones consecutivas; una edición intermedia del usuario sigue bloqueando con `STALE_REVISION`. Cada deshacer queda auditado (`undo-coordinated-apply`, no reversible a su vez).
10. **Borradores recuperables ante resultado ambiguo.** La página usa `AsyncDraftJournal` (IndexedDB con respaldo `localStorage`): antes de aplicar, cada payload de `proposedUpdates` se registra como borrador asociado a la operación. Un error definitivo (4xx) o un éxito limpian los borradores; un fallo de red o 5xx los conserva para reintentar «la misma operación `<proposalId>`». Un 409 por propuesta obsoleta limpia la propuesta y obliga a recalcular.
11. **Cálculo fuera del hilo principal con descarte de resultados obsoletos.** `MultiProjectWorkerService` ejecuta plan y propuesta en un Web Worker diferido (`multi-project-worker`, 44,74 kB raw / 14,22 kB transferidos), con progreso por fases, cancelación (`MULTI_PROJECT_CANCELLED`) y descarte de mensajes cuyo `runId` ya no es el activo; incluye alternativa síncrona cuando el navegador no ofrece Worker.
12. **Economía exacta e independencia de recursos.** Los efectos económicos se agregan por proyecto con la misma aritmética `BigInt` en unidades mínimas de `CHR-206-A` (`EUR`/`USD`/`JPY`/`KWD`), sin conversión implícita de divisas, distinguiendo `0n` de `null` y excluyendo proyectos en simulación; la ejecución histórica no se altera. Los recursos siguen siendo **estrictamente locales por proyecto**: no hay pools compartidos ni nivelación entre proyectos hasta `CHR-206-C`.
13. **Interoperabilidad honesta.** MSPDI es un formato de un solo proyecto: al importar un `<PredecessorLink>` con `<CrossProject>1</CrossProject>` se omite y se declara `unrepresentable` en el informe de compatibilidad (sin crear enlaces de cartera); al exportar solo se emiten enlaces internos (`<CrossProject>0</CrossProject>`) y el XML es idéntico byte a byte con o sin enlaces de cartera (sin inventar etiquetas). El transporte canónico de las dependencias externas es el paquete `chronos-portfolio/v1` (`exportPackage`/`importPackage`), con integridad SHA-256, remapeo honesto de estados y linajes exportados para detectar `stale` hasta reconfirmar.

---

## 2. API HTTP añadida (`server/app.ts`)

Todas las mutaciones mantienen las protecciones locales y notifican cambios (`changed(...)`) excepto los cálculos, que son de solo lectura:

- `GET /api/portfolio/dependencies?projectId=&status=` — reconcilia y lista enlaces; incluye `externalLinksRevision`.
- `POST /api/portfolio/dependencies` — alta (`201`); errores `400`, `404 PROJECT_NOT_FOUND`, `409 DUPLICATE_LINK`/`OPERATION_CONFLICT`, `400 GLOBAL_CYCLE`, `400 UNSUPPORTED_ENGINE`.
- `PUT/PATCH /api/portfolio/dependencies/:id` — edición con `expectedRevision` (`409 STALE_REVISION`); reactivar un `stale` exige `reconfirmLineage: true` o devuelve `409 LINEAGE_MISMATCH`; un enlace roto no se reactiva sin restaurar tareas (`400 BROKEN_LINK`); comprueba ciclos y tipo/desfase/calendario.
- `DELETE /api/portfolio/dependencies/:id` — baja (`404` si no existe).
- `POST /api/portfolio/dependencies/reconcile` — reconciliación explícita; devuelve `{ updated, externalLinksRevision }`.
- `POST /api/portfolio/coordinated-transaction` — aplicación atómica e idempotente.
- `GET /api/portfolio/multi-project/schedule?projectIds=&budgetLimit=&strictLinks=` — plan y revisiones actuales.
- `GET/POST /api/portfolio/multi-project/proposal` — propuesta conjunta no mutante.
- `GET /api/portfolio/coordinated-undo/pending` — `{ pending }`.
- `POST /api/portfolio/coordinated-undo` — deshace la última operación coordinada pendiente (LIFO); `404` si no hay ninguna.

---

## 3. Interfaz `/cartera` · «Plan multiproyecto» (manual profesional)

La página de cartera añade la pestaña **Plan multiproyecto** junto a *Resumen*, *Línea temporal* e *Historial* (navegable con teclado: `Tab` hasta la pestaña y `Enter` para activarla).

1. **Enlaces externos.** La tabla lista los enlaces con estado (`válido`, `suspendido`, `obsoleto`, `roto`), proyectos, tareas, tipo y desfase. Desde la tabla se *suspende* y *reactiva* cada enlace y se *elimina* con confirmación; la reactivación de un enlace `obsoleto` pide reconfirmación de linaje y la de uno `roto` explica por qué no procede. *Reconciliar enlaces* actualiza estados sin tocar los suspendidos. Los ciclos globales se rechazan mostrando la traza ordenada.
2. **Cálculo del plan.** *Calcular plan multiproyecto* lanza el Worker con barra de progreso y botón *Cancelar cálculo*. El resultado muestra un resumen (`Factible`, número de proyectos/tareas/enlaces activos/suspendidos/obsoletos o rotos, componentes, días visitados frente al presupuesto, duración), los conflictos si los hay, la lista de **cadenas críticas** y la **línea temporal multiproyecto** (barras por proyecto, rojo = crítica, azul = no crítica, naranja = plazo incumplido).
3. **Tareas niveladas.** Tabla virtualizada (ventana de 12 filas, `.pf-vscroll` enfocable con teclado) con columnas: proyecto/tarea, inicio → fin local, ES·EF, LS·LF, holgura total·libre, criticidad/plazo e impulsores (globo con los IDs de enlace y su motivo). El pie indica el rango visible de filas. Debajo, la tabla de **desplazamientos** frente al cronograma individual de cada proyecto y los indicadores económicos por proyecto (sin suma entre divisas).
4. **Propuesta y aplicación coordinada.** *Generar propuesta* previsualiza cambios sin escribir: proyectos afectados, desplazamientos, plazos incumplidos, efectos económicos, conflictos y avisos. Si la propuesta queda obsoleta porque cambió un proyecto o los enlaces, se avisa y bloquea la aplicación hasta regenerarla. *Aplicar coordinadamente* registra borradores recuperables, aplica con `operationId = proposalId` y, al terminar, refresca la cartera y los enlaces.
5. **Deshacer plan coordinado.** Si hay una operación aplicada pendiente aparece el bloque *Deshacer plan coordinado* (grupo accesible). Deshace la última aplicación si ningún proyecto fue editado después; si alguno cambió, lo explica y no deja cambios a medias.

---

## 4. Verificación ejecutada

### 4.1 Pruebas unitarias

- **Suite completa:** `node scripts/run-tests.mjs` → **331 tests / 56 suites, 331 pass, 0 fail** (45,9 s, sin restos temporales).
- **Nuevas de `CHR-206-B` (50):**
  - `tests/chr206b-dependencies.test.ts` (8): esquema v3 idempotente y rechazo de versión futura; CRUD, validaciones, duplicados, ciclos globales; reconciliación (`stale`/`broken`/restauración/estabilidad); borrado de proyecto; paquete `chronos-portfolio/v1` con enlaces externos y rechazo por manipulación SHA-256.
  - `tests/chr206b-scheduling.test.ts` (25): los cuatro tipos de enlace, desfases firmados, `working`/`elapsed`, calendarios/zonas/festivos/DST, restricciones duras frente a preferencias, combinaciones no soportadas, holguras y holgura negativa, enlaces impulsores, cadenas críticas, recurrencias con identidad nominal, tareas divididas con pausas, cancelación y límite de presupuesto, propuesta/apply/undo/idempotencia, economía exacta.
  - `tests/chr206b-oracle.test.ts` (3): oráculo independiente que no reutiliza el motor (resolvedor propio minuto a minuto con su propio eje laboral, orden topológico de Kahn, desplazamientos, inversos, earliest/latest, holguras, criticidad e impulsores) sobre **1 536 casos exhaustivos** (calendarios UTC, jornada partida, solo mañanas, nocturno, 24/7, festivo con excepciones; desfases `working`/`elapsed`; cortes con huecos de ambos tipos), **300 DAG aleatorios con semilla** y una **red compuesta de 3 proyectos**.
  - `tests/chr206b-adversarial.test.ts` (8): entradas hostiles en creación/edición, actualizaciones concurrentes, reactivaciones hostiles, ciclos globales, forma/revisiones/linaje de la transacción antes de escribir, idempotencia estricta, cadena de deshacer y negativa atómica, restricciones `CHECK`/`UNIQUE`/claves foráneas y `PRAGMA integrity_check` sobre la base.
  - `tests/chr206b-interop.test.ts` (2): honestidad MSPDI en importación (`CrossProject=1` → no representable, 0 enlaces) y exportación (XML idéntico con/sin enlaces, sin etiquetas inventadas) y uso del paquete `chronos-portfolio/v1` como transporte.
  - `tests/chr206b-benchmark.test.ts` (4): tamaños 2/5/20/50 (sección 4.3).

### 4.2 Defectos reales encontrados y corregidos durante la verificación

1. **Deshacer coordinado encadenado** (`server/portfolio-store.ts`): tras deshacer la última operación, las instantáneas anteriores quedaban con `expectedAfterRevision` desfasado y no se podían deshacer dos aplicaciones consecutivas. Se reanudan las instantáneas pendientes compatibles; una edición intermedia sigue bloqueando con `STALE_REVISION`.
2. **Reconciliación con efecto de revisión indeseado** (`server/portfolio-store.ts`): un enlace ya `broken` veía sustituido su motivo original en cada reconciliación, incrementando `external_links_revision` sin cambio real de estado. Ahora un `broken` conserva su motivo salvo cambio de estado, y reconciliar después de borrar un proyecto devuelve `updated: 0`.

### 4.3 Benchmark multiproyecto (2 / 5 / 20 / 50 proyectos)

Cada proyecto es un plan profesional `working-minutes/v6` con 32 dependencias internas (4 cadenas de 8 tareas enlazadas con cruces), 2 ranuras recurrentes materializadas, 4 recursos con tarifa y coste unitario, 2 grupos RBS, contornos variables (`ramp-up`, `bell`), dos cortes (uno con hueco laborable y otro con hueco de tiempo transcurrido), línea base temporal, festivo y calendario de jornada partida en UTC. Los proyectos se encadenan con enlaces externos `FS` con desfases variables de 0/60/120 min (`working`, calendario origen).

| Proyectos | Tareas | Enlaces activos | Medido (ms) | Motor (ms) | Cadenas | Cadena máx. | Críticas | Impulsores | Días visitados |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2 | 68 | 1 | 9,8 | 9,01 | 2 | 24 | 40 | 39 | 875 |
| 5 | 170 | 4 | 8,7 | 8,73 | 5 | 24 | 99 | 95 | 2 156 |
| 20 | 680 | 19 | 33,0 | 32,95 | 20 | 24 | 394 | 375 | 8 561 |
| 50 | 1 700 | 49 | 78,5 | 78,53 | 25 (tope) | 24 | 984 | 935 | 21 371 |

Notas de honestidad: es una ejecución por tamaño en esta máquina Windows/Node; los tests exigen determinismo (dos ejecuciones idénticas en fechas, holguras, criticidad y cadenas) y un techo muy holgado de 60 s, no un umbral de rendimiento ajustado. `criticalChains` está acotada a 25 por diseño (50 proyectos alcanza el tope).

### 4.4 E2E en Chrome real

- **`E2E206B` (`scripts/check-chr206b-e2e.mjs`): 19/19 checks** — `render-cartera-1366x768`, `keyboard-tab-multi`, `create-external-link-fs-working`, `create-external-link-ss-elapsed`, `reject-global-cycle-with-trace`, `schedule-feasible-summary-chains`, `virtual-table-first-window-and-cells`, `virtual-table-scroll-keyboard-focus`, `shifts-vs-standalone`, `economics-eur-exact`, `proposal-non-mutating`, `stale-proposal-detected-and-regenerated`, `ambiguous-apply-keeps-recoverable-drafts` (comprueba borradores en IndexedDB con fallo de red simulado), `coordinated-apply-atomic-and-drafts-cleared`, `coordinated-undo-restores-and-audits`, `screenshots-light-dark-responsive`, `suspend-reactivate-link`, `stale-lineage-reconcile-and-reconfirm`, `broken-link-visible-and-removable`.
- **Regresión E2E (15 suites previas, sandbox aislado, Chrome):** `E2E`, `E2EV1`, `E2EPro`, `E2EManagement`, `E2EPhase4`, `E2EPhase5A`, `E2E203`, `E2E203R`, `E2E204A`, `E2E204B`, `E2E204C`, `E2E205A`, `E2E205B`, `E2E205C`, `E2E206A` → **15/15 con código 0**, `exceptions: []` en los informes JSON. Se confirma que la regresión de `/cartera` detectada en `E2EManagement` durante la entrada de `CHR-206-A` no reaparece. En `E2E205A` se registra en consola un `409` provocado a propósito por la prueba de conflicto de revisión obsoleta (no es fallo).
- **Capturas revisadas:** `shots-206b/multi-plan-light-1366.png` y `multi-plan-dark-1280.png` son legibles (resumen, cadenas, línea temporal, tabla virtualizada y chip de criticidad con contraste correcto en ambos temas). Detalle cosmético: a 1280 px el encabezado de la columna «Crítica · Plazo» se trunca con puntos suspensivos; el contenido de las celdas es legible.

### 4.5 Build, bundle y secretos

- **`npm run build`:** bundle inicial **655,94 kB raw / 175,97 kB transferido** (presupuesto `< 800 kB`). Diferidos: `portfolio-page` 113,61 kB raw / 28,24 kB transferido; `multi-project-worker` 44,74 kB raw / 14,22 kB transferido. `dist-server` reconstruido antes de los E2E.
- **`node scripts/check-repository-secrets.mjs`:** 307 archivos escaneados, 360 candidatos, **0 coincidencias**.

---

## 5. Riesgos y límites conocidos

- **Sin recursos compartidos ni nivelación multiproyecto:** los recursos son locales por proyecto y no existe capacidad agregada entre proyectos. Cualquier resultado del plan multiproyecto asume esa independencia.
- **No hay optimización global:** el planificador coloca según restricciones/preferencias y dirección del proyecto; una propuesta factible no es «la mejor» solución posible. Las combinaciones de dirección incompatible se rechazan con explicación en lugar de aproximarse.
- **`GET /api/portfolio/dependencies` reconcilia antes de listar:** es una escritura idempotente dentro de una lectura (no incrementa revisiones si no hay cambios reales). Si se prefiere una lectura pura, la reconciliación explícita ya existe en `POST /api/portfolio/dependencies/reconcile`; conviene revisarlo si en el futuro se añaden lectores concurrentes externos.
- **`applyCoordinatedTransaction` solo actualiza proyectos:** no conoce pools de recursos ni otras entidades; `CHR-206-C` deberá extender la operación coordinada para incluir revisiones y cambios de pools.
- **MSPDI no transporta enlaces externos:** las carteras con dependencias externas deben viajar con `chronos-portfolio/v1`; los consumidores de MSPDI solo verán los cronogramas individuales.
- **Cota de salida de cadenas críticas:** se emiten como máximo 25 cadenas; en grafos con muchas ramas críticas la lista es parcial por diseño (los totales de tareas críticas e impulsores sí son completos).
- **Presupuesto de exploración:** el planificador se detiene con `limit-exceeded` si supera `budgetLimit` días visitados; no es un plan factible y así se informa.
- **UI:** la tabla virtualizada muestra 12 filas a la vez; la lectura completa requiere desplazarse. El encabezado «Crítica · Plazo» se trunca a 1280 px.
- **Cancelación cooperativa:** el Worker se cancela entre fases/progreso; una operación de aplicación ya iniciada en el servidor es atómica y no se interrumpe (se resolverá como éxito o error completo, con borradores conservados si el resultado es ambiguo).
- **Límites heredados:** sin migración automática de bases de usuario reales; `legacy-day/v1` sigue sin participar en el grafo multiproyecto (se rechaza con `UNSUPPORTED_ENGINE`).

---

## 6. Veredicto de preparación para `CHR-206-C`

**Preparado con condiciones.** `CHR-206-B` deja la infraestructura que `CHR-206-C` necesita y que no conviene duplicar:

- Grafo global cualificado (`taskNodeKey`) con detección de ciclos y trazas, reutilizable para nodos de pool.
- Contadores de revisión estructural y de enlaces, linaje por proyecto e instantáneas.
- Transacción coordinada atómica (`BEGIN IMMEDIATE`), idempotencia por `operationId`, deshacer encadenado y auditoría.
- Worker diferido con cancelación, progreso y descarte de resultados obsoletos.
- Oráculo independiente y banco adversarial que pueden extenderse con casos de pools y capacidad.

Condiciones para la fase siguiente: (1) las tablas y contratos de pools compartidos deben nacer con su propia revisión y su propio transporte de exportación (hoy los contratos inertes de `CHR-206-A` no se activan); (2) `applyCoordinatedTransaction` debe generalizarse para mutar también pools y membresías de recursos, o bien definirse una operación coordinada específica con esas revisiones; (3) el nivelador compartido debe consumir el grafo global y respetar la política determinista de prioridades de `CHR-206-D` sin reutilizar el nivelador local de un solo proyecto como atajo; (4) usar claves cualificadas JSON para `pool:<poolId>:<resourceId>` y evitar los delimitadores ambiguos; (5) añadir benchmarks con recursos compartidos y oráculo de capacidad antes de considerar cerrada la fase.
