# CHR-204-P — Optimización estructural, persistencia y escalabilidad profesional

- **Rama de trabajo aislada:** `chr-204-p-escalabilidad`
- **Base obligatoria intacta:** `chr-204-a-programacion-inversa` @ `e35920f00286285011ee539979b900ec9e4d0dff`
- **Versión:** `2.0.0-dev.6` (sin cambios de esquema de planificación ni algoritmos matemáticos CPM/PERT/inverso)
- **Entorno de referencia:** portátil Windows con AMD Ryzen 5 serie 5000, 8 GB de RAM, sin GPU dedicada (`--disable-gpu`, CPU `4×` vía CDP).
- **Alcance respetado:** **no** se han implementado recurrencias (`CHR-204-B`) ni división temporal (`CHR-204-C`). **No** se ha modificado `engine/professional-scheduler.ts` ni `engine/professional-types.ts`.

---

## 1. Diagnóstico inicial y causas confirmadas frente a descartadas

| Hipótesis inicial | Estado | Evidencia reproducible |
|---|---|---|
| `localStorage` síncrono causaba `QuotaExceededError` en 5.000 tareas | **Confirmada (alta)** | En `e35920f` (`docs/bench-chr204p-before.json`), `5000-sparse-forward` (`2,09 MiB` UTF-8), `5000-sparse-backward-mgmt` (`5,27 MiB` UTF-8) y `5000-dense-backward` activaron `hasFallback: 1` (`QuotaExceededError`) al escribir tanto `DraftJournal` como `saveOfflineCache` en `localStorage`. |
| `CHR-204-A` (`textOnlyPatch`) solo evitaba el recálculo previo al guardado, pero Angular seguía recalculando `schedule` y `load` | **Confirmada (alta)** | `professional.page.ts` ejecutaba `scheduleProfessional` y `analyzeMinuteLoad` completos en cada edición de título/nota/responsable. |
| Doble validación completa cliente + servidor y respuesta `PUT` completa innecesaria | **Confirmada (media)** | `validateProjectPayload` revalidaba `professionalPlan` recién validado por `finalize()`, y `hasDangerousKeys` asignaba `Object.getOwnPropertyDescriptor` por cada clave; además `PUT` reenviaba todo el JSON (`2–5,3 MiB`) en cada confirmación. |
| `Zone.js` + detección por defecto ejecutaban CD completa por cada `pointermove` y `rAF` en el Gantt | **Confirmada (media)** | `startBarDrag`, `startSplitResize` y `startLinkDrag` actualizaban signals dentro de Angular Zone; en Node `previewDrag60Frames` tarda apenas `0,76–2,44 ms` totales (`0,01–0,04 ms/frame`). |
| `EPERM` y timeout intermitente en `launcher.test.ts` por fuga del servidor en producción | **Descartada como fuga del servidor; confirmada en el arnés de pruebas** | `server/index.ts` ya gestionaba `disconnect`, IPC `shutdown`, `SIGINT`, `SIGTERM` y `/api/shutdown` con `shutdownToken`. El problema estaba en `tests/launcher.test.ts`: Test 1 mataba el lanzador con `SIGTERM` abrupto y borraba `tmpDir` sin esperar al PID del servidor hijo ni usar `maxRetries`; Test 2 esperaba solo a `/api/health` y usaba un timeout `until` de `8 s` (`160×50 ms`) inferior a la espera de lock (`10 s`). |
| El cálculo geométrico del arrastre fuera el cuello de botella de `drag` | **Descartada** | `previewGanttDrag` × 60 frames con contexto reutilizado tarda `0,76–2,4 ms`. La latencia de `playwrightDragAvgMs` incluye mayoritariamente IPC de CDP/Playwright y `rAF` bajo ralentización CPU `4×`. |
| `savePlan` y `management-validation.ts` en `5.000` tareas inversas + gestión económica | **Cuello de botella residual documentado** | Con `5,27 MiB` de plan + gestión, `handler` baja de `521,2` a `482,4 ms` (`−7,4 %`) en CPU `4×` porque `taskTransition` + `validateProjectPayload` siguen recorriendo el objeto completo de forma síncrona. No se ha alterado para mantener intactas las garantías económicas y la compatibilidad con `CHR-204-B`. |

---

## 2. Bloques implementados (commits atómicos)

1. **Bloque A — `ff20fc4` (`engine/professional-cache.ts`, `professional.page.ts`, `tests/chr204p-cache.test.ts`, `scripts/bench-chr204p.mjs`):**
   - `classifyPlanDelta` con **lista blanca estricta** `NON_TEMPORAL_TASK_KEYS = {title, notes, owner, code, priority}`: cualquier campo futuro desconocido (como recurrencias `CHR-204-B` o divisiones `CHR-204-C`) invalida `schedule` y `load` de forma segura.
   - `refreshScheduleTitles` actualiza únicamente los textos `timing.reasons` afectados cuando solo cambia `title`.
   - Reutilización de `schedule` y `load` en los `computed` de `ProfessionalPage`.
