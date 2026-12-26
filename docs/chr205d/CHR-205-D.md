# CHR-204-DI / CHR-205-D — Cierre del motor temporal y diseño de ingeniería avanzada de recursos

- **Base auditada (inmutable):** `chr-204-c-division-temporal` @ `ed21c368949133a3bc246666e5faae61ae902e98`
- **Rama aislada de correcciones mínimas `CHR-204-DI`:** `chr-204-di-cierre-temporal` (sin tocar `main`, `chronos-v2` ni ninguna rama previa)
- **Ubicación de prototipos y evidencias (separada del código de producción):** `docs/chr205d/` (originalmente preparado fuera del repositorio y ahora integrado sin rutas absolutas):
  - [probe-chr204-di.mjs](./probe-chr204-di.mjs) · [probe-chr204-di-results.json](./probe-chr204-di-results.json)
  - [chr205-lab.mjs](./chr205-lab.mjs) · [chr205-lab-results.json](./chr205-lab-results.json)
- **Estado de alcance:** **No** se ha implementado nivelación avanzada ni multiproyecto en producción. Todo experimento de `chr205-lab.mjs` es prototipo aislado y se identifica expresamente como tal.

---

## 1. Resultados del cierre `CHR-204-DI`

### 1.1 Defectos de gravedad alta reproducidos y corregidos en `chr-204-di-cierre-temporal`

| ID | Gravedad | Ubicación | Evidencia antes | Corrección aplicada | Estado tras verificación |
| --- | --- | --- | --- | --- | --- |
| `CHR-204-DI-01` | **Alta** | `engine/validation.ts` (`deepFreeze`) | `Object.isFrozen(current)` provocaba retorno temprano sobre objetos congelados superficialmente (`Object.freeze(cut)` o `Object.freeze(plan.tasks)`), permitiendo mutar `cut.gap.minutes = -999` y `task.duration = -10` con `validateProjectPayload(..., { trustedPlan }).ok === true`. | Sustituido el salto por `Object.isFrozen` por un `WeakSet` global `DEEP_FROZEN` poblado solo **tras** recorrer y congelar iterativamente todo el subárbol (con `seen` por llamada para tolerar DAG compartidos y ciclos). | **PASS** (`mutatedNestedGap: false`, `mutatedTaskField: false`, `acceptedCorrupted: false`). |
| `CHR-204-DI-02` | **Alta** | `engine/professional-temporal-edit.ts` (`evaluateTemporalIntent`) | La vista previa de arrastre (`mode: 'preview'`) llamaba a `earliest` en lugar de `earliestWithCuts`, divergiendo 3 h del resultado real (`previewMove.end = 12:00` frente a `exactMove.end = 15:00` en una tarea de `180 min` con pausa `elapsed 120 min`) y sin comprobar `cutsConflictWithDuration` al recortar extremos. | Conectado `earliestWithCuts` en `move`, `change-start` y `change-finish` y añadido rechazo temprano con `cutsConflictWithDuration`. | **PASS** (`previewMove === exactMove`, `previewMoveDivergesFromExact: false`; recorte bajo `after=60` rechazado ya en preview). |
| `CHR-204-DI-03` | **Alta** | `engine/management-planning.ts` (`previewRemaining`) | Al sustituir `duration`/`work` de una tarea dividida en curso (`actualStart != null`) por `remaining`, se conservaba `...task` con `cuts` originales (`after=120 > remaining=60`), rompiendo la previsión (`forecast: null`). | Retirados `cuts` del tramo restante y de tareas `done`; en tareas en curso se emite aviso no bloqueante en `cutWarnings` explicando que las pausas históricas no se extrapolan al trabajo pendiente. | **PASS** (`forecast` calculado `finish = 12:00`, aviso explícito en `issues`). |

### 1.2 Nota de diseño residual en `CHR-204-DI-02`

En `change-start`/`change-finish`, `axis.work.between(start, end)` sobre una tarea dividida mide también el tiempo de pausa explícita si el cursor cruza una pausa; antes de habilitar redimensionamiento de bloques individuales sobre el lienzo en `CHR-205-C`, deberá evaluarse la intención a través de `resizeTaskBlockCommand` por tramo en lugar de `work.between` global.

