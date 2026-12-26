# Matriz de compatibilidad MSPDI XML (`engine/mspdi.ts`)

Leyenda de estados:
- **Conservado exactamente**: se representa 1:1 sin reinterpretación relevante.
- **Convertido**: se transforma con regla explícita y determinista documentada en pantalla antes de confirmar.
- **Parcialmente conservado**: se conserva la estructura principal con simplificación o limitación declarada.
- **No representable**: el estándar MSPDI o el modelo receptor no dispone de ese concepto; nunca se oculta la pérdida.
- **Pendiente de comprobación externa**: validado contra especificación MSPDI XML y casos internos, pendiente de verificación interactiva con binario real de ProjectLibre Desktop.

## Corrección CHR-202-P

[Dictamen, reproducción y límites del banco externo](AUDITORIA-CHR-202-P.md). Se verificaron los lectores y escritores Java de ProjectLibre 1.9.3 y 1.9.8 y MPXJ 16.12.2. Quedan pendientes las interfaces de escritorio y el XSD original de Microsoft.

| Campo | Tratamiento |
|---|---|
| Cost, FixedCost, ActualCost, RemainingCost, Baseline.Cost, Assignment.Cost | Centésimas de la unidad principal. Importación antigua opcional en unidades principales. La asignación solo aporta al total si falta Cost de tarea. |
| StandardRate, Rates.Rate.StandardRate | Unidades principales por hora o unidad de material. Se comprueba la vigencia de la tabla 0. |
| UID -65535 | Centinela sin nombre con perfil comprobado. Solo se admite trabajo sintético corroborado por la tarea. |
| Calendario de trabajo | Un derivado por recurso, sin copiar semana ni excepciones. El modelo resuelve la herencia y conserva las excepciones propias. |
| Orden XML | CurrencyDigits y CurrencyCode antes de CalendarUID. StatusDate después de DaysPerMonth. Manual antes de Type en Task. |

## 1. Importación (`XML MSPDI -> Chronos v2`)

