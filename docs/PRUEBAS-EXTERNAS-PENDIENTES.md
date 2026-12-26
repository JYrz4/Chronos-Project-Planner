# Pruebas Externas Pendientes y Paquete Manual — Chronos `2.0.0-dev.6`

Este documento detalla todo aquello que **no puede darse por verificado dentro del entorno de desarrollo actual** y requiere ejecución manual externa tras la Fase 5A.

---

## 1. Paquete manual compacto para ProjectLibre Desktop (6 casos)

**ProjectLibre Desktop no está instalado en este equipo.** En [`tests/fixtures/projectlibre-manual/`](../tests/fixtures/projectlibre-manual/) se incluyen **6 casos XML MSPDI reproducibles y autocontenidos** (validados de forma determinista en Chronos mediante `tests/phase5a-mspdi-and-visuals.test.ts`), listos para abrir y comparar manualmente en ProjectLibre Desktop (`1.9.x` o equivalente):

| Archivo | Qué prueba | Resultado verificado en Chronos | Qué comprobar manualmente en ProjectLibre Desktop |
|---|---|---|---|
| `01-basico.xml` | Resumen `Fase 1`, 2 tareas de 16 h en secuencia `FS` e hito final `0 h` | Inicio `2026-11-02 08:00`, fin **`2026-11-05 17:00`** (4 tareas sin contar `UID=0`) | Verificar misma estructura jerárquica, duración total `4 d`, fechas de inicio/fin e hito sin duración. |
| `02-jornada-partida-festivo.xml` | Jornada `08:00–12:00 / 13:00–17:00` y festivo `2026-11-04` (`DayWorking=0`) | Tarea 1 (`6 h` desde `10:00`) acaba **`2026-11-02 17:00`**; Tarea 2 (`16 h`) salta el `04/11` y acaba **`2026-11-05 17:00`** | Verificar pausa del mediodía (`12:00–13:00`) y salto exacto del festivo `04/11` sin contar horas ese día. |
| `03-dependencias-desfases.xml` | `FS (+2 h laborables)`, `SS (-1 h adelanto)`, `FF (+1 h transcurrida)`, `SF (+2 h laborables)` | 4 dependencias con `LinkLag` exacto en décimas de minuto (`1200`, `-600`, `600`) y `LagFormat` 7 / 8 | Comprobar signos de adelantos, distinción laboral (`7`) frente a transcurrido (`8`) y recálculo al reexportar desde ProjectLibre. |
| `04-recursos-parciales-materiales.xml` | Recurso trabajo al `50 %` con `AvailabilityPeriods`, recurso material (`m`) y consultor **sin `<StandardRate>`** | Recurso 1 conserva `availability` (`50 %`), material `m` conserva unidad, recurso 3 mantiene **`rate = null`** | Comprobar si ProjectLibre conserva vacía o asigna `0` por defecto a la tarifa omitida del recurso 3 y cómo muestra `AvailabilityPeriods`. |
| `05-seguimiento-linea-base.xml` | `StatusDate=2026-11-02T12:30:00`, `<Baseline Number="0">` (`500 EUR`/paquete), avance `50 %`, `ActualCost=350 EUR` | En pausa `12:30` (`4 h` de `8 h` laborables), `BAC = 1.000 EUR`, **`PV = 250 EUR`**, `AC = 350 EUR` | Abrir diagrama/campos de línea base 0 y seguimiento; re-exportar a XML desde ProjectLibre y comprobar si mantiene `Baseline`, `StatusDate` y costes reales al reimportar en Chronos. |
| `06-parcialmente-representable.xml` + `.json` | Restricción `SNET`, `<Deadline>`, tarifas por tramos `<Rates>` (`50 -> 65 EUR`) junto al respaldo completo [`06-parcialmente-representable.json`](../tests/fixtures/projectlibre-manual/06-parcialmente-representable.json) (riesgos, incidencias, checklists, entregables, cartera) | XML importa `SNET 04/11 17:00` y 2 tramos de tarifa; `.json` supera `validateProjectPayload` conservando riesgos/incidencias/entregables completos | Verificar qué interpreta ProjectLibre de `<Rates>` (si usa solo `<StandardRate>` o tramos) y confirmar frente al `.json` los elementos propios que no existen en MSPDI. |

### Procedimiento mínimo de prueba externa en ProjectLibre Desktop
1. Abrir cada `.xml` (`01` a `06`) desde **Archivo › Abrir** en ProjectLibre Desktop.
2. Anotar fechas de inicio/fin por tarea, calendario resultante, dependencias/desfases, tarifas/disponibilidad y estado de `Baseline 0`.
3. Guardar una copia re-exportada como **XML (MSPDI)** desde ProjectLibre (`*-reexport.xml`) y reimportarla en Chronos (`/importar`) comparando el informe de compatibilidad y las fechas resultantes.

---

## 2. Validación física pendiente en el portátil objetivo

No realizada en este entorno virtualizado/de desarrollo. Antes de uso intensivo en clase sobre el portátil objetivo (**AMD Ryzen 5 serie 5000, 8 GB RAM, Windows, sin GPU dedicada**), comprobar en equipo físico:

1. Descomprimir el paquete elegido (**Modalidad A** si tiene Node 24+, o **Modalidad B** autocontenida) y ejecutar `VERIFICAR_CHRONOS.cmd`.
2. Abrir mediante doble clic en `INICIAR_CHRONOS.cmd` midiendo tiempo real hasta carga en Edge/Chrome sin acceso a Internet (modo avión / Wi-Fi desactivado).
3. Abrir un proyecto real de ~350–1.000 tareas, editar fechas/seguimiento, exportar un PDF multipágina y verificar fluidez de desplazamiento y consumo real en el Administrador de tareas de Windows (`<= 1,5 GB` combinados dentro de 8 GB RAM).
4. Cerrar con `CERRAR_CHRONOS.cmd`, reabrir con `INICIAR_CHRONOS.cmd` y comprobar persistencia íntegra en `%LOCALAPPDATA%\Chronos-v2`.

---

## 3. Auditoría independiente integral y accesibilidad humana

- Esta intervención (`Fase 5A`) constituye **estabilización y autovalidación del desarrollo**, no una auditoría independiente.
- Queda pendiente una auditoría independiente externa del código, cálculos y empaquetado sobre `2.0.0-dev.6`.
- Queda pendiente la evaluación manual con lector de pantalla real (NVDA o Narrador de Windows) para poder afirmar conformidad WCAG 2.1 AA completa.
