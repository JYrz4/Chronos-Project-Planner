# CHR-204-C — Motor profesional de división temporal, interrupciones y reanudaciones

- **Rama:** `chr-204-c-division-temporal`
- **Base obligatoria (inmutable):** `chr-204-integracion-temporal` (`b0385179046d1735ca876d99fec95a446cc958c4`)
- **Guía de usuario:** [GUIA-DIVISION-TEMPORAL.md](./GUIA-DIVISION-TEMPORAL.md)
- **Evidencia de benchmarks:** [bench-chr204c-splits.json](./bench-chr204c-splits.json) · [bench-chr204c.json](./bench-chr204c.json)

## 1. Resumen ejecutivo

Se ha implementado un sistema real y determinista de **tareas divididas en múltiples tramos de ejecución separados por interrupciones explícitas**, integrado con el motor bidireccional por minutos (avance e inversa), calendarios heterogéneos, jornadas partidas, turnos nocturnos, transiciones DST, dependencias `FS/SS/FF/SF`, tipos de tarea (`fixed-duration`, `fixed-work`, `fixed-units`), recursos y materiales, recurrencias (`TaskSeries`), economía y valor ganado (`PV`), líneas base históricas, historial delta (`undo/redo`), `AsyncDraftJournal` en IndexedDB, confirmación compacta `PUT` y editor profesional Gantt/inspector.

No se ha creado una simulación visual desacoplada: los tramos y pausas proceden directamente de `scheduleProfessional`, se validan en servidor/cliente con `deepFreeze` en `registerTrustedPlan` y se persisten bajo `working-minutes/v4` **únicamente bajo demanda**.

## 2. Arquitectura y modelo matemático

### 2.1 Datos de entrada frente a derivados (`working-minutes/v4`)

- En `engine/professional-types.ts`:
  - `CutGap`: unión discriminada de tres variantes (`{ basis: 'working'; minutes }`, `{ basis: 'elapsed'; minutes }`, `{ basis: 'resumeNotBefore'; at }`).
  - `TaskCut`: `{ id, after, gap, reason? }` almacenado opcionalmente en `MinuteTask.cuts` (hasta `MAX_CUTS_PER_TASK = 64` y `MAX_CUTS_PER_PLAN = 20_000`).
  - `PauseSpan`: estructura derivada emitida en `MinuteTiming.pauses` con `overlapNonWorkingMinutes`, `calendarWaitMinutes` y `expired` (para `resumeNotBefore` ya alcanzado).
  - `TemporalBaselineEntry.segments?: Interval[]` para congelar tramos históricos sin alterar líneas base heredadas.
  - `engineForPlan(plan)`: devuelve `v4` solo si alguna tarea tiene `cuts`, `v3` si hay `series`, `v2` si hay `backward` y `v1` en caso contrario.
- **Evolución bajo demanda:** abrir un proyecto `v1`/`v2`/`v3` no dispara migración. `v1`–`v3` rechazan `cuts`, y `v4` exige al menos una tarea con cortes. Eliminar o unir la última pausa degrada automáticamente el motor al mínimo necesario. Sin cambios de esquema SQLite (`payload_json`).

### 2.2 Colocador puro y monotonía (`engine/professional-splits.ts`)

Cada bloque activo (`placeSingleBlock`) y cada función de pausa (`f + m`, `shift(f, m)` y `max(f, at)`) son **no decrecientes** respecto al instante de inicio `bound`. Por tanto:

- `placeWithCuts(axis, bound, cuts, projectAxis)` es monótona en `start(bound)` y `end(bound)`.
- `earliestWithCuts` usa búsqueda exponencial + binaria hacia delante. Durante las pruebas con el oráculo exhaustivo de 600 redes (semilla `20403`), **se detectó y corrigió un caso límite real** (ensayo 47): cuando el salto exponencial sobrepasaba el horizonte (`placeWithCuts === null`), ahora se interrumpe el salto y la búsqueda binaria trata `null` como cota superior (`hi = mid`), preservando la exactitud en ventanas finitas.
- `latestWithCuts` usa búsqueda exponencial + binaria hacia atrás sobre la evaluación directa de `placeWithCuts`, evitando el error clásico de restar duraciones hacia atrás. En la **referencia #6 de `CHR-204-D`** (`D=180`, corte en `60`, pausa `elapsed 120`, jornada `08–12 / 13–17`, `finishBy=17:00`), produce exactamente `[11:00, 12:00) ∪ [14:00, 16:00)` (desde `11:01` salta a martes `08:01`, superando el límite).
- `splitSummary` clasifica sin doble conteo: minutos activos, tiempo transcurrido, pausa explícita, solape no laborable **estrictamente dentro** de la ventana mínima de la pausa y espera adicional de calendario **después** de ese mínimo.