### 1.3 Escenario combinado verificado contra referencia independiente

`CHR-204-DI-06` ejecuta simultáneamente:
- Programación **inversa** (`backward.finishBy` en día +45, `17:00`).
- **Cierre de calendario de 30 días consecutivos** (`2026-01-12` a `2026-02-10`).
- **Serie recurrente** (`v2 → v3`) con dependencias `SS +60`, `FF +60` y `FS 0`.
- **Doble corte** en `occ0` (`elapsed 60 min` + `working 60 min` cruzando comida `12–13`), promoviendo a `v4`.
- **Economía con cambio de tarifa temporal** (`20 → 30 €/h` en `11:00`), material único (`10 €`) y coste fijo (`5 €`): total independiente **`95,00 €` (`9.500` céntimos)** exacto.
- **Línea base histórica segmentada:** `PV` estrictamente plano en **`3.000`** céntimos durante pausa 1 (`10:30`) y **`6.000`** céntimos durante pausa 2 (`13:30`).
- **Persistencia SQLite, historial delta (`v3 ↔ v4`), invalidación de caché (`temporal: true, resources: true`) y `taskTransition` bloqueando borrado de ocurrencia vinculada:** todos **PASS**.
- **Regresiones automatizadas permanentes:** [chr204di-closure.test.ts](../../tests/chr204di-closure.test.ts) (`4` pruebas) + `Unit` completo + `E2E204C`.

---

## 2. Diagnóstico exhaustivo del estado actual de recursos

| Capacidad | Estado actual | Archivo / Evidencia | Limitación o defecto |
| --- | --- | --- | --- |
| Tipos de recurso (`person`, `equipment`, `facility`, `material`, `service`) | **Completa (básica)** | `engine/professional-types.ts` | Sin jerarquía/RBS, grupos, competencias ni recursos sustitutos. |
| Calendarios propios + disponibilidad escalonada por intervalos | **Completa** | `engine/professional-calendar.ts` (`CalendarIndex.capacity`) | `capacity` solo intersecta con calendario propio del recurso (o proyecto); correcto para oferta agregada. |
| Análisis de carga (`analyzeMinuteLoad`) | **Parcial** | `engine/professional-resources.ts:47–135` | Tope global `operations > 300_000` recorriendo día a día (`CHR-204-DI-05`: en un horizonte de 3.000 días con 120 recursos se trunca al recurso **99** con `complete: false`). Materiales se imputan 100 % al instante `timing.start`. Si una tarea cae fuera de `window` con 0 min, `allocatedMinutes` pasa de `null` a `0`. |
| Edición `fixed-duration` / `fixed-work` / `fixed-units` (`editTaskQuantity`) | **Completa (uniforme)** | `engine/professional-resources.ts:6–25` | Asume dedicación plana constante en todos los minutos activos; no soporta perfiles/contornos. |
| Nivelación (`previewLeveling`) | **Parcial / Limitada** | `engine/professional-resources.ts:151–224` | Devuelve inmediatamente `limited: true, changes: []` en `plan.backward` (`CHR-204-DI-04`). Tope `maxAttempts = max(4, min(64, floor(12000 / N)))`: con **5.000 tareas solo evalúa 4 intentos**. No admite políticas (`withinSlack`, alcance de recursos/rango), ni divisiones automáticas, ni justificación doble, ni registro de procedencia. Usa `leveledStart` escalar único (no revocable por ejecución). Recalcula `scheduleProfessional` completo por cada intento. |
| Economía por segmento y tarifas temporales | **Completa** | `engine/management-economics.ts:94–160` | Exacta en unidades menores (`BigInt`); falta soporte de perfiles de asignación no planos y recálculo incremental por recurso. |
| Editor de recursos (`ProfessionalSettingsComponent`) | **Parcial** | `src/app/pages/professional-settings.component.ts` | Alta/edición/borrado, calendario, capacidad y disponibilidad temporal (muestra máx. 40 franjas). Sin vista tabular masiva, histograma comparativo multirrecurso ni RBS. |
| Interoperabilidad MSPDI | **Parcial** | `engine/mspdi.ts:662, 1063` | Emite `OverAllocated=0` y `CanLevel=0` estáticos, menciona `LevelingDelayFormat` en orden de hijos pero **no** serializa `LevelingDelay`, `WorkContour` ni `TimephasedData`. |