2. **Bloque B — `eb21d74` (`engine/validation.ts`, `server/app.ts`, `api.service.ts`, `workspace.store.ts`, `professional.page.ts`, `tests/chr204p-validation-ack.test.ts`):**
   - Eliminada la asignación `Object.getOwnPropertyDescriptor` por clave en `hasDangerousKeys` (recorrido indexado).
   - `trustedPlan` opt-in **exclusivamente en cliente** tras `finalize()` (el servidor ejecuta **siempre** validación completa de todo el payload y jamás usa `trustedPlan`).
   - Protocolo `PUT /api/projects/:id` con cabecera opt-in `X-Chronos-Ack: compact` que devuelve `{ ack: true, id, revision, lineage, updatedAt }` solo cuando no hubo normalización, ni `schema`, ni `replayed`. Clientes heredados y casos normalizados reciben siempre `{ project }`. Si un ACK no coincide con `id`/`revision`/`lineage`, el cliente hace `readProject` de respaldo.
3. **Bloque C — `924e86e` + `ab1b1a2` (`src/app/services/async-drafts.ts`, `workspace.store.ts`, `api.service.ts`, `tests/chr204p-drafts.test.ts`, `scripts/check-management-e2e.mjs`, `scripts/check-phase5a-e2e.mjs`):**
   - `AsyncDraftJournal` sobre `IndexedDB` (`chronos-drafts-v3`: almacenes `drafts` y `offline_cache`), con interfaz `DraftBackend` inyectable para pruebas deterministas en Node.
   - Estado `'protecting'` hasta confirmar `tx.oncomplete` (**nunca** `'local'` antes de durabilidad real).
   - Migración automática de `chronos-draft-v2:*`, `chronos-emergency-draft-v1` y `chronos-offline-projects-v1`: la clave heredada solo se elimina **tras lectura de verificación** desde la transacción confirmada.
   - Respaldo acotado a `localStorage` solo si el JSON `<= 1.000.000` caracteres UTF-16; si falla o excede cuota, se activa `unsavedFallback` y `#download-unsaved-fallback-btn`.
   - `hasUnsavedWork()` incluye `journal.pendingWritesCount() > 0` para proteger `beforeunload` durante escrituras de borrador en vuelo (separado del `offline_cache`).
   - Correcciones detectadas por nuestras propias pruebas en `ab1b1a2`: eliminado `unhandledRejection` en `enqueue()` (`next.then(cleanup, cleanup)` en lugar de `void next.finally(...)`) y limpieza de tokens anteriores de la **misma pestaña** al confirmar un token posterior en `clear()`.
4. **Bloque D — `4071e66` (`professional.page.ts`, `professional.page.html`, `professional-settings.component.ts`):**
   - `ChangeDetectionStrategy.OnPush` en `ProfessionalPage` y `ProfessionalSettingsComponent`.
   - `startBarDrag`, `startSplitResize` y `startLinkDrag` (+ bucles `requestAnimationFrame`) ejecutados dentro de `NgZone.runOutsideAngular`, con reentrada a Angular únicamente en `pointerup`.
   - Fantasma de arrastre (`.bar-requested`, `.bar-ghost`, `.drag-tip`) actualizado directamente en el DOM copiando el atributo `_ngcontent-*` de encapsulación para conservar estilos, accesibilidad y mensajes idénticos.
5. **Bloque E — `46684b8` (`tests/launcher.test.ts`):**
   - Helper `stopLauncherAndServer` con cierre limpio vía `stopChronosInstance({ runtimeFile })`, espera de `/api/health` detenido y de finalización real del PID del servidor hijo (`livePid === false`), `maxRetries: 30, retryDelay: 100` en `fs.rmSync`, y `until` ampliado de `8 s` a `18 s` en Test 2.
6. **Investigación histórica CHR-204-UX:**
   - Se conservó internamente un prototipo experimental con datos sintéticos, ajeno al motor real CHR-204-A. No se distribuye con esta selección de fuentes.

---

## 3. Comparativa reproducible antes (`e35920f`) frente a después (`46684b8`)

Fuente: [`docs/bench-chr204p-before.json`](./bench-chr204p-before.json) y [`docs/bench-chr204p-after.json`](./bench-chr204p-after.json) ejecutados con `node scripts/bench-chr204p.mjs` en Chromium headless `159.0.8154.113` (`--disable-gpu`, mediana de 3 ediciones en navegador y 5 repeticiones en Node).