### 2.3 Integración con subsistemas existentes

- **`engine/professional-scheduler.ts`:** tareas con `cuts` pasan por `earliestWithCuts`/`latestWithCuts`/`placeWithCuts`; `store()` suma `projectAxis.between(...)` por segmento (nunca incluye pausas en `workingMinutes`); las tareas manuales con pausas se validan contra la colocación exacta; emite aviso `warning` cuando `pause.expired === true`.
- **`engine/professional-commands.ts` y `engine/professional-split-commands.ts`:** comandos atómicos `splitTaskCommand`, `updateTaskCutCommand`, `removeTaskCutCommand`, `joinAllCutsCommand`, `resizeTaskBlockCommand` (rechaza cambios silenciosos de dedicación en `fixed-work`/`fixed-units`) y `previewSplitConsequences`. Bloquea convertir tareas divididas en tareas resumen (`addTask`, `updateTask`, `indentTasks`) y encoger duración por debajo de un corte. `duplicateTasksCommand` clona cortes relativos con nuevos IDs y avisa sobre `resumeNotBefore`.
- **`engine/professional-recurrence.ts`:** `isSeriesException` detecta `cuts?.length`; impide encoger una ocurrencia por debajo de sus cortes y conserva `engineForPlan(...)` (sin degradar `v4` a `v3`).
- **`engine/validation.ts`:** `registerTrustedPlan` aplica `deepFreeze` iterativo (saltando subárboles ya congelados) para impedir mutaciones en sitio tras validar (`V-204-04`), manteniendo consumo único en `WeakSet`.
- **`engine/professional-resources.ts` y `engine/management-economics.ts`:** ya operaban por `timing.segments`; las pausas liberan capacidad renovable, materiales y fijos se cuentan una sola vez, tarifas temporales cruzan tramos con exactitud y `plannedAt` mantiene `PV` plano durante pausas (`85 EUR` exactos y `PV = 3.000` céntimos en la prueba de aceptación de `CHR-204-D`).
- **Interoperabilidad y exportaciones:**
  - `engine/mspdi.ts`: no inventa etiquetas XML ni divide la tarea en filas ficticias; emite `compatibility.items` con `status: 'unrepresentable'` y aviso explícito. Validado contra `schema1.xsd` de MPXJ (`SPLIT XML MPXJ XSD OK`).
  - `engine/professional-csv.ts`, `engine/professional-xlsx.ts` y `engine/professional-reports.ts`: añaden condicionalmente las columnas de cortes/tramos/pausas **solo** cuando `hasCuts === true`, sin duplicar filas por tramo ni alterar salidas `v1`–`v3`.

## 3. Interfaz en `/plan` y evidencia visual

- En el Gantt (`professional.page.html` / `.css` / `.ts`), las tareas divididas muestran un contenedor `.bar-split` con segmentos `.bar-seg` arrastrables y conectores `.bar-pause` punteados en cobre con icono **`⏸`**, `title` y `aria-label` completos — claramente diferenciables de las bandas `.nw-band` de rayado diagonal sin depender únicamente del color. Se añaden la entrada de leyenda **`Pausa explícita (⏸)`** y el preservado de `segments` al capturar líneas base temporales.
- El inspector incorpora **División temporal y pausas** con vista previa sin mutación (`Revisar división` → `Confirmar división` / `Cancelar`), edición inline de cada pausa, unión individual (`Unir (quitar pausa)`), eliminación total (`Eliminar todas las pausas`) y tabla de tramos activos y pausas calculadas.
- Capturas verificadas (`--disable-gpu`, `0` desbordamiento horizontal):
  - ![Gantt con tarea dividida y pausa explícita en 1366x768](./screenshots/chr204c-1366x768-split-gantt.png)
  - ![Inspector con vista previa de división en 1280x720](./screenshots/chr204c-1280x720-inspector-preview.png)
  - ![Ocurrencia recurrente dividida en 1366x768](./screenshots/chr204c-1366x768-series-split.png)

