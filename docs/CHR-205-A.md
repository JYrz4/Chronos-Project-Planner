# CHR-205-A — Motor profesional de nivelación avanzada de recursos

- **Base obligatoria (inmutable):** `chr-204-di-cierre-temporal` @ `f88a171cc62c685010d2e92dc9864eca6fe6683f`
- **Rama aislada de entrega:** `chr-205-a-nivelacion-avanzada`
- **Versión:** `2.0.0-dev.6` (sin migración forzada `working-minutes/v5`; `leveledEnd` y `plan.leveling` son opcionales sobre el sobre `v1..v4` existente)
- **Dossier y laboratorio de partida integrados:** [docs/chr205d/CHR-205-D.md](./chr205d/CHR-205-D.md) (rutas saneadas sin referencias absolutas locales)
- **Manual de usuario:** [docs/GUIA-NIVELACION-AVANZADA.md](./GUIA-NIVELACION-AVANZADA.md)

---

## 1. Alcance y límites explícitos

Incluido en `CHR-205-A`:

- Perfil disperso de capacidad y demanda por intervalos semiabiertos ([engine/professional-capacity.ts](../engine/professional-capacity.ts)).
- Eliminación del truncamiento silencioso a `300.000` minutos en horizontes vacíos largos en `analyzeMinuteLoad` ([engine/professional-resources.ts](../engine/professional-resources.ts)).
- Motor determinista **Serial SGS + Double Justification** (Valls et al., 2005) en **avance e inversa** ([engine/professional-leveling.ts](../engine/professional-leveling.ts)).
- Verificador independiente `verifyLeveledPlan` que valida dependencias, restricciones, fechas manuales, identidad de series recurrentes, cortes existentes, cantidades, tareas protegidas, propagación fuera de ventana y capacidad residual.
- Ejecución asíncrona en Web Worker ([src/app/services/leveling.worker.ts](../src/app/services/leveling.worker.ts) y [leveling-worker.service.ts](../src/app/services/leveling-worker.service.ts)) con progreso, cancelación real (`worker.terminate()`) y descarte de respuestas obsoletas por `runId` / `revision` / `lineage`.
- Transaccionalidad (`applyLevelingCommand`), reversión selectiva (`clearLevelingCommand`), historial delta `PlanPatch` (deshacer/rehacer), invalidación selectiva (`classifyPlanDelta`) y validación de servidor (`validateProfessionalPlan`).
- Exportaciones honestas: advertencia explícita en MSPDI para `leveledEnd` y decisiones no representables (sin inventar etiquetas XML), y columnas condicionales en CSV/XLSX/Informes **solo** cuando el plan tiene ajustes de nivelación.
- Optimizaciones puntuales sin pérdida de seguridad: `deepFreeze` sin asignar `Object.keys(...)` en `engine/validation.ts` y `registerImmutableBaseline` (solo cliente y solo sobre instantáneas ya congeladas) en `engine/management-validation.ts`.

Excluido deliberadamente (fases posteriores):

- División automática de tareas / cortes automáticos (`CHR-205-B`).
- Contornos o perfiles variables de dedicación (`CHR-205-B`).
- Jerarquía RBS e histogramas completos (`CHR-205-C`).
- Pool de recursos multiproyecto (`CHR-206`).
- Dependencias artificiales para codificar decisiones de nivelación (prohibido).

---

## 2. Reconciliación con el laboratorio `CHR-205-D`

| Aspecto | Prototipo `CHR-205-D` | Motor de producción `CHR-205-A` |
| --- | --- | --- |
| Horizonte y calendario | Enteros uniformes en unidades abstractas | Minutos reales UTC + `CalendarIndex` (IANA, DST, festivos, turnos nocturnos y jornadas partidas) |
| Demanda | `Float64Array` denso en oráculo y `Map` de eventos | `SparseResourceProfile` con intervalos semiabiertos ordenados y caché perezosa por día |
| Capacidad | Constante o tramos simples | `calendar.capacity(...)`, `availability[]`, `capacityPct = 0`, parciales y materiales excluidos de renovación |
| Tareas divididas | Cortes automáticos experimentales (`exp3`) | Respeta **exclusivamente** `task.cuts` existentes (`working`, `elapsed`, `resumeNotBefore`); **cero** cortes automáticos |
| Recurrencias | No modelado | Preserva `series.id`, `slot.nominal` y `slot.instant` |
| Modo inverso | `serialSGS(..., backward)` sobre horizonte fijo | `leveledEnd` por tarea sin mutar `constraint` (`ASAP`/`ALAP`/`MSO`/`MFO`/`SNET`/`SNLT`/`FNET`/`FNLT`) ni `plan.backward.finishBy` |
| Garantía declarada | Oráculo exacto solo en redes sintéticas pequeñas | Toda propuesta automática se etiqueta **heurística determinista** (`feasible-heuristic`), nunca como óptimo global demostrado |

