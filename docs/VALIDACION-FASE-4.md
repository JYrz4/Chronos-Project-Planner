# Validación y Rendimiento — Chronos `2.0.0-dev.4` (Fase 4)

## 1. Resumen ejecutivo de verificación

| Comprobación | Resultado | Alcance |
|---|---|---|
| `npm run typecheck` + `npm run build` | **Correcto (código 0)** | `tsconfig.app.json`, `tsconfig.server.json`, producción Angular (`823,97 kB` inicial; `/reports` diferido) |
| Suite unitaria completa (`with-v2-sandbox.ps1 -Check Unit`) | **126 / 126 superadas** (10 suites, 0 fallos, 0 omitidas) | 112 pruebas heredadas + 14 pruebas nuevas de Fase 4 (casos A–G, XLSX, CSV, 17 informes, 7 visuales, PDF A4/A3/Carta, rendimiento 300 tareas) |
| Verificación independiente Python de `.xlsx` | **Correcta** | `zipfile` + `xml.etree.ElementTree` sobre el `.xlsx` exportado y descargado: XML válido, 0 fórmulas `<f>`, 0 macros VBA |
| `E2EV1` (Chrome `158.0.8127.89` aislado) | **7 / 7 recorridos**, 0 excepciones | Regresión completa v1.2/v1.3 (tabla, Gantt, borradores, conflictos, EDT, PDF/XLSX) |
| `E2E` (Fase 1, Chrome aislado) | **6 / 6 grupos**, 0 excepciones | Importación XLSX/Word, atomicidad, conflictos `409`, 1.000 y 5.000 tareas |
| `E2EPro` (Fase 2, Chrome aislado) | **4 / 4 grupos**, 0 excepciones | Planificación por minutos, nivelación, conversión voluntaria y escala hasta 5.000 tareas |
| `E2EManagement` (Fase 3, Chrome aislado) | **5 / 5 grupos**, 0 excepciones | Presupuestos, líneas base económicas, EVM, riesgos, incidencias, escenarios, recuperación y 5.000 tareas |
| `E2EPhase4` (Fase 4, Chrome aislado) | **4 / 4 bloques**, 0 excepciones | MSPDI revisión/cancelación/importación/`409`, descarga y validación XML/XLSX/CSV/HTML/PDF, 14 pág. Gantt + Curvas + Informe, compatibilidad legacy v1/v2 |
| Escaneo de secretos (`node scripts/check-repository-secrets.mjs`) | Verificado antes del commit | Cero credenciales, bases de datos personales ni binarios externos |

> [!NOTE]
> **Limitación sobre las 3 pruebas de migración SQLite dentro del sandbox de terminal Windows:**
> En el entorno restringido de terminal, `CreateHardLink` (`fs.linkSync` en `server/storage.ts:143`) devuelve `EPERM` al publicar la base migrada sin sobrescribir. Las pruebas de migración (`tabular-and-lifecycle.test.ts`, `v12-storage.test.ts` y `v13-storage.test.ts`) se ejecutaron con `scripts/with-v2-sandbox.ps1 -Check Unit` fuera de dicha restricción manteniendo intactas todas las rutas aisladas del sandbox, logrando **126/126** sin debilitar las garantías atómicas de `server/storage.ts`.

---

## 2. Validación de casos sintéticos de referencia (A–G)

Implementados y verificados en [`tests/phase4-mspdi.test.ts`](../tests/phase4-mspdi.test.ts) y [`tests/phase4-exports-reports.test.ts`](../tests/phase4-exports-reports.test.ts):

- **Fixture [`mspdi-fase4.xml`](../tests/fixtures/mspdi-fase4.xml):** importación con confirmación obligatoria de zona horaria (`Europe/Madrid`), validación de 3 tareas (1 resumen, 1 tarea y 1 hito), dependencia por `PredecessorUID=20` y fin `2026-11-03T17:00`, estable en exportación/reimportación sin mutar el proyecto.
- **Caso A:** 3 tareas consecutivas (`2`, `3`, `1` días) + hito final de duración `0` → fin exacto `2026-11-09T17:00`, preservado en XML MSPDI y JSON.
- **Caso B:** jornada partida `08:00–12:00` y `13:00–17:00`; tarea de `6 h` iniciada a las `10:00` finaliza exactamente a las `17:00` del mismo día (con caracteres `ñ` y tildes intactos).
- **Caso C:** dependencias `FS (+120 min laborable)`, `SS (-60 min adelanto)`, `FF (+60 min transcurrido)` y `SF (+120 min laborable)` → emisión en décimas de minuto (`LinkLag`) y `LagFormat` 7/8 preservados exactamente en ida y vuelta.
- **Caso D:** recursos parciales (`50 %`), materiales (`kg`/`m`) y los tres tipos de tarea (`fixed-duration`, `fixed-work`, `fixed-units`).
- **Caso E:** EVM con `BAC = 10.000`, `PV = 5.000`, `EV = 4.000`, `AC = 5.500` → `SV = -1.000`, `CV = -1.500`, `SPI = 0,8`, `CPI ≈ 0,7273`, `EAC = 13.750` consistentes entre motor, informes, XLSX, CSV y ronda XML; indicadores indeterminados de tareas sin cálculo quedan en `null`/vacío sin inventar ceros.
- **Caso F:** datos propios de Chronos (escenario simulado, riesgos, incidencias, entregables, checklists, cartera) conservados al 100 % en `.json` y notificados explícitamente como no representables antes de exportar `.xml`.
- **Caso G:** rechazo determinista de XML mal formado, `<!DOCTYPE>`, `<!ENTITY>` / XXE, `<?xml-stylesheet` (XSLT), `PredecessorUID` inexistente, `UID` duplicado, fecha inexistente, ciclos de dependencias, profundidad > 64, tamaño > 8 MiB y archivos binarios `.mpp`/`.pod`.