## 4. Matriz de capacidades

| Capacidad | Estado | Notas |
| --- | --- | --- |
| Cortes `working`, `elapsed` y `resumeNotBefore` | Completa | Exactos en avance e inversa, hasta 64/tarea y 20.000/plan. |
| Oráculo minuto a minuto y 10 referencias `CHR-204-D` | Completa | 600 redes sembradas + referencia #6 exacta (`11–12 / 14–16`). |
| DST, nocturnos con festivo, manuales, hitos y resúmenes | Completa | Hitos/resúmenes rechazados; `resumeNotBefore` vencida con aviso. |
| Economía, `PV` plano en pausa, recursos y materiales | Completa | `85 EUR`, `PV = 3.000` céntimos, sin doble conteo de materiales. |
| Recurrencia + división + degradación `v4→v3` | Completa | Conserva ID y `slot.nominal`; marca excepción de serie. |
| `deepFreeze` en `trustedPlan` y regresiones `CHR-204-V` | Completa | Regresiones permanentes `1e`, `1f`, `1h`, `1i` incluidas. |
| Redimensionado por bloque en `fixed-work` / `fixed-units` | Parcial (protegido) | Permitido en `fixed-duration`; bloqueado con mensaje en trabajo/unidades fijas para evitar cambios silenciosos. |
| Nivelación automática creando cortes | Fuera de alcance | Reservado para `CHR-205`. |
| Exportación fiel de cortes a MSPDI / ProjectLibre | Limitación externa | Sin etiquetas estándar; aviso explícito `'unrepresentable'`. |
| Perfiles de dedicación distintos por tramo | Fuera de alcance | Asignaciones uniformes en todos los bloques en esta entrega. |

## 5. Resultados de verificación

- **Compilación (`Build`):** `typecheck` + `build:server` + `build:web` + `build-manifest.mjs` **OK**.
  - Bundle inicial: **`633,55 kB`** (`170,91 kB` transfer) — **`< 800 kB`** (`+5,12 kB` frente a `b038517` `628,43 kB`).
  - Chunk diferido `professional-page`: `252,05 kB` (`55,56 kB` transfer).
- **Pruebas unitarias (`Unit`):** **`234 / 234 PASS`**, `0` fallos, `0` restos temporales (`35,6 s`). Incluye `tests/chr204c-splits.test.ts` (8 suites cubriendo las 10 referencias, oráculo de 600 redes, DST/nocturno/manual, `fixed-*`, `85 EUR`/`PV=3.000`, recursos/materiales, recurrencia+división, límites/`deepFreeze`/exportaciones y regresiones `CHR-204-V` `1e/1f/1h/1i`). En `tests/chr204a-contracts.test.ts` se añadió `structuredClone` al mutar `CommandResult.plan` en dos pruebas para respetar el nuevo `deepFreeze`.
- **Suites E2E en navegador real (`Chrome 159.0.8154.113`, `--disable-gpu`):** **`11 / 11 PASS`**, `0` excepciones:
  `E2EV1`, `E2E`, `E2EPro`, `E2EManagement`, `E2EPhase4`, `E2EPhase5A`, `E2E203`, `E2E203R`, `E2E204A`, `E2E204B` y `E2E204C`.
- **Interoperabilidad externa (`External204A` + `schema1.xsd`):** **`MPXJ XSD OK 12`**, **ProjectLibre `1.9.3`**, **ProjectLibre `1.9.8`**, **MPXJ `16.12.2`** y **`SPLIT XML MPXJ XSD OK`** sobre una tarea dividida con aviso explícito `'unrepresentable'`.
- **Escaneo de secretos (`check-repository-secrets.mjs`):** `scanned: 250`, `candidates: 297`, `matches: []`.

