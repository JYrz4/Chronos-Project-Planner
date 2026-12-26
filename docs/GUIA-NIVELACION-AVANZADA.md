# Guía de nivelación avanzada de recursos (Chronos 2.0)

Esta guía explica cómo detectar sobreasignaciones y generar, revisar, aplicar o retirar propuestas de nivelación de recursos en **Plan por horas → Profesional → Carga y nivelación**.

---

## 1. Qué hace (y qué no hace) la nivelación

La nivelación de Chronos busca una distribución de tareas sin sobrecarga de recursos renovables (personas, equipos o instalaciones) respetando:

- Dependencias `FS`, `SS`, `FF` y `SF` (con adelantos y retrasos).
- Calendarios del proyecto, de tarea y de cada recurso (festivos, turnos nocturnos, jornadas partidas y cambios DST).
- Tareas manuales, restricciones fuertes (`MSO`, `MFO`, `SNLT`, `FNLT`) y tareas protegidas explícitamente.
- Pausas manuales existentes (`cuts`) e identidad de tareas recurrentes.
- Objetivo obligatorio de finalización en modo inverso (`plan.backward`).

**No hace:**

- No modifica el plan original hasta que pulsas **Aplicar nivelación**.
- No crea dependencias artificiales. Solo divide tareas automáticamente si activas **Permitir división automática**.
- No inventa presupuestos ni tarifas (muestra *Desconocido* cuando falta algún presupuesto).
- Es una **heurística determinista** (Serial SGS + Double Justification): ofrece una solución factible verificada, pero no promete que sea el óptimo global matemático.

---

## 2. Cómo previsualizar una propuesta

1. Abre tu proyecto en **Plan por horas** y selecciona el nivel **Profesional**.
2. Asegúrate de que el indicador superior muestre **Guardado en SQLite** (si hay cambios pendientes, pulsa **Guardar**).
3. En la tarjeta **Carga y nivelación**, despliega opcionalmente **Políticas y alcance de nivelación** para ajustar:
   - **Dirección:** *Automática (según plan)*, *Hacia delante* o *Inversa (desde objetivo)*.
   - **Orden de prioridad:** *Prioridad y holgura*, *Estándar (holgura / fechas)* o *Solo orden de ID*.
   - **Presupuesto (ms)** y **Semilla (opcional)** para reproducibilidad.
   - **Ventana desde / hasta** si deseas limitar el alcance temporal (Chronos avisará si alguna tarea fuera de la ventana se desplaza por propagación de dependencias).
   - Casillas de protección: *Solo dentro de holgura disponible*, *Permitir retrasar fin*, *Permitir adelantar inicio*, *Respetar prioridades*, *Proteger manuales* y *Proteger restricciones fuertes*.
   - **Proteger tarea seleccionada** y selección de **Recursos a nivelar**.
4. Pulsa **Previsualizar nivelación**. El cálculo se ejecuta en segundo plano (puedes pulsar **Cancelar búsqueda** en cualquier momento).

---

## 3. Cómo interpretar la vista previa

En **Vista previa de nivelación** verás:

- **Estado** (con icono y texto, no solo color):
  - `✓ Factible (heurística)`: sin sobrecarga residual y validada por el verificador independiente.
  - `⚠ Parcial (quedan sobrecargas)`: reduce el exceso sin incumplir invariantes, pero persisten conflictos.
  - `⛔ Inviable bajo esta política`: las restricciones o el plazo elegido no permiten eliminar toda la sobrecarga.
  - `⏱ Límite alcanzado`: se agotó el tiempo o el número de intentos con sobrecarga pendiente.
- **Métricas antes → después:** inicio, fin, intervalos con sobrecarga, exceso acumulado, número de tareas desplazadas y coste estimado / PV en corte (si hay gestión económica completa).
- **Lista explicable:** cada tarea desplazada muestra sus fechas originales, propuestas y el motivo (por ejemplo, contención con otra tarea o propagación por dependencias).

> Si el proyecto cambia en otra pestaña mientras revisas la vista previa, Chronos bloqueará el guardado (`409 Conflict`) para evitar sobrescribir ediciones ajenas.

---

## 4. Aplicar, deshacer y retirar selectivamente

- **Aplicar nivelación:** guarda la propuesta de forma transaccional en SQLite y registra la operación en el historial (**Ctrl+Z / Ctrl+Y**).
- **Cancelar nivelación:** descarta la vista previa sin modificar el proyecto.
- **Quitar nivelación:** retira únicamente las cotas (`leveledStart` / `leveledEnd`) creadas por la última nivelación que no hayan sido editadas manualmente después. Tus pausas manuales, restricciones y ediciones posteriores se conservan intactas.

---

## 5. Exportaciones e interoperabilidad

- **CSV, XLSX e Informes:** añaden columnas de nivelación (`NivelacionTipo`, `NivelacionLimite`, `NivelacionMotivo` / `Nivelación`) **únicamente** cuando el proyecto contiene ajustes de nivelación.
- **MSPDI XML (ProjectLibre / MS Project):** XML no dispone de etiquetas estándar para cotas de nivelación inversa (`leveledEnd`), motivos por tarea, procedencia de pausas automáticas ni perfiles `ResourceContour`. Chronos **no inventa etiquetas XML** y añade una advertencia en el informe de compatibilidad recomendando conservar el archivo **JSON nativo** para ida y vuelta completa.

---

## 6. División automática y perfiles de dedicación (`ResourceContour`) — CHR-205-B

- **Permitir división automática** (desactivado por defecto): en **Políticas y alcance de nivelación**, permite configurar **Estrategia** (*Desplazar antes de dividir* o *Dividir antes de desplazar*), **Máx. pausas/tarea**, **Tramo mínimo (min)**, **Pausa mínima (min)** y **Proteger pausas existentes**.
- **Procedencia y control manual:** cada pausa generada por el nivelador se marca con origen `leveling` y motivo explicable. Desde el inspector de la tarea puedes pulsar **Fijar como manual** para convertirla en pausa del usuario (`user`) protegida frente a **Quitar nivelación**.
- **Perfiles de dedicación (`ResourceContour`):** junto a cada asignación, el botón **Perfil** abre el editor inline con presets (`Uniforme`, `Rampa ascendente`, `Rampa descendente`, `Carga inicial`, `Carga final`, `Campana`) y pesos personalizados (`custom`), con opción **Normalizar pesos (conservar trabajo total)**. El editor muestra media, pico, trabajo acumulado y capacidad, y avisa si el pico supera la capacidad aunque la media no lo muestre.
- **Versión del motor:** al añadir pausas automáticas o contornos no planos, el plan pasa automáticamente a `working-minutes/v5` y se degrada al retirarlos.
