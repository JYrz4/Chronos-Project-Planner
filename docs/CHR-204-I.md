# CHR-204-I (+ CHR-204-V) — Integración profesional de recurrencias, programación inversa y escalabilidad

- **Rama integrada:** `chr-204-integracion-temporal`
- **Base común intacta:** `chr-204-a-programacion-inversa` @ `e35920f00286285011ee539979b900ec9e4d0dff`
- **Padre 1 (recurrencias):** `chr-204-b-recurrencias` @ `4e8680ed96028ec931599459f5007c3f7f6a8beb`
- **Padre 2 (escalabilidad):** `chr-204-p-escalabilidad` @ `c226a4825f346da5328ca8ab057ce5a4285e7389`
- **Estrategia Git:** merge commit real (`--no-ff`) conservando intactas ambas historias y sin modificar ninguna rama original.
- **Versión:** `2.0.0-dev.6` (sin implementación de segmentos `CHR-204-C`).

---

## 1. Conflictos textuales y semánticos resueltos

| Tipo | Archivo | Conflicto / hallazgo | Resolución adoptada |
|---|---|---|---|
| **Textual** | `src/app/pages/professional.page.ts` | Cabecera de imports (`RecurrenceComponent`/`seriesIndex`/`isSeriesException` de B frente a `classifyPlanDelta`/`refreshScheduleTitles` de P). | Se conservaron **ambas** importaciones. |
| **Auto-merge verificado** | `src/app/pages/professional.page.html` | Plantilla con controles de recurrencia (B) y eliminación del bloque duplicado `bar-ghost` (P). | Verificado visualmente (`grid-1366.png`, `protected.png`, `chr203r-1366x768-confirmacion-mso.png`) y funcionalmente (`E2E204B` + `E2E203R`). |
| **Semántico** | `engine/professional-cache.ts` | `classifyPlanDelta` no comparaba `plan.series` ni claves superiores desconocidas (`V-204-01`). | Se añadió comparación explícita de `prev.series !== next.series` y de cualquier clave superior fuera de `KNOWN_PLAN_KEYS`. |
| **Semántico** | `engine/professional-cache.ts` | `refreshScheduleTitles` usaba `replaceAll`, corrompiendo títulos solapados (`V-204-02`). | Sustituido por coincidencia exacta `${edge.type} con ${oldTitle}` por arista entrante. |
| **Semántico** | `src/app/pages/professional.page.ts` | `OnPush` + `NgZone.runOutsideAngular` coexistiendo con `RecurrenceComponent` y `gotoSeries()`. | Confirmado que `recurrenceOpen`, `recurrenceIndex` y `seriesCounts` son Signals/computeds; `RecurrenceComponent` conserva CD por defecto y sus eventos marcan dirty al padre. |

---

## 2. Resultados de la auditoría adversarial CHR-204-V y correcciones aplicadas

Scripts reproducibles ejecutados de forma aislada sobre `c226a48` (antes del merge) y re-ejecutados tras las correcciones en `chr-204-integracion-temporal`:

| ID | Gravedad | Área / Archivo | Causa reproducida | Consecuencia | Corrección | Estado | Bloquea |
|---|---|---|---|---|---|---|---|
| `V-204-01` | **Alta** | `engine/professional-cache.ts` (`classifyPlanDelta`) | Omitía `plan.series` y claves superiores desconocidas. | Posible caché obsoleta al cambiar reglas/slots/estado de una serie `v3` o campos futuros. | Comparación de `series` + lista blanca `KNOWN_PLAN_KEYS`. | **Corregido + regresión** | Bloqueaba `CHR-204-I` / `C` |
| `V-204-02` | **Alta** | `engine/professional-cache.ts` (`refreshScheduleTitles`) | `replaceAll(oldTitle, newTitle)` sobre el texto completo de `reasons`. | Renombrar `«API»` → `«Backend»` corrompía `«FS con API Gateway»` a `«FS con Backend Gateway»`. | Coincidencia exacta `${edge.type} con ${oldTitle}`. | **Corregido + regresión** | Publicación estable |
| `V-204-03` | **Media-alta** | `src/app/services/async-drafts.ts` (`performMigration`) | `if (!existingCache)` trataba `[]` en IndexedDB como truthy y borraba `chronos-offline-projects-v1`. | Pérdida de caché offline heredada si IDB contenía `[]` o un subconjunto disjunto. | Migración/fusión por `id` verificando lectura antes de borrar la clave heredada. | **Corregido + regresión** | Bloqueaba `CHR-204-C` |
| `V-204-04` | **Alta** | `src/app/services/async-drafts.ts` (`advance`) | Comparaba solo `revision`, no `lineage`. | Un guardado retrasado de `lin-old` podía pisar `lin-new` en un borrador posterior tras restaurar. | Comprobación estricta de `revision` **y** `lineage`. | **Corregido + regresión** | Bloqueaba `CHR-204-C` |
| `V-204-05` | **Media** | `src/app/services/async-drafts.ts` (`IndexedDbDraftBackend.open`) | Sin manejador `db.onclose`. | Tras cierre/evicción en segundo plano, `dbPromise` quedaba obsoleta. | `db.onclose = () => { this.dbPromise = null; }`. | **Corregido** | Publicación estable |
| `V-204-06` | **Media** | `server/app.ts` + `src/app/services/api.service.ts` | El ACK compacto solo comprobaba `professionalPlan === next.professionalPlan`; el cliente no validaba `updatedAt`, `lineage` no vacío ni `revision === prev + 1`. | Divergencia silenciosa si el servidor normalizaba campos exteriores o devolvía ACK incoherente. | Comparación exacta de todos los campos exteriores en servidor y validación estricta en cliente (respaldo `readProject`). | **Corregido + regresión** | Publicación estable |
| `V-204-07` | **Media** | `engine/validation.ts` + `engine/professional-commands.ts` | `trustedPlan` dependía únicamente de igualdad de referencia (`===`). | Una mutación en sitio tras `finalize()` omitía validación cliente (el servidor siempre rechazaba). | `registerTrustedPlan()` con `WeakSet` **de un solo uso** y `Object.freeze` sobre `plan`, `tasks` y cada tarea. | **Corregido + regresión** | Publicación estable |
| `V-204-08` | **Alta (UX)** | `src/app/pages/professional.page.ts` (`startBarDrag`/`Split`/`Link`) | Faltaban listeners `pointercancel`, `window.blur` y `window.keydown` (`Escape`) durante el gesto. | `pointercancel` + `blur` dejaban `.bar-ghost` montado y `autoScrollRaf` activo indefinidamente. | Añadidos `pointercancel`, `blur` y `keydown` en fase captura solo mientras el gesto está activo; retirados en `activeCleanup`. | **Corregido + verificado** | Publicación estable |
| `V-204-09` | **Baja (rendimiento)** | `validateManagement` / `IDB` `structuredClone` | Perfilado en Node (`5000-sparse-backward-mgmt`, `5,27 MiB`): `taskTransition` tarda `0,06 ms`, `createPlanPatch` `1,24 ms`, `updateTaskCommand` `4,05 ms`, `JSON.stringify` `8,72 ms`, `validateProjectPayload` (con `management`) `24,44–28,09 ms`, `structuredClone` `39,70 ms`. | Explica el manejador de `499,4 ms` en CPU `4×`; no afecta exactitud ni recuperación. | Documentado para optimización incremental futura (p. ej. validación diferencial de `management` y evitar clonado redundante). | **Documentado** | No bloquea |

**Nota sobre sonda `1c-pending-and-abort`:** `probe-core.mjs` marcó `quotaExceeded: true` porque el propio test activó `ls.failWrites = true` lanzando `QuotaExceededError` en el respaldo `localStorage` (comportamiento correcto cuando ambos almacenes fallan). **Verificación final tras correcciones:** `probe-browser-and-profile.mjs` → `6/6 PASS, defectsFound: 0`; `probe-launcher-win.mjs` → `4/4` ciclos limpios (`graceful-stop`, `abrupt-launcher-kill` con cierre por IPC `disconnect`, `restart-after-abrupt-kill`, `cleanup`). Los scripts reutilizables quedan aislados fuera del repositorio en la carpeta de evidencia `chr204-v/`.

---

## 3. Matriz de compatibilidad `working-minutes/v3`

| Consumidor | Soporte `v3` | Evidencia |
|---|---|---|
| `engine/professional-validation.ts` | Sí (`series`, `revisions`, `slots`, `fold`, `backward` opcional) | `tests/chr204b.test.ts` + `chr204i-integration.test.ts` |
| `engine/professional-commands.ts` (`directionCommand`) | Sí (conserva `v3` si `plan.series` existe) | `E2E204B` + `E2E204A` |
| `engine/professional-history-stack.ts` | Sí (`series` en `PlanPatch`; `textOnlyPatch` devuelve `false` si cambia `series`) | `E2E204B` |
| `engine/management-validation.ts` (`taskTransition`) | Sí (protección de identidades, enlaces, gestión y líneas base) | `tests/chr204b.test.ts` + `protected.png` |
| `engine/professional-cache.ts` | Sí (`series` + `KNOWN_PLAN_KEYS`) | `tests/chr204i-integration.test.ts` |
| `server/db.ts` + `server/app.ts` (`PUT` + ACK compacto) | Sí (igualdad exacta verificada contra `db.getProject()`) | `tests/chr204i-integration.test.ts` |
| `src/app/services/async-drafts.ts` (`drafts` + `offline_cache`) | Sí (conserva `series`, `revisions`, `slots`, `backward`, `management`, `baselines`) | `tests/chr204i-integration.test.ts` + `E2EManagement` |
| `engine/mspdi.ts` | Exporta hojas activas con `MSO` efectivo y **aviso explícito de pérdida de semántica de serie** | `tests/chr204i-integration.test.ts` + `External204A` |
| JSON nativo / copias / restauración | Conservación íntegra de `v3` y convivencia con `v1` y `v2` sin migración forzada | `E2E204B` + `tests/chr204i-integration.test.ts` |