| Bloque | Elemento MSPDI | Destino en Chronos | Estado | Notas |
|---|---|---|---|---|
| **Proyecto** | `Name` / `Title` / respaldo `Task UID=0` | `project.name` | Conservado exactamente | Editable antes de confirmar. |
| **Proyecto y reloj** | `ScheduleFromStart=0` (programación inversa) | `backward.finishBy` | **Parcial** | Se exige FinishDate y tareas o StartDate. StartDate es informativo. Se avisa de las preferencias ASAP sin mínimo. |
| **Proyecto y reloj** | `StartDate`, `FinishDate`, `StatusDate` sin offset UTC | `plan.start`, `backward.finishBy`, `management.statusAt` (`ProjectClock`) | **Convertido** | Exige confirmación explícita de **zona horaria IANA** (MSPDI no incluye identificador IANA). |
| **Equivalencias** | `MinutesPerDay`, `MinutesPerWeek`, `DaysPerMonth` | `plan.minutesPerDay`, `minutesPerWeek` | Conservado exactamente | Por defecto 480 / 2400 / 20 si faltan. |
| **Calendarios** | `WeekDay` (`DayType 1..7`), `WorkingTimes` múltiples | `MinuteCalendar.week[0..6]` | Conservado exactamente | Soporta jornadas partidas (ej. 08–12 y 13–17). |
| **Calendarios** | Turno nocturno (`ToTime <= FromTime`) | `Shift.end > 1440` | **Convertido** | Convertido al modelo intra-minuto de Chronos (`end` en día siguiente). |
| **Calendarios** | `Exceptions` / `DayType=0` + `BaseCalendarUID` | `MinuteCalendar.exceptions` con herencia | Conservado exactamente | Expande rangos `FromDate..ToDate` hasta 730 días. |
| **Tareas** | `UID` (interno enlace) vs `ID` (orden visible) | `id = mspdi-task-<uid>`, `source` | Conservado exactamente | Rechaza `UID` duplicados; ignora fila resumen raíz `UID=0` e `IsNull=1`. |
| **Tareas** | `OutlineLevel` / `OutlineNumber`, `Summary`, `Milestone` | `parentId`, `code`, `duration = 0` en hitos | Conservado exactamente | Si un nivel salta más de +1 se avisa y vincula al ancestro inmediato. |
| **Tareas** | `Duration` ISO 8601 + `DurationFormat` (`working` vs `elapsed`) | `duration` (min), `basis` (`working` / `elapsed`) | **Convertido / Exacto** | Redondeo al minuto entero si hay segundos; se distingue base laborable vs transcurrida. |
| **Tareas** | `Type` (0 Unidades fijas, 1 Duración fija, 2 Trabajo fijo) | `MinuteTask.type`, `work` | **Convertido** | Si una tarea `fixed-work` carece de asignaciones renovables se convierte a `fixed-duration` con aviso. |
| **Tareas** | `ConstraintType` 0..7 + `ConstraintDate` + `Deadline` + `Manual` | `constraint`, `deadline`, `manual` | Conservado exactamente | Tipos 2–7 exigen `ConstraintDate` válida; prioridad 0–1000 escalada a 0–100. |
| **Tareas resumen** | Restricciones, `Manual` o asignaciones directas en resumen | Filtrado conforme a `validateProfessionalPlan` | **Parcialmente conservado** | En Chronos los resúmenes calculan su intervalo desde sus subtareas; se omiten atributos directos con aviso visible. |
| **Dependencias** | `PredecessorLink` por `PredecessorUID` + `Type` 0..3 + `LinkLag` + `CrossProject` | `MinuteDependency` (`FF/FS/SF/SS`, `lag`, `basis`) | **Convertido / Parcial** | `LinkLag` en décimas de minuto (negativo = adelanto); porcentajes `19/20` se convierten respecto a predecesora; enlaces a resúmenes y `<CrossProject>1</CrossProject>` se omiten con aviso visible. |
| **Recursos** | `Type` 0 Material / 1 Trabajo / 2 Coste, `MaxUnits`, `StandardRate`, `<Rates>`, `AvailabilityPeriods` | `MinuteResource` (`material`/`person`/`service`), `rates` | **Convertido / Exacto** | Soporta capacidad parcial (`0.5 -> 50%`), ausencia de tarifa (`null` distinto de `0`), tramos `<Rates><Rate>` ordenados por fecha sin filtrar tarifas futuras a `resource.rate`, periodos de disponibilidad y aviso si `StandardRate` se redondea a los decimales de la moneda del motor económico. |
| **Asignaciones** | `TaskUID`, `ResourceUID`, `Units`, `Cost` | `MinuteTask.assignments` | Conservado exactamente | Exige existencia de tarea y recurso referenciados. |
| **Línea base y seguimiento** | `Baseline Number=0`, `PercentComplete`, `ActualStart/Finish`, `ActualWork`, `RemainingWork`, `FixedCost`, `Cost`, `ActualCost` | `plan.baseline`, `management.baselines`, `management.budgets`, `management.execution` | **Convertido / Parcial** | Sin fallback engañoso al plan actual (`null` si falta en `<Baseline>`), presupuestos cero confirmados (`>= 0`) preservados, segmentos reales sobre calendario (`CalendarIndex`/`WorkAxis`), aviso explícito si `<StatusDate>` se ajusta por fechas reales posteriores y conservación temporal sin fabricar `EconomicBaseline` si la línea base es parcial. |
| **Seguridad XML** | DTD / `<!DOCTYPE>`, `<!ENTITY>`, XXE, XSLT, prefijos sin declarar, `xmlns` inválido, duplicados por NS, ciclos, >8 MiB, >64 niveles | Rechazo previo en `mspdi-xml.ts` | Bloqueado explícitamente | NCName/QName estricto, pila real de espacios de nombres y límite de 350.000 elementos dentro de 8 MiB. |
| **Validación externa** | Apertura de archivos exportados por ProjectLibre Desktop real | N/A | **Pendiente de comprobación externa** | Lectores Java comprobados. GUI pendiente. |

