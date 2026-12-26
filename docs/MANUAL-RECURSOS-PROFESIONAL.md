# Manual profesional de gestión de recursos (Chronos `working-minutes/v6`)

Este manual cubre el flujo completo de trabajo con recursos en un proyecto profesional por minutos: estructura **RBS**, capacidad variable, **contornos de asignación**, **analítica e histogramas**, **comparación de alternativas de nivelación** e **interoperabilidad**.

## 1. Estructura RBS (Resource Breakdown Structure)

1. Abre el proyecto en el editor profesional (`/professional`).
2. En la sección de recursos/RBS, crea grupos raíz o subgrupos anidados (p. ej. `Operaciones` → `Ingeniería`).
3. El motor impide automáticamente crear ciclos en la jerarquía y mantiene la integridad al:
   - **Reordenar** grupos.
   - **Duplicar** la estructura de grupos.
   - **Eliminar** un grupo (con reasignación segura al grupo padre o raíz).
   - **Deshacer / Rehacer** (`PlanPatch` registra el árbol `resourceGroups` completo).
4. **Identidad cualificada**: cada recurso con ámbito (`local` o `shared-candidate`) conserva una referencia cualificada `<ámbito>:<projectId>:<resourceId>` para preparar futuros pools multiproyecto sin colisiones.

## 2. Tipos de recurso y capacidad variable

- **Persona / Equipo (`person`, `equipment`, `service`)**: admiten calendario propio, capacidad porcentual (`capacityPct >= 0`) y tramos de disponibilidad (`availability`).
- **Material (`material`)**: no tienen calendario ni `capacityPct` (debe ser `null`); se contabilizan por unidad (`kg`, `u`, etc.) una sola vez por tarea y nunca se mezclan con minutos-unidad de recursos renovables.
- **Conflictos de disponibilidad**: el validador detecta automáticamente tramos solapados o contradictorios en `availability`.

## 3. Contornos de asignación (`ResourceContour`)

Para recursos renovables puedes elegir un perfil de intensidad temporal sobre la duración útil de la tarea:
- `flat` (por defecto), `front-loaded`, `back-loaded`, `bell`, `turtle`, `early-peak`, `late-peak`, `double-peak` o `custom`.
- Los contornos respetan las pausas (`TaskCut`): durante una interrupción no se consume dedicación ni capacidad.
- El cálculo de costes con tarifas temporales integra cada banda de contorno en aritmética entera exacta (`BigInt`) sin duplicar costes fijos ni materiales.

## 4. Histogramas y agregación por grupo

- **Escalas disponibles**: `hour`, `day`, `week` y `month`. Las magnitudes integrables (`capacityUnitMinutes`, `demandUnitMinutes`, `coveredUnitMinutes`, `excessUnitMinutes`) se conservan entre escalas incluso en días con cambio de horario (**DST**, p. ej. 23 h en `Europe/Madrid`).
- **Drilldown**: pulsa sobre cualquier columna del histograma para inspeccionar qué tareas contribuyen a la demanda o al exceso en ese intervalo.
- **Conflictos ocultos**: si la capacidad agregada de un grupo RBS parece suficiente pero un recurso individual está sobrecargado, Chronos marca explícitamente **`hiddenIndividualConflicts`** para evitar falsos negativos.

## 5. Nivelación y comparación de alternativas

1. Configura la política de nivelación (`withinSlackOnly`, `allowDelayFinish`, respeto a prioridades, `allowSplits`, presupuesto de tiempo).
2. Pulsa **Comparar alternativas**: el cálculo se ejecuta en segundo plano (Web Worker) y presenta lado a lado:
   - **Sin cortes automáticos (`no-splits`)**
   - **Con cortes automáticos (`with-splits`)**
3. La dominancia siempre prioriza factibilidad y verificación de invariantes (`temporalFeasible && invariantsIntact`). La etiqueta de recomendación aplica únicamente a las **candidatas evaluadas**, nunca afirma óptimo global.
4. Al adoptar y aplicar una propuesta:
   - En modo avance usa `leveledStart`; en modo inverso usa `leveledEnd`, sin mutar restricciones fuertes ni objetivos.
   - Los cortes creados por el nivelador guardan procedencia explícita (`leveling`).
   - **Quitar nivelación** revierte selectivamente sin borrar ediciones manuales posteriores; ante conflicto de revisión concurrente (`HTTP 409`), la operación se rechaza de forma segura.

## 6. Interoperabilidad y copias

- **JSON nativo**: única vía sin pérdidas (conserva `engine: 'working-minutes/v6'`, RBS, contornos, cortes automáticos y nivelación).
- **CSV / XLSX / Informes**: exportan columnas adicionales de nivelación y RBS cuando el plan las utiliza.
- **MSPDI XML (ProjectLibre / MS Project)**: validado contra `schema1.xsd` (MPXJ). Las extensiones propias sin etiqueta estándar se omiten con aviso explícito en vez de inventar etiquetas no estándar.