### 3.1 Navegador (CPU `1×` y `4×`)

| Escenario | CPU | `hasFallback` (`QuotaExceeded`) | `handler` (ms) | `twoFrames` (ms) | `persistence` (ms) | LongTask máx. edición (ms) | `playwrightDragAvg` (ms/mov) |
|---|---:|:---:|---:|---:|---:|---:|---:|
| `1000-dense-backward-mgmt` | `1×` | `0 → 0` | `37,9 → 38,6` (`+1,8 %`) | `146,9 → 70,8` (`−51,8 %`) | `186,2 → 181,3` (`−2,6 %`) | `106 → 0` (`−100,0 %`) | `16,83 → 18,05` |
| `1000-dense-backward-mgmt` | `4×` | `0 → 0` | `166,5 → 173,7` (`+4,3 %`) | `774,1 → 301,4` (`−61,1 %`) | `924,1 → 414,2` (`−55,2 %`) | `626 → 182` (`−70,9 %`) | `42,92 → 22,24` |
| `5000-sparse-forward` | `1×` | `0 → 0` | `62,8 → 43,6` (`−30,6 %`) | `187,2 → 78,9` (`−57,9 %`) | `294,5 → 195,2` (`−33,7 %`) | `127 → 0` (`−100,0 %`) | `24,40 → 21,27` |
| `5000-sparse-forward` | `4×` | **`1 → 0`** | `246,2 → 198,9` (`−19,2 %`) | `1026,5 → 351,8` (`−65,7 %`) | `1334,2 → 544,9` (`−59,2 %`) | `812 → 202` (`−75,1 %`) | `86,56 → 92,26` |
| `5000-sparse-backward-mgmt` | `1×` | **`1 → 0`** | `120,3 → 104,1` (`−13,5 %`) | `308,5 → 231,7` (`−24,9 %`) | `522,4 → 486,3` (`−6,9 %`) | `189 → 106` (`−43,9 %`) | `18,21 → 20,58` |
| `5000-sparse-backward-mgmt` | `4×` | `0 → 0` | `521,2 → 482,4` (`−7,4 %`) | `1687,4 → 751,4` (`−55,5 %`) | `2004,8 → 1123,2` (`−44,0 %`) | `1207 → 488` (`−59,6 %`) | `99,87 → 74,04` |
| `5000-dense-backward` | `1×` | **`1 → 0`** | `109,4 → 77,9` (`−28,8 %`) | `288,3 → 132,9` (`−53,9 %`) | `450,1 → 317,7` (`−29,4 %`) | `207 → 92` (`−55,6 %`) | `16,59 → 20,43` |
| `5000-dense-backward` | `4×` | `0 → 0` | `473,3 → 357,4` (`−24,5 %`) | `1549,3 → 599,2` (`−61,3 %`) | `1965,3 → 790,8` (`−59,8 %`) | `1214 → 363` (`−70,1 %`) | `110,13 → 97,33` |