## 2. Exportación (`Chronos v2 -> XML MSPDI`)

| Bloque | Origen en Chronos | Salida en XML MSPDI | Estado | Notas |
|---|---|---|---|---|
| **Modelo diario clásico** | Proyecto `modelVersion 2` sin `professionalPlan` | Conversión interna temporal sin mutar el proyecto | **Convertido** | Aplica equivalente por día/hora y advierte pérdida de PERT O/M/P en XML. |
| **Inversa** | `backward` | `ScheduleFromStart=0`, `StartDate` efectivo, `FinishDate` objetivo | **Parcial** | El mínimo opcional puede perderse. [Evidencia CHR-204-A](CHR-204-A.md). |
| **Reloj IANA** | `plan.timeZone` | Fechas ISO locales sin desplazamiento UTC | **Convertido** | Se indica en el informe previo la pérdida del identificador IANA en el archivo XML. |
| **Calendarios** | `week[0..6]`, `exceptions`, turnos nocturnos (`end > 1440`) | `<Calendars><Calendar>` (`WeekDays`, `Exceptions`) | **Exacto / Parcial** | Los turnos se dividen a medianoche. La excepción sustituye la jornada y puede requerir un ajuste del día siguiente. |
| **Tareas y enlaces** | Árbol `tasks`, `UID` estable, `FF/FS/SF/SS`, `lag` en min, `RemainingDuration`, `leveledStart`, `owner` | `<Tasks><Task>` (`UID=0` proyecto y UID positivos únicos), `<PredecessorLink>` | **Exacto / Parcial** | Hojas exportan duración calculada (`resolveTaskDurations`, corrigiendo `fixed-work`/`fixed-units`/`elapsed`); `UID=0` abarca tareas manuales previas a `<StartDate>` y resúmenes exportan duración laborable real (`CalendarIndex`/`WorkAxis`); `lag * 10` décimas de minuto; `LagFormat` 7 (laborable) u 8 (transcurrido); secuencia de Task contrastada con JAXB de MPXJ (`Name → Manual → Type` y `Notes → PredecessorLink → Baseline`). Aviso y estado `partial` si existen `leveledStart`, `owner` (texto libre no representable) o tareas manuales previas al inicio. |
| **Recursos** | `person`, `equipment`, `facility`, `material`, `service`, `availability`, `rates` | `Resource Type` 0/1/2, `MaxUnits`, `StandardRate`, `AvailabilityPeriods`, `<Rates>` | **Exacto / Convertido** | Secuencia `<Resource>` alineada (`... CalendarUID -> AvailabilityPeriods -> Rates`). `rate = null` omite `<StandardRate>` sin inventar `0` ni filtrar tarifas futuras; `<StandardRate>` refleja la tarifa vigente en `statusAt`/`start`. Aviso explícito para `equipment`/`facility` (`Type=1`), `service` con capacidad desconocida (`100%` por defecto), colisiones DST en `<Rates>` (`RatesTo >= RatesFrom`) y tarifas con más decimales que la moneda (lectura externa pendiente). |
| **Líneas base** | Primera línea base económica / `plan.baseline` | `<Baseline><Number>0</Number>` | **Exacto / Parcial** | `resolveBaselineDuration` consulta la base histórica (`econBaseline.plan.tasks`) y emite `DurationFormat=8` para tareas transcurridas y `7` para laborables aunque la tarea cambie después. Las líneas base adicionales solo se preservan en `.json`. |
| **Datos propios de Chronos** | Escenarios simulados, riesgos, incidencias, cambios, checklists, entregables, compromisos, cadena `replaces`, cartera | Omitidos del XML y enumerados antes de descargar | **No representable** | Chronos exige revisar este aviso y recomienda **`.json` de Chronos** para copia completa. |
| **Comprobación externa** | Lectura en ProjectLibre Desktop | N/A | **Pendiente de comprobación externa** | Sujeta a validación manual con el software instalado. |