---

## 4. Validación completa ejecutada

- **Build de producción (`typecheck` + `build:server` + `build:web` + `build-manifest`):** **OK**
  - Bundle inicial: **`628,43 kB`** (`169,43 kB` transferencia, margen de `171,57 kB` bajo `800 kB`).
  - Chunk diferido `professional-page`: **`226,05 kB`** (`50,72 kB` transferencia).
- **Suite unitaria (`with-v2-sandbox.ps1 -Check Unit`):** **`225 / 225` aprobadas (`23` suites, `0` fallos, `25,7 s`, sin restos):**
  - `198` (`CHR-204-A`, incluido oráculo temporal de **2.400 redes**) + `15` (`CHR-204-B`, incluidos **2.160 patrones mensuales** y **80 revisiones de identidad**) + `8` (`CHR-204-P`) + `4` (`CHR-204-I`/`CHR-204-V`).
  - Incluye escenario combinado `v3` + programación inversa + 2 series (diaria y semanal) + cancelación + excepciones + calendarios heterogéneos + tarifas temporales + `FS`/`SS`/`FF`/`SF` + hito + manual + presupuesto/coste/avance/línea base + ACK compacto + borrador IDB + aviso MSPDI + JSON round-trip.
- **Suites E2E en navegador (Chrome `159.0.8154.113`, `--disable-gpu`):** **10 / 10 suites (`61 / 61` flujos), `0` excepciones:**
  - `E2EV1` (`7`), `E2E` (`6`), `E2EPro` (`4`), `E2EManagement` (`5`), `E2EPhase4` (`4`), `E2EPhase5A` (`5`), `E2E203` (`10`), `E2E203R` (`10`, arrastre 20 mov. en `5.000` tareas CPU `4×`: **`1.200,98 ms` = `60,05 ms/mov`**), `E2E204A` (`5`), `E2E204B` (`5`: vista virtualizada `12` → `154 ms` / `13` filas, `1.000` → `171 ms` / `30` filas, `3.000` → `233 ms` / `30` filas).
- **Validación externa (`External204A` sobre `Chronos-MSPDI-lab`):**
  - **`MPXJ XSD OK 12`** (incluidos `10-inverse.xml` y `11-series.xml`).
  - **ProjectLibre `1.9.3`:** OK (`01`–`08` EUR/JPY/KWD + `10-inverse` + `11-series`).
  - **ProjectLibre `1.9.8`:** OK (`01`–`08` EUR/JPY/KWD + `10-inverse` + `11-series`).
  - **MPXJ `16.12.2`:** OK (`01`–`08` EUR/JPY/KWD + `10-inverse` + `11-series`).
- **Escaneo de secretos:** `scripts/check-repository-secrets.mjs` ejecutado con `0` coincidencias (resultado final tras commit en resumen).

---

## 5. Rendimiento reproducible (banco corregido con `Escape` sobre `.plan-grid`)

### 5.1 Escala `1.000` / `5.000` tareas ([`bench-chr204i.json`](./bench-chr204i.json))

*Metodología corregida:* `Escape` se enfoca y despacha sobre `.plan-grid` con aserción explícita `revAfterPwDrag === revBeforePwDrag` y `ghostLeft === 0` en todos los escenarios.

| Escenario | CPU | `hasFallback` | `open` (ms) | `handler` (ms) | `twoFrames` (ms) | `persistence` (ms) | LongTask máx. | `pwDragAvg` (ms/mov) |
|---|---:|:---:|---:|---:|---:|---:|---:|---:|
| `1000-dense-backward-mgmt` | `1×` | `0` | `266,67` | `38,9` | `66,3` | `159,1` | `0` | `17,68` |
| `1000-dense-backward-mgmt` | `4×` | `0` | `1407,79` | `186,8` | `314,9` | `454,3` | `194` | `21,52` |
| `5000-sparse-forward` | `1×` | `0` | `357,21` | `48,8` | `82,5` | `199,1` | `52` | `17,29` |
| `5000-sparse-forward` | `4×` | `0` | `1426,13` | `214,5` | `370,2` | `558,9` | `222` | `24,62` |
| `5000-sparse-backward-mgmt` | `1×` | `0` | `584,36` | `114,4` | `184,1` | `476,0` | `115` | `17,29` |
| `5000-sparse-backward-mgmt` | `4×` | `0` | `2065,30` | `499,4` | `768,4` | `1131,8` | `530` | `24,61` |
| `5000-dense-backward` | `1×` | `0` | `671,78` | `87,4` | `142,6` | `302,0` | `89` | `16,70` |
| `5000-dense-backward` | `4×` | `0` | `2435,86` | `379,6` | `609,7` | `838,0` | `405` | `21,97` |

