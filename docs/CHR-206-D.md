# CHR-206-D · Dossier de diseño multiproyecto / portafolio y laboratorio matemático

- **Estado**: **Diseño y prototipo matemático aislado** (no se implementa código multiproyecto en producción en `CHR-205-I`).
- **Prototipo ejecutable**: [`../labs/chr206d-portfolio-lab.mjs`](../labs/chr206d-portfolio-lab.mjs) (`node labs/chr206d-portfolio-lab.mjs`).

## 1. Principios de arquitectura

1. **Identidad global estable**: toda tarea y recurso en un portafolio se referencia por clave cualificada:
   - Tarea: `<projectId>:<taskId>`
   - Recurso compartido: `pool:<poolId>:<resourceId>` (mapeado desde `shared-candidate:<projectId>:<resourceId>` mediante tabla explícita de vinculación, nunca por nombre ni por código).
2. **Aislamiento de proyectos individuales**: cada proyecto sigue siendo válido y planificable en solitario (`working-minutes/v6`) si se desvincula del portafolio.
3. **No mezclar monedas**: la agregación económica del portafolio devuelve siempre un diccionario por moneda (`Record<CurrencyCode, bigint>` en céntimos). Nunca se suman importes de monedas distintas sin tabla de tipo de cambio explícita y fechada.
4. **Transacciones atómicas con control de revisión optimista**: cualquier escritura que modifique varios proyectos (p. ej. nivelación compartida) exige el vector de revisiones esperadas `{ [projectId]: expectedRevision }`. Si cualquiera discrepa (`409 STALE_REVISION`), no se aplica ningún cambio parcial.

## 2. Grafo temporal conjunto y detección de ciclos inter-proyecto

- Los enlaces externos se modelan como aristas `(fromProject, fromTask, toProject, toTask, type, lagMinutes)`.
- La validación de aciclicidad ejecuta **Kahn / DFS sobre el grafo unificado** de nodos cualificados `<projectId>:<taskId>`. Un ciclo `P1:A → P2:B → P1:A` (invisible si se valida cada proyecto por separado) se rechaza con la traza exacta del ciclo.

## 3. Capacidad compartida y nivelación multiproyecto

- La capacidad de un recurso del pool se proyecta por bucket de tiempo usando el calendario del pool (o la intersección con la ventana del proyecto).
- La demanda agregada en un bucket `b` es la suma de todas las asignaciones de todos los proyectos vinculadas a `pool:<poolId>:<resourceId>`.
- Si `demanda > capacidad`, la política de nivelación multiproyecto resuelve por orden lexicográfico:
  1. Prioridad de proyecto (`projectPriority`, mayor primero).
  2. Prioridad de tarea (`taskPriority`, mayor primero).
  3. Inicio planificado / holgura (`earliestStart`, menor primero).
  4. Desempate determinista por clave cualificada `<projectId>:<taskId>`.

## 4. Resultados verificados del laboratorio aislado

Ejecución de `node labs/chr206d-portfolio-lab.mjs`:
- **Ciclo inter-proyecto (`P1:t1 → P2:t2 → P1:t1`)**: detectado y rechazado con traza completa.
- **Pool compartido (capacidad 100 %)**: dos tareas simultáneas de `P1` (60 %) y `P2` (60 %) generan exceso `+20 %`; la nivelación determinista desplaza la tarea de menor prioridad (`P2:t1`) manteniendo factibilidad y respetando prioridades.
- **Agregación económica multimoneda**: `EUR` y `USD` permanecen separados en céntimos `BigInt` exactos sin conversión implícita.
- **Transacción atómica multiproyecto**: una revisión obsoleta en `P2` aborta toda la operación dejando `P1` y `P2` intactos.

## 5. Criterio de entrada para una futura fase `CHR-206-A`

- Cerrada `CHR-205-I` en `chr-205-i-consolidacion-recursos`.
- Aprobación explícita de: esquema de migración SQLite (`resource_pools`, `project_links`), política de permisos/concurrencia multiproyecto y formato de exportación de portafolio.