---

## 3. Inspección visual de PDFs generados y hallazgos corregidos

Durante la ejecución de `scripts/check-phase4-e2e.mjs` en Chrome aislado (`158.0.8127.89`), se extrajeron y renderizaron a PNG **todas las páginas** de los tres PDFs exportados desde la interfaz (`/reports`):

1. **`gantt-multipagina.pdf` (escala 150 %, A4 horizontal):** **14 páginas** (`MediaBox [0 0 842 595]`).
2. **`curvas-economicas.pdf` (A4 horizontal):** **1 página** (`MediaBox [0 0 842 595]`).
3. **`informe-report.pdf` (A4 horizontal):** **1 página** (`MediaBox [0 0 842 595]`).

**Defectos detectados en la primera inspección visual y ya corregidos y reverificados:**
- En la primera corrida, las etiquetas de escala horaria en `renderProfessionalGanttSvg` se solapaban y el límite de `260` ticks truncaba la décima tarea (`1.10`) al final de las 11 jornadas; se amplió el límite a `1.000` ticks, se espaciaron las marcas horarias cada 3 horas con banda de fecha superior repetida y se acortó el título de la esquina congelada para no cortarse entre páginas.
- En `/importar`, al leer un XML MSPDI sin documentos tabulares, la asignación final del nombre vaciaba `Nombre del proyecto resultante`; se corrigió para conservar el nombre extraído del XML (`Montaje sintético`).
- En `renderEconomicCurvesSvg`, cuando todos los registros reales estaban fechados en `statusAt`, el muestreo por intervalos no incluía explícitamente `statusAt` y dejaba sin trazar las líneas `EV` y `AC`; se añadió el punto exacto `statusAt` y marcadores visibles trazando las tres series (`PV`, `EV` y `AC`), además de mostrar `—` cuando `EV` o `AC` no están definidos.

Tras las correcciones se inspeccionaron visualmente las 16 páginas PDF regeneradas (`pdf-gantt-p1` a `p14`, `pdf-curvas-p1` y `pdf-informe-p1`) junto con las vistas de `/importar`, `/reports` e HTML imprimible, confirmando legibilidad completa, cabeceras/columnas repetidas, ausencia de solapes y cero páginas en blanco.

---

## 4. Rendimiento medido en este equipo (`Node v24.16.0` y Chrome `158.0.8127.89`)

> [!IMPORTANT]
> **Nota metodológica corregida (Fase 5A · hallazgo H07):**
> En la versión original de este documento (`2.0.0-dev.4`), las cifras de la tabla siguiente se etiquetaron bajo `CPU 4× en E2EPhase4`. La limitación de CDP (`Emulation.setCPUThrottlingRate`) afecta únicamente al proceso *renderer* de Chrome, no al proceso `Node.js` donde se midieron los exportadores de la tabla. En Fase 5A (`scripts/check-phase4-e2e.mjs` y [`docs/VALIDACION-FASE-5A.md`](VALIDACION-FASE-5A.md)), los tiempos de Node sin throttling y las acciones del navegador quedan estrictamente separados e incluyen memoria media y pico.

*Tiempos medidos en proceso Node sin limitación CDP durante `E2EPhase4` (`2.0.0-dev.4`):*

| Tareas | Exportar XML | Importar XML | Exportar XLSX | Exportar CSV | Informe SVG | Visual Gantt SVG |
|---|---|---|---|---|---|---|
| 20 | 5,54 ms | 5,46 ms | 10,64 ms | 1,65 ms | 2,40 ms | 1,01 ms |
| 100 | 3,18 ms | 6,90 ms | 10,58 ms | 1,26 ms | 2,54 ms | 0,78 ms |
| 350 | 7,43 ms | 10,79 ms | 35,87 ms | 2,49 ms | 5,62 ms | 2,00 ms |
| 1.000 | 14,10 ms | 25,62 ms | 65,47 ms | 14,89 ms | 11,57 ms | 4,87 ms |

- **Memoria medida al finalizar `E2EPhase4`:** Node RSS `183 MiB`, Working Set del navegador `614 MiB` (equivalente en holgura a las mediciones de fases previas en 8 GB de RAM sin GPU dedicada).

---

## 5. Estado de la validación externa con ProjectLibre Desktop

**ProjectLibre Desktop no está instalado en este equipo** (comprobado en `C:\Program Files`, `C:\Program Files (x86)`, `%LOCALAPPDATA%\Programs` y `PATH`). En coherencia con las reglas del proyecto, no se descargó ni instaló externamente, ni se presentan las pruebas internas de ida y vuelta como validación directa en ProjectLibre Desktop. Queda documentado el procedimiento manual paso a paso en [docs/INTEROPERABILIDAD-PROJECTLIBRE.md](INTEROPERABILIDAD-PROJECTLIBRE.md).