> **Nota metodológica sobre `syntheticDrag20` y `Escape` en `bench-chr204p.mjs`:**
> En el banco, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))` no alcanza `(keydown)="onGridKeydown($event)"` de `.gantt-grid`, por lo que el `pointerup` sintético posterior dispara un movimiento real de `t0` (de ahí `longTasks: [108, 102]` en `1000-dense-backward-mgmt 4×`, `[59, 66]` en `5000-dense-backward 1×` y `saveState: "saving"` al final de `5000-sparse-forward 1×`). Se conservó el script idéntico para comparación justa antes/después; únicamente se ajustó el selector de la última fila a `[data-task-id="tN"] .inline-title` tras detectar que `.last()` podía resolver una fila previa durante el scroll virtual con `OnPush`. El despacho sintético de 20 `pointermove` en página es `0,1–0,8 ms`.

### 3.2 Node (`validateProjectPayload`, siempre completa)

| Escenario | Payload (MiB UTF-8) | `validateProjectPayload` antes → después (ms) | `scheduleProfessional` antes → después (ms) |
|---|---:|---:|---:|
| `1000-sparse-forward` | `0,42` | `2,87 → 2,49` (`−13,2 %`) | `14,63 → 14,64` |
| `1000-dense-forward` | `0,79` | `5,69 → 4,27` (`−25,0 %`) | `14,44 → 13,85` |
| `1000-sparse-backward-mgmt` | `1,05` | `7,44 → 7,08` (`−4,8 %`) | `57,85 → 58,16` |
| `1000-dense-backward-mgmt` | `1,80` | `11,23 → 9,31` (`−17,1 %`) | `60,90 → 60,82` |
| `5000-sparse-forward` | `2,09` | `11,79 → 9,84` (`−16,5 %`) | `58,37 → 56,34` |
| `5000-dense-forward` | `4,02` | `22,88 → 19,24` (`−15,9 %`) | `59,79 → 59,15` |
| `5000-sparse-backward-mgmt` | `5,27` | `31,02 → 25,39` (`−18,1 %`) | `87,59 → 79,53` |
| `5000-dense-backward-mgmt` | `9,14` | `52,65 → 47,04` (`−10,7 %`) | `93,94 → 88,74` |

*(Los tiempos de `scheduleProfessional` son prácticamente idénticos porque el motor matemático no se ha modificado.)*

---

## 4. Verificación integral ejecutada

- **Build de producción (`typecheck` + `build:server` + `build:web` + `build-manifest`):** **OK**
  - Bundle inicial: **`617,72 kB`** (`166,14 kB` transferencia, `< 800 kB`; +10,29 kB respecto a `e35920f` `607,43 kB`).
  - Chunk diferido `professional-page`: **`190,87 kB`** (`42,41 kB` transferencia).
- **Pruebas unitarias (`with-v2-sandbox.ps1 -Check Unit`):** **`206 / 206` aprobadas en 3 ejecuciones consecutivas** (198 base + 8 nuevas de `CHR-204-P`: caché, validación/ACK compacto, borradores asíncronos/migración/cuota/carreras), sin fallos, sin `unhandledRejection`, sin `EPERM` en `launcher.test.ts` y sin restos temporales.
- **Suites E2E en navegador (`--disable-gpu`, Chrome `159.0.8154.113`):** **9 / 9 suites (`56 / 56` flujos) aprobadas, `0` excepciones:**
  - `E2EV1` (`7`), `E2E` (`6`), `E2EPro` (`4`), `E2EManagement` (`5` — verifica borrador en IndexedDB `chronos-drafts-v3` y `0` claves en `localStorage`), `E2EPhase4` (`4`), `E2EPhase5A` (`5` — simula `QuotaExceededError` en **IndexedDB + `localStorage`** y verifica `#download-unsaved-fallback-btn`), `E2E203` (`10`), `E2E203R` (`10`), `E2E204A` (`5` — `5000-sparse` CPU `4×` `twoFramesMs: 171,7 ms`, `5000-dense` CPU `4×` `twoFramesMs: 273,0 ms`).
- **Seguridad (`scripts/check-repository-secrets.mjs`):** `scanned: 229, candidates: 269, matches: []` (`0` secretos).
- **Paquete externo congelado:** `Chronos-2.0.0-dev.6-win-x64-B.zip` intacto (`36.947.254` bytes, `2026-12-06T16:28:28Z`).

---

## 5. Superficie de integración con `CHR-204-B` (recurrencias)

- **Archivos NO tocados (riesgo cero de conflicto):** `engine/professional-types.ts`, `engine/professional-scheduler.ts`, `engine/professional-commands.ts`, `engine/professional-validation.ts`, `engine/professional-resources.ts`, `engine/management-*`, `engine/mspdi.ts`.
- **Compatibilidad automática de caché:** cualquier nuevo campo de tarea añadido por `CHR-204-B` (o `CHR-204-C`) queda fuera de `NON_TEMPORAL_TASK_KEYS` en `engine/professional-cache.ts`, por lo que provocará invalidación segura automática hasta que se clasifique explícitamente.
- **Superficie con posible conflicto de fusión:** `src/app/pages/professional.page.ts`, `src/app/pages/professional.page.html` y `src/app/services/workspace.store.ts` (y `server/app.ts` si añade rutas o headers propios).

---

## 6. Riesgos residuales y verificaciones externas pendientes

1. **No se certifica `< 50 ms` en `handler`** para `5.000` tareas con programación inversa + gestión económica bajo CPU `4×` (`482,4 ms` actuales, dominados por `taskTransition` + `validateProjectPayload`).
2. **Consumo de memoria en Chromium headless (`E2EPhase5A`):** `browserWorkingSetMiB: 977 MiB` / `browserPeakWorkingSetMiB: 1.134 MiB` (incluye rasterización PDF/impresión en la misma sesión; **no** se certifica pico inferior a `1 GiB` sin prueba física en portátil de `8 GB`).
3. **Verificaciones externas aún pendientes:**
   - Prueba física en el portátil objetivo (AMD Ryzen 5 serie 5000, 8 GB RAM, Windows).
   - Validación real en GUI de **ProjectLibre Desktop**.
   - Validación contra el esquema oficial **`.xsd` MSPDI** de Microsoft.
   - Revisión manual con lector de pantalla (Narrator / NVDA).