## 6. Rendimiento a escala

### 6.1 Benchmark específico con tareas divididas (`bench-chr204c-splits.json`, Node `v24.16.0`)

20 % de tareas divididas (1–3 cortes mixtos `elapsed`/`working`), recursos, economía y línea base activa:

| Escenario | Tareas | Aristas | Cortes | `validate` | `schedule` | `load` | `economics` | `sqliteRT` | RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `1000-sparse-forward-split1` | 1.000 | 999 | 200 | 1,34 ms | 20,77 ms | 5,25 ms | 8,26 ms | 12,49 ms | 159,5 MiB |
| `1000-dense-forward-split2` | 1.000 | 4.985 | 400 | 1,70 ms | 21,69 ms | 4,32 ms | 8,45 ms | 17,99 ms | 239,1 MiB |
| `1000-sparse-backward-split1` | 1.000 | 999 | 200 | 1,33 ms | 95,42 ms | 4,36 ms | 8,22 ms | 10,58 ms | 375,1 MiB |
| `1000-dense-backward-split3` | 1.000 | 4.985 | 600 | 1,28 ms | 98,31 ms | 4,52 ms | 9,64 ms | 18,70 ms | 385,4 MiB |
| `5000-sparse-forward-split1` | 5.000 | 4.999 | 1.000 | 3,10 ms | 97,18 ms | 21,84 ms | 39,42 ms | 67,76 ms | 420,4 MiB |
| `5000-dense-forward-split1` | 5.000 | 24.985 | 1.000 | 6,15 ms | 102,03 ms | 18,91 ms | 41,30 ms | 115,20 ms | 445,1 MiB |
| `5000-sparse-backward-split1` | 5.000 | 4.999 | 1.000 | 2,43 ms | 139,31 ms | 20,75 ms | 38,69 ms | 66,16 ms | 484,7 MiB |
| `5000-dense-backward-split2` | 5.000 | 24.985 | 2.000 | 5,83 ms | 160,06 ms | 20,90 ms | 41,99 ms | 111,71 ms | 476,9 MiB |

### 6.2 Comparación con `b038517` (`bench-chr204c.json` frente a `bench-chr204i.json`, Chromium CPU ×4)

| Escenario (5k, CPU ×4) | `b038517` handler | `CHR-204-C` handler | `b038517` `pwDragAvg` | `CHR-204-C` `pwDragAvg` | `hasFallback` |
| --- | ---: | ---: | ---: | ---: | ---: |
| `5000-sparse-forward` | 214,5 ms | 229,3 ms | 24,62 ms/mov | 27,97 ms/mov | 0 |
| `5000-sparse-backward-mgmt` | 499,4 ms | 568,1 ms | 24,61 ms/mov | 27,69 ms/mov | 0 |
| `5000-dense-backward` | 379,6 ms | 414,3 ms | 21,97 ms/mov | 25,55 ms/mov | 0 |

El ligero aumento en `handler` CPU ×4 (especialmente en `5000-sparse-backward-mgmt`) corresponde al coste real de `deepFreeze` iterativo en `registerTrustedPlan` y a las comprobaciones adicionales de `cuts`; `pwDragAvg` permanece en `25,55–27,97 ms/mov` y todos los guardados en Chromium confirman `hasFallback: 0`. No se afirma `< 50 ms` en edición completa de 5.000 tareas bajo CPU ×4 ni consumo global `< 1 GiB` sin medición en portátil físico.

## 7. Riesgos residuales y verificaciones externas pendientes

- **Pendientes físicos/externos (no declarados como completados):** prueba en portátil físico AMD Ryzen 5 serie 5000 / 8 GB RAM, prueba interactiva en GUI de ProjectLibre Desktop, validación contra el esquema `.xsd` oficial completo de Microsoft y prueba con lector de pantalla (NVDA/Narrator).
- **Siguiente etapa:** la base de `chr-204-c-division-temporal` es sólida para integración temporal (`CHR-204-DI`) y posterior nivelación avanzada bidireccional (`CHR-205`). No se ha ejecutado ninguna fusión ni modificado ramas protegidas.
