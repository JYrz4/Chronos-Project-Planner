# Algoritmos de Planificación y Convenciones Temporales — Chronos

## 1. Convenciones temporales y unidades (`engine/calendar.ts`)

- **Unidad de planificación.** Día entero laborable o natural, según calendario. Las actividades ocupan al menos un día y los hitos tienen duración cero.
- **Representación de fechas:** cadenas ISO canónicas `YYYY-MM-DD`, convertidas internamente a índice entero de día UTC (`Math.floor(Date.UTC(y, m-1, d) / 86_400_000)`), evitando errores por cambios de horario estacional (DST) o zonas horarias locales.
- **Calendario laborable:** configurable por proyecto mediante `workingDays` (por defecto lunes–viernes `[1,2,3,4,5]`, o lunes–sábado `[1..6]` en proyectos académicos) y lista `holidays` de festivos en formato `YYYY-MM-DD`.
- **Intervalo semiabierto interno:** en el grafo CPM, una tarea hoja con inicio laborable `ES` y duración `D` ocupa los días laborables `[ES, EF)` con `EF = ES + D`. Para visualización humana inclusiva en tablas y calendarios, la fecha de finalización `endDate` corresponde al día laborable `EF - 1` (en hitos `D = 0`, `endDate = startDate`).

---

## 2. Ordenación topológica y detección de ciclos (`engine/graph.ts`)

1. Se extrae el subgrafo de **tareas hoja** (las tareas padre actúan como resumen WBS y su ventana temporal se agrega de abajo arriba).
2. Se aplica el **algoritmo de Kahn** con un montículo binario ordenado por la posición original en el proyecto. La ordenación topológica es **determinista** ante empates y cuesta $O((V+E)\log V)$.
3. Si `order.length < leafTasks.length`, existen ciclos; `findCycles()` ejecuta una búsqueda en profundidad (DFS) iterativa, sin recursión, para identificar y reportar los ciclos exactos sin bloquear la aplicación.

---

## 3. Método de la Ruta Crítica (CPM) con precedencias PDM (`engine/scheduler.ts`)

Para cada dependencia $(u \to v)$ de tipo $T \in \{\text{FS}, \text{SS}, \text{FF}, \text{SF}\}$ con adelanto/retraso entero $L$ (`lagDays`):

### 3.1 Paso hacia adelante (Fechas tempranas $ES, EF$)

$$ES_v = \max\left(0,\; SNET_v,\; \max_{(u \to v)} C_{fwd}(u, v)\right), \qquad EF_v = ES_v + D_v$$

donde $SNET_v$ es el índice laborable de `constraintStartDate` (si existe) y $C_{fwd}$ vale:

| Tipo | Significado | Ecuación hacia adelante ($ES_v \ge$) | Ecuación dual hacia atrás ($LF_u \le$) |
| :--- | :--- | :--- | :--- |
| **FS** | Fin a Inicio | $EF_u + L$ | $LS_v - L$ |
| **SS** | Inicio a Inicio | $ES_u + L$ | $LS_v - L + D_u$ |
| **FF** | Fin a Fin | $EF_u + L - D_v$ | $LF_v - L$ |
| **SF** | Inicio a Fin | $ES_u + L - D_v$ | $LF_v - L + D_u$ |

### 3.2 Paso hacia atrás, holguras y ruta crítica

Sea $T_{proj} = \max_u EF_u$. Recorriendo el orden topológico inverso:

$$LF_u = \min\left(T_{proj},\; \min_{(u \to v)} C_{bwd}(u, v)\right), \qquad LS_u = LF_u - D_u$$

- **Holgura total:** $TF_u = LS_u - ES_u$.
- **Holgura libre.** Mínimo margen respecto al inicio temprano de los sucesores y al fin común virtual, acotado a cero como mínimo.
- **Ruta crítica.** Se consideran las restricciones ajustadas, con origen y fin virtuales.
  - Un camino solo empieza donde la tarea no tiene un predecesor ajustado, o donde la fija un inicio mínimo (SNET) explícito. Un hito de inicio ya no crea caminos paralelos espurios.
  - La interfaz enumera hasta 32 caminos máximos, y el grafo conserva las aristas críticas aunque haya más empates.
- **Restricciones inválidas.** Una fecha de inicio mínimo fuera de rango produce el conflicto `bad-constraint`; no interrumpe el cálculo.
- **Fechas de cierre.** El último día ocupado usa el último final inclusivo de duración positiva. La fecha final incluye un hito posterior sin sumar un día de trabajo.

### 3.3 Convención de hitos (v1.3)

Un hito ocupa un instante, no un día. `milestoneAnchor` decide dónde se dibuja y se fecha:

- **`finish`.** El hito está impulsado por un fin (vínculo FS o FF ajustado) y no lo fija su propia restricción. Se fecha al **cierre del último día hábil ocupado** por la predecesora y se dibuja en el borde derecho de ese día.
  - Una entrega tras una tarea de lunes a viernes cae el viernes, no el lunes siguiente.
  - Su fecha límite del viernes no se incumple.
- **`start`.** En cualquier otro caso (hito inicial, vínculo SS o SF, o inicio mínimo propio), se fecha en su propio día.

En v1.2 todos los hitos de fin se fechaban al día hábil siguiente. Las dos expectativas de `tests/v12-engine.test.ts` que dependían de ello conservan anotado su valor de v1.2.

