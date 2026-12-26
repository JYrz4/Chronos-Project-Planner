# Guía de división temporal, interrupciones y reanudaciones (Chronos 2.0 · CHR-204-C)

Esta guía explica cómo dividir tareas en varios tramos de ejecución separados por pausas explícitas dentro del editor profesional (`/plan`).

> **Nota de alcance:** Las divisiones temporales funcionan con el motor por minutos (`working-minutes/v4`). Un proyecto en `v1`, `v2` o `v3` **no** se actualiza al abrirse; solo pasa a `v4` cuando confirmas la primera pausa y vuelve automáticamente al nivel mínimo anterior cuando eliminas la última.

## 1. Qué distingue una pausa explícita de un periodo no laborable

En Chronos conviven cuatro tipos de intervalos distintos:

1. **Tiempo productivo (tramos activos):** minutos efectivos en los que la tarea avanza y consume capacidad de recursos renovables y costes horarios.
2. **Periodos no laborables del calendario:** descansos de comida, noches, fines de semana o festivos. En el cronograma aparecen como bandas verticales de rayado diagonal sutil (`No laborable`).
3. **Pausas explícitas del usuario:** interrupciones introducidas en la propia tarea (por ejemplo, espera de aprobación, secado o parada programada). En el cronograma aparecen como conectores horizontales punteados con el icono **`⏸`** (`Pausa explícita`).
4. **Espera adicional de calendario o disponibilidad:** tiempo transcurrido estrictamente **después** de terminar el mínimo de la pausa hasta el primer minuto laborable admisible.

El desglose del inspector nunca cuenta dos veces los minutos no laborables que coinciden dentro de una pausa explícita: separa **pausas explícitas**, **solape no laborable** y **espera de calendario**.

## 2. Tipos de pausa disponibles

| Tipo | Significado | Ejemplo |
| --- | --- | --- |
| **Tiempo laborable** | La pausa consume minutos laborables del eje efectivo de la tarea (proyecto, tarea y recursos renovables). | `60 min` laborables en jornada `08:00–12:00 / 13:00–17:00` saltan la pausa de comida si corresponde. |
| **Tiempo transcurrido** | La pausa consume minutos reales de reloj (UTC), independientemente de si hay descansos o festivos en medio. | `120 min` transcurridos desde `12:00` reanudan no antes de `14:00` (con `60 min` de solape no laborable). |
| **Reanudar no antes de** | Impone una fecha y hora local mínima para reanudar el siguiente tramo. Si ya se alcanzó al acabar el tramo anterior, la pausa queda marcada como **fecha ya superada** con aviso en el inspector y en el cronograma. | Esperar a la entrega de un proveedor fijada para el `2026-01-08 09:00`. |

## 3. Cómo dividir una tarea paso a paso

1. Abre `/plan` y activa el nivel **Profesional**.
2. Selecciona la tarea (no pueden dividirse **tareas resumen** ni **hitos** de 0–1 min).
3. Desplázate al panel **División temporal y pausas**.
4. Introduce:
   - **Cortar tras (min efectivos):** entero estrictamente comprendido entre `1` y `duración efectiva - 1`.
   - **Base de pausa:** `Tiempo laborable`, `Tiempo transcurrido` o `Reanudar no antes de`.
   - **Duración de la pausa (min)** o **Fecha/hora local de reanudación**.
   - **Motivo (opcional):** texto de hasta 300 caracteres.
5. Pulsa **Revisar división**. El plan **no** se modifica todavía: verás el antes y después de fechas, tramos, pausa, solape no laborable, espera de calendario, avisos y posibles errores.
6. Si el resultado es válido, pulsa **Confirmar división**. En caso contrario, pulsa **Cancelar**.

## 4. Editar, mover y unir tramos

- **Editar una pausa:** pulsa **Editar** junto a la pausa en **Pausas configuradas**, ajusta el corte, la base, la duración/fecha o el motivo y pulsa **Guardar pausa**.
- **Unir dos tramos adyacentes:** pulsa **Unir (quitar pausa)**.
- **Eliminar todas las pausas:** pulsa **Eliminar todas las pausas** y confirma. Si no quedan otras tareas divididas, el motor se degrada automáticamente (`v4 → v3/v2/v1`).
- **Mover la tarea completa en el Gantt:** arrastra cualquiera de sus segmentos (`Tramo 1`, `Tramo 2`, …). Los cortes relativos se conservan intactos. Pulsa `Esc` para cancelar sin guardar.
- **Deshacer y rehacer:** usa **↶ Deshacer** / **↷ Rehacer** (`Ctrl+Z` / `Ctrl+Y`). El historial revierte tanto las pausas como la versión del motor.

## 5. Efectos sobre recursos, costes, líneas base y recurrencias

- **Recursos renovables:** las pausas explícitas liberan capacidad, por lo que otra tarea puede ejecutarse en ese hueco sin generar sobrecarga falsa.
- **Materiales y costes fijos:** se contabilizan una sola vez por tarea, nunca multiplicados por el número de tramos.
- **Costes horarios y tarifas temporales:** solo acumulan importe durante los tramos activos y respetan cambios de tarifa entre tramos.
- **Líneas base históricas:** tanto la línea base temporal como la económica conservan los segmentos capturados en su momento. El valor planificado (`PV`) permanece plano durante la pausa aunque después edites la tarea viva.
- **Tareas recurrentes:** puedes dividir una ocurrencia concreta sin perder su ID ni su fecha nominal; queda marcada como excepción. No se puede encoger una ocurrencia ni la serie por debajo de una pausa existente sin editarla o unirla primero.
- **Duplicación:** al duplicar una tarea dividida se clonan sus pausas relativas con identificadores nuevos y se avisa si contiene fechas absolutas `Reanudar no antes de`.
- **Protección de estructura:** una tarea con pausas no puede convertirse en tarea resumen mediante sangría ni añadiéndole subtareas.

## 6. Interoperabilidad y exportaciones

- **JSON nativo de Chronos:** conservación exacta de motor `working-minutes/v4`, cortes, motivos, tramos derivados al recalcular y bases históricas.
- **CSV / XLSX / Informes:** añaden condicionalmente las columnas `Cortes`, `TramosActivos` y `PausasExplicitasMin` (o `Tramos / pausas (min)` en el informe) **solo** cuando el proyecto tiene tareas divididas, sin duplicar filas por tramo.
- **MSPDI / ProjectLibre XML:** no inventa etiquetas XML ni divide la tarea en múltiples tareas ficticias. Emite un aviso explícito (`unrepresentable`) indicando que las interrupciones y sus motivos requieren guardar también el JSON nativo.

## 7. Límites técnicos y seguridad

- Máximo **64** cortes por tarea y **20.000** cortes por plan.
- No se admiten cortes sobre hitos, tareas resumen ni fuera de `(0, duración efectiva)`.
- Las tareas manuales con pausas se validan contra la colocación exacta resultante (`inicio`, `fin` y suma activa).
- En tareas de trabajo fijo o unidades fijas con trabajo informado, los cortes se miden en minutos efectivos calculados y el redimensionamiento individual de un bloque no altera silenciosamente la dedicación.