### Correcciones clave detectadas durante la verificación propia

1. **Salto izquierdo en modo inverso (`engine/professional-leveling.ts`):** en lugar de retroceder minuto a minuto al detectar contención (`cursorEnd - 1`), los tramos únicos saltan directamente a `conflict.blockerStart` (y los divididos retroceden por el ancho del bloqueo para no omitir huecos válidos).
2. **Cotas de Double Justification (Valls et al., 2005):** el paso opuesto se acota a `bestPass.finish` (en avance) o `bestPass.start` (en inversa) para evitar empujar tareas al límite del horizonte de 10 años, y el paso de retorno vuelve a justificar contra la cota original (`hardStart`/`hardFinish`) en lugar de quedar atrapado en `oppPass.start`/`oppPass.finish`.
3. **Refinamiento multi-regla en redes pequeñas/medias:** cuando `leaves.length <= 300` (o si queda exceso residual), se prueban además las órdenes `lst`, `lft`, `dur-desc` (y `seed` si se indica), reduciendo la brecha frente al óptimo sin penalizar proyectos de `5.000` tareas.
4. **`DEEP_FROZEN` y `priority` (`0..100`):** se respetó la escala real de Chronos (`0..100`, no `0..1000` de MS Project) y el contrato de migración perezosa (`working-minutes/v4` exige al menos una tarea dividida; `modelVersion: 3` para `professionalPlan` sin gestión y `4` con gestión).

---

## 3. Modelo de datos y contratos

- `MinuteTask.leveledStart?: number` (ya existente) — cota inferior `startNotBefore` propuesta por nivelación directa.
- `MinuteTask.leveledEnd?: number` (nuevo, opcional) — cota superior `finishNotAfter` propuesta por nivelación inversa.
- `ProfessionalPlan.leveling?: LevelingRecord` (nuevo, opcional) — registra `runId`, `direction`, `appliedAt`, `sourceRevision` y `entries[]` con `previousLeveledStart` / `previousLeveledEnd` y motivo en español (`reason`).
- `clearLevelingCommand(plan, { forceAll? })`: retira **selectivamente** solo las cotas cuyo valor actual siga coincidiendo con `entry.boundAt`, conservando cortes manuales, restricciones y cualquier edición manual posterior.
- `classifyPlanDelta`: incluye `'leveling'` en `KNOWN_PLAN_KEYS` e invalida si cambia `plan.leveling`, `leveledStart` o `leveledEnd`.
- `PlanPatch`: incluye `leveling` en el delta estructural, estimación de bytes y `textOnlyPatch`.

---

## 4. Políticas y estados de resultado

Opciones de `LevelingPolicy`:

- `direction`: `'auto' | 'forward' | 'backward'`.
- `order`: `'priority-standard' | 'standard' | 'id-only'`.
- `withinSlackOnly`, `allowDelayFinish`, `allowAdvanceStart`, `respectPriority`.
- `protectManual`, `protectHardConstraints`, `protectedTaskIds[]`.
- `selectedResourceIds: string[] | null`.
- `window: Interval | null` (con detección explícita de `propagatedOutsideWindowIds`).
- `timeBudgetMs`, `maxAttempts`, `seed`.

Estados posibles:

- `feasible-heuristic` — factible y verificada independientemente (`verifyLeveledPlan`).
- `partial-residual` — reduce el exceso sin violar invariantes, pero conserva sobrecarga residual.
- `infeasible-under-policy` — la política impide resolver el conflicto sin relajar restricciones o plazo.
- `budget-exhausted` — se agotó presupuesto de tiempo o límite de intentos con sobrecarga pendiente.
- `no-solution-found` — no se encontró colocación factible con las reglas actuales.
- `cancelled` — búsqueda cancelada (bloqueada en `applyLevelingCommand`).

---

## 5. Resultados de verificación

### 5.1 Compilación y bundle