### 3.4 Agregación jerárquica (EDT / WBS)

Las tareas padre calculan:
- $ES_{padre} = \min ES_{hijos}$, $EF_{padre} = \max EF_{hijos}$
- Holgura total del resumen: la **mínima** de sus hijos. Un inicio mínimo en un resumen no restringe a los hijos y genera el aviso `unapplied-constraint`.
- Progreso ponderado por duración: $\frac{\sum \text{progress}_i \cdot \max(1, D_i)}{\sum \max(1, D_i)}$.

---

## 4. Estimación PERT de tres puntos (`engine/pert.ts`)

Cuando una tarea define estimaciones optimista ($O$), más probable ($M$) y pesimista ($P$) con $0 < O \le M \le P$:

$$T_e = \frac{O + 4M + P}{6}, \qquad \sigma = \frac{P - O}{6}, \qquad \sigma^2 = \left(\frac{P - O}{6}\right)^2$$

**Dos modelos, cada uno con su uso:**

- **Calendario (Gantt, Tabla, fechas).** Posiciona las tareas en días enteros con `Math.max(1, Math.round(Te))`, porque una fecha ocupa días completos.
- **Red PERT decimal (`pertSummary.network`, vista PERT).** Evalúa las mismas ecuaciones CPM con $T_e$ sin redondear, respetando desfases, solapes e inicios mínimos. De ahí salen ES, EF, LS y LF decimales, las holguras y las tareas críticas de la media.
  - El redondeo prematuro podía cambiar la ruta crítica: por ejemplo, tres tareas de $T_e = 2{,}333$ frente a una de $6{,}667$.
  - La vista PERT permite alternar entre los dos modelos, y la exportación SVG rotula cuál se ha dibujado.

**Camino clásico (`classicalPathRule`).** La aproximación clásica acumula $\sum \sigma_u^2$ sobre un camino FS de la red decimal:

- **`unique`:** hay un único camino crítico.
- **`max-variance`:** hay empate entre caminos, y se toma el de mayor varianza (el más conservador).
- **`non-fs`, `too-many`, `cycle`:** el camino contiene vínculos que no son FS, hay demasiados caminos o hay un ciclo. No se ofrece σ clásica; queda la estimación de la red simulada.
- **`none`:** no hay un camino crítico definido.

Los intervalos clásicos presuponen un camino fijo y tareas independientes, con aproximación normal. Los decimales se redondean solo al mostrar.

**Probabilidad de finalización (`completionProbability`).**

- **Aproximación normal** sobre el camino clásico: $P(T \le t) = \Phi\big((t - \mu)/\sigma\big)$, con $\Phi$ calculada por `normalCdf`. En un camino único, $P(T \le \mu) = 50\,\%$.
- **Estimación empírica**, con la distribución de las duraciones simuladas de la red.
- La vista PERT muestra las dos cuando existen.

Si hay dispersión, la **media de red simulada** se calcula tomando el final de la red en cada muestra beta-PERT. Se usan duraciones independientes y semilla fija. El error estándar mide incertidumbre de muestreo sobre esa media. La simulación no representa correlaciones entre tareas y su resultado es una estimación.

---

## 5. Ejemplo matemático reproducible

Verificado automáticamente en `tests/cpm-pert.test.ts`:

- Red: `A (4d)`, `B (6d)`, `C (5d)`, `D (3d)` con `A -> B (FS 0)`, `B -> D (FS 0)`, `A -> C (SS +1)`, `C -> D (FF +2)`.
- Resultado determinista:
  - Ruta crítica: `A → B → D` ($4 + 6 + 3 = 13$ días laborables).
  - Tarea `C`: $ES = 1$, $EF = 6$, $LF = 13 - 2 = 11$, $LS = 6$, holgura total $TF = 5$ días y holgura libre $FF = 5$ días.
- Ejemplo PERT: $O=2, M=5, P=14 \Rightarrow T_e = 6.000\text{ d}$, $\sigma = 2.000\text{ d}$, $\sigma^2 = 4.000\text{ d}^2$.

---

## 6. Carga de recursos y seguimiento (`engine/resources.ts`, `engine/tracking.ts`)

- Cada asignación aporta `(dailyCapacityHours * allocationPct / 100)` horas diarias durante los **días laborables** cubiertos por `[startDate, endDate]`. Si el día figura en `unavailableDates`, su capacidad efectiva es `0`, lo que dispara una alerta de conflicto.
- La carga diaria se calcula solo en los días con asignaciones, dentro de una ventana de `RESOURCE_WINDOW_DAYS` (3.660 días). Si la ventana se recorta, el resumen lo indica (`dailyLoadTruncated`).
- Asignar un recurso a un resumen o a un hito genera un aviso.
- Los costes solo se calculan cuando `userHourlyCost` es un número introducido por el usuario; por defecto es `null` y no se fabrican tarifas.
- La finalización de una tarea se deriva de su avance.
- La **Curva S** muestra:
  - el avance planificado acumulado;
  - el avance real solo en las fechas donde existe un registro: instantáneas de las líneas base y el punto de la fecha de referencia;
  - una proyección, aparte.
- Chronos no fabrica valores reales en fechas pasadas ni futuras.