---

## 3. Contraste con referencias comerciales y literatura RCPSP

### 3.1 Herramientas comerciales observadas (documentación pública)

- **Microsoft Project** ([Leveling Options](https://support.microsoft.com/en-us/office/level-resource-assignments)):
  - Prioridad de tarea `0–1000` (`500` por defecto; `1000` = no nivelar).
  - Órdenes: `ID Only`, `Standard` (dependencias, holgura, fechas, prioridad, restricciones), `Priority, Standard`.
  - Opciones clave: *Level only within available slack*, *Leveling can create splits in remaining work* (`Leveling Can Split` por tarea; en recurrentes `No` por defecto).
  - En MSPDI XML: `LevelingDelay` (décimas de minuto) + `LevelingDelayFormat`, `OverAllocated` (informativo), `WorkContour` (`0=Flat..8=Manual`), `TimephasedData`.
- **Oracle Primavera P6** ([Level Resources docs](https://docs.oracle.com/cd/F25600_01/english/user/p6_ppm/managing_schedules/61693.htm)):
  - *Preserve scheduled early and late dates* (solo nivelación hacia delante preservando fechas CPM originales) frente a nivelación bidireccional.
  - *Level resources only within activity total float*.
  - Jerarquía **RBS** independiente de las curvas de recurso (**Linear**, **Bell**, **Front/Back Loaded**, **Triangular**, **Double Peak**, **Manual**).
  - Registro auditable (*Log to File*) de cada desplazamiento.
- **ProjectLibre** (documentación pública):
  - Identifica sobreasignación en histograma de *Peak Units*, pero su nivelador automático es principalmente de retraso simple sin políticas avanzadas de corte automático ni contornos ricos de usuario.

### 3.2 Literatura RCPSP (base académica verificada)

- **Kolisch (1996)** y **Sprecher, Kolisch & Drexl (1995)**:
  - **Serial SGS (S-SGS)** genera *programaciones activas* (ninguna tarea puede adelantarse sin violar precedencia/capacidad o retrasar otra). Contiene al menos un óptimo para objetivos regulares (`makespan`).
  - **Parallel SGS (P-SGS)** genera *programaciones non-delay* (ningún recurso queda ocioso si hay tarea elegible). Más simple, pero **puede excluir el óptimo global** (demostrado experimentalmente en `exp1` y `exp7`).
- **Valls, Ballestín & Quintanilla (2005)** — *Double Justification* (justificación derecha→izquierda): mejora drásticamente `makespan` con coste `O(2×)` de una pasada SGS adicional (confirmado en `exp7`: baja subóptimos de `32/200` a **`11/200`**!).
- **Hartmann & Briskorn (2022)** (*European Journal of Operational Research*): taxonomía moderna de variantes RCPSP con calendarios heterogéneos, disponibilidad variable por periodo, preempción/división (*splitting*) y funciones objetivo no regulares (costes temporales, estabilidad).

> **Conclusión arquitectónica:** Ninguna heurística de lista única garantiza optimalidad global en RCPSP (NP-duro). Chronos debe **separar estrictamente** el motor temporal exacto (`scheduleProfessional`, DAG sin contención) del módulo de resolución de contención (`ResourceLeveler`, heurístico/exacto-acotado en Worker), etiquetando siempre el estado: `optimal-proven` (solo subredes pequeñas), `feasible-heuristic`, `partial-residual` o `infeasible-under-policy`.

---

## 4. Modelo de datos propuesto (`CHR-205`)

Separación explícita entre **plan base**, **decisiones aprobadas de nivelación** (persistidas) y **análisis derivados** (no persistidos):

```ts
export type CutOrigin =
  | { kind: 'user' }
  | { kind: 'leveling'; runId: string; policyHash: string; reason: string };

// Extensión compatible hacia atrás sobre TaskCut (ausente => 'user'):
export interface VersionedTaskCut extends TaskCut {
  origin?: CutOrigin;
}

export interface LevelingDecision {
  taskId: string;
  runId: string;
  direction: 'forward' | 'backward';
  /** Límite de demora (avance) o tope de fin/inicio (inversa) revocable. */
  boundKind: 'startNotBefore' | 'finishNotAfter';
  boundAt: number;
  previousLeveledStart?: number;
  createdCutIds: string[];
  reason: string;
}

export interface LevelingPolicy {
  direction: 'auto' | 'forward' | 'backward';
  withinSlackOnly: boolean;
  allowDelayFinish: boolean;
  allowAdvanceStart: boolean;
  allowSplits: boolean;
  maxSplitsPerTask: number;        // p. ej. 2
  minSegmentMinutes: number;       // p. ej. 60
  order: 'standard' | 'priority-standard' | 'id-only';
  protectManual: boolean;          // true por defecto
  protectHardConstraints: boolean; // MSO/MFO/SNLT/FNLT
  protectedTaskIds: string[];
  selectedResourceIds: string[] | null; // null => todos los renovables
  window: Interval | null;
  timeBudgetMs: number;            // p. ej. 1500 ms en Web Worker
  seed: number;                    // explorador determinista opcional
  maxAttempts: number;
}

export type LevelingStatus =
  | 'optimal-proven'
  | 'feasible-heuristic'
  | 'partial-residual'
  | 'infeasible-under-policy'
  | 'cancelled-budget';

export interface ResourceContour {
  kind: 'flat' | 'front-loaded' | 'back-loaded' | 'bell' | 'custom';
  /** Pesos positivos normalizados (media = 1.0) sobre tramos iguales de duración efectiva. */
  weights?: number[]; // p. ej. 4..20 tramos; prohibidos valores negativos o suma <= 0
}
```

**Datos persistidos frente a derivados:**
- **Persistido (solo al confirmar):** `levelingDecisions?: LevelingDecision[]`, `cuts[].origin`, `assignments[].contour` (opcional), `resources[].groupId / parentResourceId / skills` (opcionales RBS).
- **Derivado (nunca persistido):** `MinuteLoadAnalysis`, histogramas, intervalos de sobrecarga, propuestas no confirmadas (`LevelingRun`), fronteras de Pareto y explicaciones causales.
- **Compatibilidad `v1`–`v4`:** Si un proyecto no usa `levelingDecisions`, `origin: 'leveling'` ni `contour`, no se promueve de versión ni se altera su `JSON`. Una futura `working-minutes/v5` solo se activará bajo demanda al confirmar dichas características.

---

## 5. Algoritmos recomendados, pseudocódigo e invariantes

### 5.1 Comparativa de alternativas

| Estrategia | Complejidad | Calendarios heterogéneos | Óptimo garantizado | Adecuado para 1k / 5k tareas |
| --- | --- | --- | --- | --- |
| **Greedy actual (`previewLeveling`)** | `O(attempts · (N + M))` con recálculo total | Sí | No | **No** (4 intentos en 5k) |
| **Parallel SGS (non-delay)** | `O(N · log N + B · log U)` | Sí | **No** (pierde 28/200 en `exp7`) | Sí, pero subóptimo |
| **Serial SGS + perfil disperso de intervalos** | `O(N · log N + B · log U)` | Sí (eje tarea ∩ recurso) | No (activo, contiene óptimos) | **Sí (`0,94–1,09 ms` en prototipo 5k)** |
| **Serial SGS + Double Justification (Valls 2005)** | `O(2× Serial SGS)` | Sí | No (baja subóptimos a **11/200**) | **Sí (recomendado por defecto)** |
| **Multi-start con semilla (`seed`) + reglas `LST/LFT/MTS/Prio`** | `O(K · Serial SGS)` con `timeBudgetMs` | Sí | No | **Sí en Web Worker** |
| **Branch & Bound exacto** | Exponencial | Sí | **Sí** (`optimal-proven`) | Solo `n ≤ 12` (subredes críticas / oráculo) |

### 5.2 Perfil disperso sin `Float64Array` por minuto

Para eliminar el tope `300_000` de `analyzeMinuteLoad` en horizontes de 10 años (`CHR-204-DI-05`), cada recurso mantiene una **lista ordenada de intervalos semiabiertos `{ start, end, load }`** (o árbol B / Fenwick si `segCount > 2.000`) inicializada perezosamente desde `CalendarIndex.capacity()` **solo sobre el rango de demanda de sus tareas asignadas**, nunca iterando días vacíos entre `t=0` y `t=3000`.

### 5.3 Pseudocódigo recomendado (`Serial SGS + Double Justification + Auto-Split`)

```text
function levelProject(plan, baseSchedule, policy):
  if policy.direction == 'auto': dir = plan.backward ? 'backward' : 'forward'
  construir lista de prioridades ordenando por:
    - protected / manual / hardConstraint fijadas primero (inmovibles)
    - policy.order ('priority-standard' | 'standard' | 'id-only')
    - desempate determinista por task.id
  ejecutar pasada 1:
    result1 = serialSgsWithSparseProfile(plan, order, dir, policy, deadline)
  si !policy.allowDelayFinish y hay exceso residual o violación de finishBy:
    marcar status = 'infeasible-under-policy' o 'partial-residual' (NUNCA mover finishBy)
  si dentro de timeBudgetMs y no hay tareas bloqueadas:
    ordenInverso = tareas ordenadas por (dir=='forward' ? fin desc : inicio asc)
    pass2 = serialSgsWithSparseProfile(plan, ordenInverso, invertir(dir), policy)
    pass3 = serialSgsWithSparseProfile(plan, ordenPorExtremo(pass2), dir, policy)
    elegir dominante (menor exceso → menor makespan → menor desviación)
  si policy.allowSplits y exceso residual > 0:
    para cada tarea conflictiva elegible (no manual, no summary, no hito):
      intentar colocación segmentada con minSegmentMinutes y <= maxSplitsPerTask
      etiquetar cortes nuevos con origin = { kind:'leveling', runId, policyHash, reason }
      aceptar solo si reduce exceso sin empeorar finishBy (cuando duro)
  re-ejecutar scheduleProfessional(candidate) como autoridad temporal final
  verificar todas las precedencias FS/SS/FF/SF, manuales, restricciones y capacidad
  devolver { status, plan, decisions, cutsCreated, paretoMetrics, unresolvedConflicts }
```

### 5.4 Invariantes inviolables

1. **Separación temporal:** una solución `feasible-*` debe pasar `scheduleProfessional(candidate).valid === true` sin alterar `dependencies`, `duration`, `work`, `assignments` ni `backward.finishBy`.
2. **Protección de cortes del usuario:** «Quitar nivelación» elimina únicamente `levelingDecisions` de un `runId` y cortes cuyo `origin.kind === 'leveling'`, **jamás** cortes `{ kind: 'user' }` ni tareas modificadas manualmente tras la nivelación (si el hash/fecha difiere, pide confirmación).
3. **Determinismo:** misma entrada + misma `policy` + mismo `seed` ⇒ idéntico resultado independientemente del orden en que Angular o JS iteren mapas.
4. **No mutación silenciosa:** las propuestas viven en memoria hasta que el usuario confirma con `revision` y `lineage` vigentes.

---

## 6. Evidencia experimental (`chr205-lab.mjs` / `chr205-lab-results.json`)

| Experimento | Resultado medido | Implicación directa |
| --- | --- | --- |
| **`exp1` — Contraejemplo Kolisch (non-delay)** | Óptimo exacto (`exactOracle`, `1.358` nodos): **`6`**. `Parallel SGS` y `Serial SGS` lista `[A,B,C,D,E]`: **`7`**. `Serial SGS` `[A,C,E,D,B]`: **`6`**. | Descartar `Parallel SGS` como motor único; priorizar `Serial SGS` + múltiples listas / `Double Justification`. |
| **`exp2` — Nivelación inversa y caso inviable** | `finishBy = 8` (`A=3, B=3, cap=1`): **`A:[5,8], B:[2,5]`** (`ok: true`). `finishBy = 5`: **`ok: false`** (`No feasible slot for B`). | `finishBy` duro se respeta estrictamente; jamás desplazar el objetivo en silencio. |
| **`exp3` — División automática y procedencia** | Capacidad `0` en `[2,4)`, tarea `U(d=4)`: sin dividir = **`8`** (`[4,8]`); con `autoSplit (minSeg=2, maxSplits=1)` = **`6`** (`[0,2] ∪ [4,6]`). `clearLeveling` conserva corte `u1` (`user`) y retira `l1` (`leveling`). | Integrar cortes con `origin: 'leveling'` aporta hasta −25 % en `makespan` ante huecos de capacidad. |
| **`exp4` — Perfiles / contornos de dedicación** | `flat`: media `100 %`, pico `100 %`, sobrecarga `0 min`. `frontLoaded` / `backLoaded`: media `100 %`, pico **`160 %`**, sobrecarga **`48 min`**. `bell`: media `100 %`, pico **`150 %`**, sobrecarga **`60 min`**. | **Una dedicación media `≤ 100 %` oculta sobreasignaciones reales.** Los contornos exigen evaluar pico por tramo efectivo. |
| **`exp5` — Calendarios heterogéneos y Pareto** | `priority-desc`/`short-first`: `makespan=9, moved=1`. `long-first`/`id-order`: `makespan=10, moved=2`. | Mostrar vector de métricas (no puntuación escalar arbitraria). |
| **`exp6` — Escala con contención multi-rama** | `1.000` tareas / `4` rec (`3.960` conflictos): **`0,71 ms`**. `5.000` sparse / `4` rec (`19.960` conflictos): **`0,94 ms`**. `5.000` dense / `4` rec (`15.976` conflictos): **`1,09 ms`**. `5.000` dense / `10` rec (`3.994` conflictos): **`0,71 ms`**. | Perfil disperso por intervalos elimina el límite diario y escala holgadamente sin GPU (añadir coste de `CalendarIndex` al integrar en Chronos). |
| **`exp7` — 200 redes aleatorias frente a oráculo exacto** | `Parallel SGS` subóptima: **`28/200` (14 %, gap máx `3`)**. `Serial SGS` prio: **`32/200` (16 %, gap máx `3`)**. `Serial SGS + Double Justification`: **`11/200` (5,5 %, gap máx `2`)**. | `Double Justification` reduce los subóptimos en **−66 %** con un coste mínimo (~2×). |

---

## 7. Perfiles de dedicación (`ResourceContour`) y monotonía

- Para una tarea con duración fija `D`, una asignación `a` con pesos positivos `w₁..wₖ` (media 1) aplica intensidad `amount · wⱼ` en la banda efectiva `[(j-1)D/k, jD/k)`.
- **Preservación de monotonía temporal:** si la duración `D` sigue dependiendo únicamente de `work` y la **suma media** de dedicación (o si `duration` es fija), `start(bound)` y `end(bound)` permanecen **no decrecientes**! El colocador `placeWithCuts` **no** requiere cambios.
- **Donde SÍ cambia el motor:**
  1. `analyzeMinuteLoad` subdivide cada segmento activo según las fronteras de banda `wⱼ` (y emite carga por tramo exacto).
  2. `calculatePlanCosts` cruza cada sub-banda `wⱼ` con los tramos de tarifa temporal (evitando usar una tarifa media).
  3. **Invariante:** los materiales y servicios por evento fijo no admiten contorno (consumo puntual o regla explícita); las asignaciones con `wⱼ = 0` equivalen a una pausa de ese recurso sin pausar la tarea completa (no confundir con `TaskCut`).

---

## 8. Gestión avanzada (RBS) y preparación para `CHR-206`

- **Estructura RBS opcional:** `resourceGroups: Array<{ id, name, parentId: string | null }>`, `MinuteResource.groupId?: string | null`, `skills?: string[]` y `substitutes?: Array<{ resourceId, factor }>` (no sustituyen recursos automáticamente sin aprobación humana).
- **Contratos listos para `CHR-206` (multiproyecto):** interfaz de solo lectura `ExternalCapacityCommitment { poolId, globalResourceId, window: Interval, capacityPct, sourceProjectId, revision }`, jamás uniendo personas por nombre ni sumando monedas distintas.

---

## 9. Funciones objetivo (comparativa Pareto, sin suma arbitraria)

Mostrar vector de métricas comparable antes/después (y hasta 3 soluciones candidatas no dominadas si se ejecuta multi-start con semilla):
- `finishDate` (delta respecto al plan original y respecto a `finishBy` duro).
- `residualExcessMinutes` (0 = factible respecto a recursos).
- `movedTasksCount` y `totalShiftMinutes` (estabilidad del plan).
- `newSplitsCount` (fragmentación introducida).
- `plannedCostMinor` (en la moneda exacta del proyecto, `null` si faltan tarifas).
- `peakUtilizationPct` por recurso cuello de botella.

---

## 10. Experiencia de usuario propuesta

1. **Histograma y calendario de capacidad:** vista dedicada con barra diaria/horaria apilada por tarea, línea de capacidad escalonada, rayado de sobrecarga (`excess > 0`), lista de tareas causantes y filtro por grupo RBS o cuello de botella.
2. **Asistente de políticas de nivelación:** opciones explícitas (`Solo dentro de holgura`, `Permitir retrasar fin`, `Permitir adelantar inicio`, `Permitir divisiones automáticas` + `máx. cortes` / `tramo mínimo`, `Orden`, `Recursos seleccionados`, `Ventana`, `Presupuesto de tiempo`).
3. **Vista previa explicativa antes/después:** muestra estado (`optimal-proven` / `feasible-heuristic` / `partial-residual` / `infeasible-under-policy`), vector de objetivos, motivo textual por cada tarea desplazada o dividida, conflictos no resolubles y botón **Confirmar** / **Cancelar** (deshacer/rehacer transaccional).
4. **Eliminación selectiva:** botón **Quitar nivelación** por `runId` que conserva cortes de usuario y avisa si hubo ediciones posteriores.
5. **Prototipos UI:** no se ha añadido código decorativo a producción; los flujos se validarán sobre el motor real en `CHR-205-C`.

---

## 11. Análisis de la latencia de `568,1 ms` en `5000-sparse-backward-mgmt` (CPU `4×`)

Mediciones directas de `profile5k` ([probe-chr204-di-results.json](./probe-chr204-di-results.json), payload `5.193.310` bytes, Node `v24.16.0` CPU `1×`):

| Etapa | CPU `1×` (Node) | Impacto estimado bajo Chromium CPU `4×` |
| --- | ---: | ---: |
| `classifyPlanDelta` | `0,08 ms` | `~0,3 ms` |
| `taskTransition` | `0,04 ms` | `~0,2 ms` |
| `createPlanPatch` | `1,09 ms` | `~4 ms` |
| `updateTaskCommand` | `2,95 ms` | `~12 ms` |
| `jsonStringifyProject` | `9,02 ms` | `~36 ms` |
| `analyzeMinuteLoad` | `10,02 ms` | `~40 ms` |
| `deepFreeze` (en frío, con `DEEP_FROZEN` WeakSet) | `10,11–19,21 ms` (revisita `0,00–0,02 ms`) | `~40–75 ms` |
| `validateProjectFull` (incluye `baselines[0].plan` de 5.000 tareas) | **`23,99 ms`** | **`~95 ms`** |
| `scheduleProfessional` (5.000 tareas inversas) | **`30,54 ms`** | **`~120 ms`** |
| `structuredClone(project)` | **`30,96 ms`** | **`~125 ms`** |

**Causa raíz real:** En un proyecto de `5,19 MiB` con `management.baselines[0]` conteniendo una **segunda copia completa de las 5.000 tareas**, cada guardado invoca `validateManagement` → `validateProfessionalPlan(baseline.plan)`, además de `scheduleProfessional`, `structuredClone` (para `AsyncDraftJournal`) y `deepFreeze` iterativo.

**Optimizaciones seguras propuestas (sin reducir validación en servidor ni durabilidad):**
1. **`registerImmutableBaseline(baseline)` (WeakSet solo en cliente):** una línea base económica congelada en captura no cambia durante la sesión; evitar re-validar las 5.000 tareas de `baseline.plan` en cada edición ahorra **`~15–20 ms` CPU `1×` (`~60–80 ms` CPU `4×`)**.
2. **Sustituir `Object.keys(record)` en `deepFreeze` por `for (const k in record)` + `Object.hasOwn`** y almacenar en `DEEP_FROZEN` solo tras congelar sin excepción — reduce presión de GC en `~35.000` arrays temporales por guardado.
3. **Evitar `structuredClone(project)` en `AsyncDraftJournal.stage`** cuando el plan ya está `deepFreeze`d (`JSON.stringify` directo en worker o envío de snapshot inmutable).
4. **Nivelación siempre en Web Worker cancelable** con `AbortSignal`/token de revisión para no bloquear nunca el hilo principal.

---

## 12. Interoperabilidad y estrategia de migración

- **JSON nativo:** fidelidad total (`levelingDecisions`, `cuts[].origin`, `contour`, `RBS`).
- **SQLite / `AsyncDraftJournal` / ACK compacto:** sin cambios DDL (`payload_json`); `classifyPlanDelta` invalidará `load` cuando cambie `contour`, `levelingDecisions` o `RBS`.
- **CSV / XLSX / Informes:** hojas/columnas condicionales `PerfilDedicacion`, `OrigenPausa`, `GrupoRBS`, `RetrasoNivelacionMin`, sin alterar exportaciones heredadas.
- **MSPDI / ProjectLibre:**
  - `LevelingDelay` (`décimas de minuto`) + `LevelingDelayFormat` exportables **solo** para demoras escalares equivalentes (lossy si hubo `leveling` inversa o `cuts` automáticos).
  - `WorkContour`: mapeo exacto para `flat`/`front-loaded`/`back-loaded`/`bell`, `8` (`Manual`) + aviso para personalizados; `TimephasedData` opcional solo si se verifica contra `schema1.xsd` y `ProjectLibre 1.9.3/1.9.8` + `MPXJ 16.12.2`.
  - **Prohibido** prometer fidelidad total externa de `LevelingDecision`, `origin: 'leveling'`, RBS o `optimal-proven`.

---

## 13. Plan de implementación recomendado para `CHR-205`

| Fase | Alcance | Puerta de aceptación |
| --- | --- | --- |
| **`CHR-205-A`** | Perfil disperso de capacidad en `analyzeMinuteLoad` (elimina límite `300_000` en horizontes largos) + `Serial SGS` + `Double Justification` (avance e inversa) + políticas `withinSlack`/`protectedTaskIds`/`selectedResourceIds`/`window` en Web Worker cancelable + optimización `registerImmutableBaseline`. | `exp1`, `exp2`, `exp5`, `exp7` portados a TypeScript; 5.000 tareas nivelables en Worker `< 1 s` sin congelar UI; `0` violaciones de `finishBy` duro; `238+` pruebas verdes. |
| **`CHR-205-B`** | División automática con `origin: 'leveling'`, `LevelingDecision[]` revocables y `Quitar nivelación` selectivo + `ResourceContour` (carga por banda y costes exactos por tarifa temporal). | `exp3` y `exp4` en TypeScript; cortes `user` intactos tras `unlevel`; `PV` y costes exactos con contornos `bell`/`front`/`back`. |
| **`CHR-205-C`** | Experiencia visual: histograma comparativo multirrecurso, calendario de capacidad, asistente de políticas, comparativa Pareto antes/después, explicación por tarea y gestión RBS básica + exportación MSPDI parcial honesta. | E2E `E2E205` en `1280×720` y `1366×768` (`--disable-gpu`), `0` overflow, teclado/ARIA, bundle inicial `< 800 kB`. |
| **`CHR-205-I`** | Integración, `External204A` + verificación `TimephasedData`/`LevelingDelay` en `ProjectLibre`/`MPXJ`, benchmarks comparables `bench-chr205.json` y auditoría adversarial. | Todas las suites `Unit` + E2E + `External` verdes, `0` secretos, `LEFTOVERS=0`. |

---

## 14. Limitaciones y comprobaciones externas pendientes

- Los resultados de `chr205-lab.mjs` se ejecutaron sobre un modelo discreto de prueba independiente; **no** representan todavía código integrado en producción ni miden consumo de batería/RAM en el portátil físico AMD Ryzen 5 serie 5000 / 8 GB RAM.
- Siguen pendientes las comprobaciones externas ya declaradas: portátil físico, GUI de ProjectLibre Desktop, esquema `.xsd` oficial completo de Microsoft y lector de pantalla (NVDA/Narrator).