- `with-v2-sandbox.ps1 -Check Build`: **`typecheck` + `build:server` + `ng build --configuration production` OK**.
- Bundle inicial: **`634.76 kB`** raw (`171.31 kB` transfer), **`+1.09 kB`** frente a `f88a171` (`633.67 kB`), muy por debajo del tope de `800 kB`.
- Web Worker diferido: **`leveling-worker` (`52.05 kB` raw / `16.67 kB` transfer)**, **0 kB** en el arranque inicial.

### 5.2 Pruebas unitarias y matemáticas

- `with-v2-sandbox.ps1 -Check Unit`: **`250/250` PASS (`0` fallos, `29` suites, `sin restos temporales`)**.
- Incluye en [tests/chr205a-leveling.test.ts](../tests/chr205a-leveling.test.ts):
  - `SparseResourceProfile` frente a oráculo minuto a minuto (`reserve`, `release`, `fits`, `detectOverloads`, `totalExcessMinutes`, turnos nocturnos, `Europe/Madrid` DST, festivos, capacidad `0`, parciales y splits).
  - `analyzeMinuteLoad` en horizonte de `3.000` días × `120` recursos (`complete: true`, sin truncamiento silencioso en `300.000` min).
  - Pruebas negativas de `verifyLeveledPlan` (alteración de `cuts`, `constraint`, `assignments`, tarea protegida, tarea manual y sobrecarga residual).
  - Contraejemplo de Kolisch (`CHR-205-D exp1`: Parallel SGS = `7`, óptimo exacto = `6`, `generateLevelingProposal` = `6`).
  - `200` redes RCPSP aleatorias contrastadas contra oráculo exacto branch-and-bound: `100 %` verificadas por `verifyLeveledPlan`, `Serial + Double Justification` iguala o supera a `Parallel SGS` (`< 35/200` subóptimas tras el refinamiento multi-regla).
  - Nivelación directa e inversa, políticas (`allowDelayFinish: false`, `window`, `cancelled`, `budget-exhausted`), recurrencias + cortes existentes + economía con cambio de tarifa y PV congelado, reversión selectiva, conflicto de revisión, `PlanPatch`, MSPDI/CSV/XLSX/Informes y `registerImmutableBaseline`.

### 5.3 Rendimiento separado por fases (`docs/bench-chr205a.json`)

Medido con `node --expose-gc scripts/bench-chr205a.mjs docs/bench-chr205a.json` (oleadas paralelas de 16 tareas con contención real en los 8 escenarios, calendarios heterogéneos y, donde se indica, cortes y economía activa):

| Escenario | Tareas | Exceso antes → después | Movidas | Perfil (ms) | Generación (ms) | DJ / Multi (ms) | Verif. (ms) | Total (ms) | RSS (MiB) | Estado |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `1000-sparse-forward-r4-c60` | 1.000 | 21.582 → 0 | 772 | 2,09 | 43,60 | 47,28 | 5,02 | **122,47** | 101,9 | `feasible-heuristic` |
| `1000-dense-forward-r8-c80` | 1.000 | 30.153 → 0 | 996 | 2,61 | 34,30 | 46,30 | 5,06 | **110,09** | 137,3 | `feasible-heuristic` |
| `1000-sparse-backward-r4-c60` | 1.000 | 20.880 → 0 | 962 | 1,46 | 36,85 | 41,65 | 3,93 | **85,55** | 149,3 | `feasible-heuristic` |
| `1000-dense-backward-r20-c100` | 1.000 | 44.790 → 0 | 996 | 2,58 | 44,13 | 44,45 | 4,56 | **115,27** | 203,3 | `feasible-heuristic` |
| `5000-sparse-forward-r10-c60` | 5.000 | 108.582 → 0 | 4.996 | 9,60 | 141,72 | 398,98 | 19,67 | **663,54** | 272,6 | `feasible-heuristic` |
| `5000-dense-forward-r20-c80` | 5.000 | 164.880 → 0 | 4.995 | 8,70 | 127,06 | 152,86 | 25,76 | **323,38** | 277,1 | `feasible-heuristic` |
| `5000-sparse-backward-r20-c60` | 5.000 | 104.880 → 48.528 | 4.996 | 10,97 | 211,22 | 428,42 | 26,49 | **684,81** | 272,5 | `budget-exhausted`* |
| `5000-dense-backward-r40-c60` | 5.000 | 104.826 → 0 | 4.995 | 15,76 | 156,48 | 147,58 | 27,41 | **448,00** | 293,1 | `feasible-heuristic` |