*(Al cancelar correctamente `Escape` sobre `.plan-grid`, el arrastre en `5.000` tareas CPU `4×` queda en **`21,97–24,62 ms/mov`** frente a `74–110 ms/mov` en las mediciones anteriores sin cancelación efectiva; `dispatch` sintético en página es `0,0–1,0 ms`.)*

### 5.2 Series recurrentes (`Bench204B`, ms en Node)

| Ocurrencias | Expandir | Propuesta | Validar | Planificar | SQLite | RSS Node MiB |
|---:|---:|---:|---:|---:|---:|---:|
| `12` | `0,87` | `7,83` | `0,64` | `0,67` | `0,67` | `50,1` |
| `1.000` | `15,96` | `70,46` | `18,02` | `19,73` | `2,94` | `77,1` |
| `3.000` | `44,88` | `196,77` | `52,65` | `62,81` | `26,19` | `141,4` |

---

## 6. Contratos obligatorios para `CHR-204-C` (división temporal / segmentos)

*Esta integración **no** implementa segmentos.* `CHR-204-C` deberá respetar:

1. **Identidad de tarea y ocurrencia:** los tramos de ejecución (`segments`) cuelgan del **mismo ID permanente de hoja** (incluyendo hojas activas de una serie `TaskSeries`). Dividir o reanudar no crea ni borra IDs de tarea, ni regenera fechas nominales (`slot.nominal`).
2. **Tramos y monotonía:** cada segmento es un intervalo semiabierto `[start, end)` ordenado, disjunto, estrictamente creciente y de duración laborable positiva. El total de minutos efectivos de los segmentos debe coincidir exactamente con la duración requerida (o trabajo equivalente). Las pausas explícitas de negocio deben distinguirse de huecos no laborables de calendario.
3. **Colocación directa e inversa:** en `forward` se consumen segmentos respetando `ASAP`/`SNET`/`MSO` y dependencias; en `backward` se colocan desde el límite tardío manteniendo el último fin de tramo en el objetivo y conservando residuos de pausa explícitos sin solapamientos.
4. **Historial y atomicidad:** añadir `segments` a los parches delta (`PlanPatch`) como unidad lógica reversible (`Ctrl+Z`/`Ctrl+Y`). No mutar objetos devueltos por `finalize()` (congelados por `registerTrustedPlan`).
5. **Invalidación y caché:** cualquier cambio de `segments` queda automáticamente fuera de `NON_TEMPORAL_TASK_KEYS` en `engine/professional-cache.ts` e invalidará `schedule` y `load` de forma segura hasta definirse optimizaciones explícitas.
6. **Persistencia, ACK y borradores:** mantener validación completa en servidor, `taskTransition` (protegiendo referencias históricas/económicas) y guardado íntegro en `AsyncDraftJournal` (`IndexedDB`) y JSON nativo.
7. **Recursos y gestión económica:** la carga por intervalos y la nivelación solo contabilizan minutos dentro de los segmentos activos (capacidad liberada durante pausas explícitas). Presupuestos, gastos, abonos, compromisos y líneas base permanecen vinculados al ID de hoja, sin duplicar costes por tramo.
8. **Interoperabilidad MSPDI:** documentar explícitamente cualquier pérdida si los tramos/pausas no se representan fielmente en versiones de ProjectLibre o MPXJ (no emitir pérdidas silenciosas).

---

## 7. Limitaciones, pendientes externos y dictamen

- **No se certifica `< 50 ms` en `handler`** para `5.000` tareas inversas con gestión económica en CPU `4×` (`499,4 ms` actuales; véase `V-204-09`).
- **Memoria en Chromium headless (`E2EPhase5A`):** `browserWorkingSetMiB: 1.024 MiB` / `browserPeakWorkingSetMiB: 1.183 MiB` (incluye rasterización PDF/impresión en la misma sesión; no se certifica `< 1 GiB` sin prueba física).
- **Pendientes externos:** prueba física en portátil Windows (AMD Ryzen 5 serie 5000, 8 GB RAM), comprobación interactiva en GUI de ProjectLibre Desktop, esquema `.xsd` oficial completo de Microsoft y revisión manual con lector de pantalla (Narrator / NVDA).

**Dictamen:** **`chr-204-integracion-temporal` APTO** como base común integrada y verificada para iniciar **`CHR-204-C`** (división temporal) de forma segura.