\* `5000-sparse-backward-r20-c60` agotó el tope de pasos (`stepCap`) / intentos (`maxAttempts: 4`) manteniendo `invariantsIntact: true` y reduciendo el exceso de `104.880` a `48.528` min; no trunca ni corrompe el plan.

### 5.4 Validación real en navegador (`E2E205A` y capturas)

Ejecutada en Chromium real sin aceleración gráfica (`--disable-gpu`) con bloqueo de orígenes externos:

- Previsualización asíncrona con Web Worker, etiqueta heurística y sin mutar SQLite.
- Aplicación transaccional, persistencia SQLite tras recarga, preservación de `cuts` y `series.slots[0].nominal`.
- Reversión selectiva mediante «Quitar nivelación» (cancelar diálogo mantiene nivelación; aceptar retira solo ajustes de nivelación y conserva cortes).
- Política estricta (`Permitir retrasar fin` desmarcado) muestra estado `Inviable bajo esta política` con botón de aplicación deshabilitado.
- Protección ante conflicto concurrente `409 Conflict` (no sobrescribe edición externa).
- Nivelación inversa con calendarios heterogéneos y `1280×720` sin desbordamiento horizontal.

Capturas inspeccionadas visualmente:

- [chr205a-1366x768-leveling-preview.png](./screenshots/chr205a-1366x768-leveling-preview.png)
- [chr205a-1280x720-policies-backward.png](./screenshots/chr205a-1280x720-policies-backward.png)
- [chr205a-1366x768-partial-conflicts.png](./screenshots/chr205a-1366x768-partial-conflicts.png)

### 5.5 Regresión integral, interoperabilidad externa y secretos

- **Batería E2E completa (`12/12` PASS, `0` excepciones inesperadas):** `E2EV1`, `E2E`, `E2EPro`, `E2EManagement`, `E2EPhase4`, `E2EPhase5A`, `E2E203`, `E2E203R`, `E2E204A` (CPU 4× `5000-sparse-backward-mgmt` `handlerMs: 157 ms`), `E2E204B`, `E2E204C` y `E2E205A` (código `0`).
- **Interoperabilidad externa (`External204A`):** OK en ProjectLibre `1.9.3`, ProjectLibre `1.9.8` y MPXJ `16.12.2` sobre `10-inverse.xml` y casos `01..08`.
- **XML inverso nivelado (`12-leveled-backward.xml`):** validado contra `schema1.xsd` (`LEVELED_BACKWARD_XSD_OK`), con advertencias explícitas de `leveledEnd` y sin etiquetas XML inventadas; ProjectLibre `1.9.3` lo abrió correctamente y confirmó la pérdida esperada del tope interno `leveledEnd` al recalcular (reforzando la recomendación de conservar JSON nativo).
- **Seguridad del repositorio (`check-repository-secrets.mjs`):** `271` archivos escaneados, `0` coincidencias (`matches: []`).

---

## 6. Limitaciones pendientes y comprobaciones externas

- **Pendientes externas:** prueba física en portátil de clase (Ryzen 5 serie 5000 / 8 GB RAM), comprobación visual interactiva en ProjectLibre Desktop GUI, validación con el esquema XSD oficial completo de Microsoft Project (no redistribuible) y prueba con lector de pantalla real (NVDA/Narrator).
- **Límites algorítmicos conocidos:**
  - En redes inversas de `5.000` tareas con horizonte ajustado y alta contención dispersa (`5000-sparse-backward-r20-c60`), `maxAttempts` / `stepCap` pueden dejar exceso residual (`budget-exhausted`), informado explícitamente sin ocultar el conflicto.
  - En el verificador independiente `verifyLeveledPlan`, la recomputación exacta de `placeWithCuts` se ejecuta en modo avance; en modo inversa se verifican suma de minutos activos, dependencias, restricciones, identidad de cortes y capacidad por intervalo.
  - Los presupuestos faltantes muestran `Desconocido` en la vista previa económica en lugar de estimar importes inexistentes.

## 7. Dictamen para `CHR-205-B`

La base de `CHR-205-A` (perfil disperso, Serial SGS + Double Justification en avance e inversa, verificador independiente, Web Worker, reversión selectiva y exportaciones honestas) es **apta** para continuar con `CHR-205-B` (división automática explícitamente autorizada y contornos variables de dedicación).
