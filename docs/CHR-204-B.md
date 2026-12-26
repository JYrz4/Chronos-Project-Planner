# CHR-204-B · Recurrencias profesionales

Base `chr-204-a-programacion-inversa` en `e35920f00286285011ee539979b900ec9e4d0dff`. Desarrollo aislado en `chr-204-b-recurrencias`. Motor y regresiones `ee08906`. Interfaz y bancos `36ccf8a`. Véanse la [guía de uso y capturas](GUIA-RECURRENCIAS.md), el [contrato temporal](CHR-204-A.md) y la protección de operaciones (referencia histórica).

## Decisiones reproducibles de CHR-204-D

Se conserva la separación entre fecha civil nominal, identidad y colocación calculada. Como referencias se utilizaron [la regla de RFC 5545](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.3.10), [RECURRENCE-ID](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.8.4.4), [EXDATE](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.8.5.1) y las [frecuencias de Project](https://support.microsoft.com/en-us/project/create-recurring-tasks). Es un subconjunto propio, sin importación de iCalendar. El dossier CHR-204-UX estuvo disponible. Se adoptaron el resumen plegable, distintivos, tres ámbitos, teclado y revisión obligatoria. Se aprovechó la virtualización existente de 30 filas y se paginó la comparación en grupos de 12.

### Contrato y migración

- `engine/recurrence-model.ts` define una serie con UUID persistente, zona IANA del proyecto, revisiones con regla, plantilla y límite inferior opcional del tramo, fechas identificadas y estado de cierre. El ID de serie sirve también de resumen mientras haya hojas activas. Cada fecha tiene UUID propio, nominal local al minuto, instante UTC desambiguado, revisión y estado. Sólo las activas corresponden a hojas y cada hoja pertenece a su resumen. La fecha efectiva procede de `scheduleProfessional`. Dos hojas pueden comenzar juntas.
- La primera confirmación sobre v1 directa o v2 inversa genera `working-minutes/v3` con dirección conservada por la presencia de `backward`. No cambian el esquema SQLite ni la versión exterior del proyecto. La apertura por sí sola no migra archivos. Deshacer el alta restaura la versión exacta. Lectores anteriores que no admitan v3 requieren una copia anterior. Un cambio de zona incompatible se rechaza mientras se conserven series.
- `professional-validation.ts` comprueba zona, horas, pliegue DST, revisiones y correspondencia tarea/serie. La carga utiliza las fechas almacenadas y evita expandir reglas de documentos entrantes. La validación estructural no certifica que un tercero haya aplicado cada regla histórica. Los calendarios y recursos usados en plantillas se mantienen referenciados incluso en revisiones anteriores.
- `taskTransition` comprueba identidad y protección de referencias tanto en el editor como en el servidor. Ejecución, gastos, abonos, presupuestos, compromisos, detalles, riesgos, incidencias, cambios, previsión y bases permanecen ligados a ID. La retirada con referencias protegidas se rechaza en bloque. Los enlaces incompatibles se quitan sólo en la simulación bloqueada. Las asignaciones planificadas de una hoja retirada desaparecen con ella. Las bases son instantáneas y los registros económicos conservan sus propios importes. La plantilla no clona costes reales ni progreso.

### Expansión y aplicación

1. Validar intervalo 1–366 y un único límite, cantidad 1–4.999 o fecha inclusiva. El comienzo es una cota local. Recorrer días civiles desde esa cota, con índice semanal desde lunes y desplazamientos de mes o año respecto al origen. Seleccionar día natural u ordinal mensual 1–5 o último. Anual usa el día y mes inicial. El calendario gregoriano evita desbordar fechas inexistentes al mes siguiente.
2. Resolver cada candidato en `ProjectClock`. Omitir los huecos DST sin consumir cantidad. Rechazar anclas y adiciones explícitas inexistentes. Elegir primera o segunda hora repetida. Aplicar cantidad antes de excluir. Unir adicionales por nominal, deduplicar y dar prioridad a exclusiones. Los adicionales pueden superar la cantidad solicitada dentro del horizonte. Sin coincidencias se pide revisar la regla.
3. En `previewSeries` conciliar por nominal dentro de la misma serie. Una coincidencia conserva el UUID. Cambiar la hora nominal genera otras posiciones. Una edición individual cambia la tarea y conserva la posición original. Cancelar reserva el ID y suprime regeneraciones. Una retirada por regla o una omisión puede reactivarse con su mismo ID. El corte futuro conserva lo anterior al nominal elegido. Finalizar cierra la serie, reabrir requiere revisar la regla completa.
4. Heredar título, responsable, duración, base, calendario, asignaciones y política inicial. Las diferencias respecto a la plantilla de la revisión anterior sobreviven por campo, con la lista de asignaciones como unidad. Un valor igual al predeterminado vuelve a heredar. Se conservan campos exclusivos de la hoja y las magnitudes propias de tareas manuales o dirigidas por trabajo. Las excepciones que se perderían por cambio de regla necesitan autorización explícita. Duplicar produce tareas ordinarias con aviso.
5. Materializar antes del grafo. En ambos sentidos se propone ASAP con inicio mínimo nominal. ALAP explícito mantiene ese mínimo. Un inicio manual, MSO, MFO o SNET individual reemplaza el ancla nominal. La política exacta usa MSO. La omisión consulta el minuto de apertura de proyecto, tarea y recursos renovables en la plantilla al aplicar la regla, incluso para tiempo transcurrido. Cambiar posteriormente el calendario recalcula la colocación de hojas activas. Para volver a decidir omisiones hay que revisar la regla. No hay encadenamiento automático. FS, SS, FF, SF, desfases, límites y ciclos siguen en el planificador común. La sobreasignación es un aviso y la nivelación sigue separada.
6. Validar, comprobar transiciones, construir un parche reversible, planificar y analizar carga. Bloquear ante errores, cambio de proyecto o exceso de presupuesto de historial. Sólo confirmar envía el plan por el guardado existente con revisión y linaje. El historial interactivo es de sesión. Las revisiones de regla y los estados de fechas se guardan en el proyecto. Las excepciones de tareas retiradas no constituyen un archivo independiente recuperable tras perder el historial. Conservar copias para auditoría.

La expansión cuesta O(D + K log K) para D días y K candidatos distintos, más conversiones de zona y comprobaciones de disponibilidad. Conciliación con mapas y ordenación de S posiciones en O(S log S), más filas, enlaces y asignaciones procesados. El coste del planificador, análisis de carga y parche se suma aparte. Límite de ±3.660 días respecto al inicio directo o al objetivo inverso y fechas civiles 1900–2399. Se aplican 5.000 tareas incluidos resúmenes, 25.000 dependencias, 25.000 asignaciones activas, 500 series, 20.000 posiciones históricas, 2.000 revisiones, 25.000 asignaciones acumuladas de plantilla y estimación de 8 MiB por historial. Se rechazan excesos sin recortar el resultado. Una serie diaria desde el inicio puede agotar el horizonte antes de llegar al máximo de filas.

## Pruebas y reproducción

Desde el worktree preparado con Node y Chrome local, usar PowerShell con permisos para enlaces de Windows. Cada invocación verifica rutas aisladas de datos, temporales, cachés y procesos hijos.

```powershell
$check = './scripts/with-v2-sandbox.ps1'
& $check Build
& $check Unit
& $check Bench204B
foreach ($case in 'E2EV1','E2E','E2EPro','E2EManagement','E2EPhase4','E2EPhase5A','E2E203','E2E203R','E2E204A','E2E204B') {
  & $check $case -Browser $chrome
}
node scripts/check-repository-secrets.mjs
```

- Compilación y TypeScript correctos. Inicial 617,30 kB frente a 607,43 kB documentados en A, transferencia estimada 166,80 kB y margen bruto 182,70 kB. Sin dependencias nuevas.
- 213/213 unitarias en 19 suites, 198 previas y 15 nuevas. El sandbox restringido denegó enlaces de Windows. La ejecución con permisos para enlaces mantuvo rutas de prueba independientes. Se corrigió una expectativa sobre ciclos, que se diagnostican en programación y no en validación de estructura.
- `tests/chr204b.test.ts` compara 2.160 patrones mensuales con un oráculo por salto de mes, generación de días válidos y selección ordinal. Comprueba 80 revisiones contra progresiones aritméticas y un mapa independiente de identidades. Casos dirigidos para fin de año, bisiestos, festivos, Madrid, exclusiones, límites, referencias, inversión, manuales, hitos, calendario de recurso, parches, escenarios, borrador en memoria e intercambio. Pasó también el [oráculo anterior de 2.400 redes](CHR-204-A.md). Esas redes prueban el núcleo temporal, sin añadir reglas recurrentes a cada una.
- 61/61 grupos E2E, en el orden indicado 7 + 6 + 4 + 5 + 4 + 5 + 10 + 10 + 5 + 5. Chrome 159 sin GPU. El caso nuevo crea en inversa una serie con recurso al 100 %, coste previsto de 2.000 céntimos por hora y tarea de una hora, modifica una ocurrencia y un tramo, cancela, rehace y comprueba la revisión SQLite. Verifica bloqueo con base y presupuesto, descarga y apertura JSON en otra base, restauración de copia por API y navegación virtual por teclado. Tras separar el recuento de inactivas y exponer la elección de hora repetida individual se repitieron compilación y los cinco recorridos afectados.

### Mediciones locales

Milisegundos, una muestra por tamaño de serie diaria de 15 minutos en Madrid. La vista incluye navegación y expansión hasta la segunda fila. La propuesta incluye expansión, parche, validación y programación. Las columnas son medidas separadas y no se suman. SQLite mide inserción directa con lectura verificada aparte.

| Ocurrencias | Expandir | Propuesta | Validar | Planificar | SQLite | Vista | Filas DOM | RSS Node MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 12 | 0,96 | 7,72 | 0,69 | 0,68 | 0,67 | 161 | 13 | 116 |
| 1.000 | 15,99 | 71,42 | 17,97 | 19,53 | 2,86 | 176 | 30 | 140 |
| 3.000 | 46,48 | 206,11 | 52,23 | 62,18 | 16,02 | 253 | 30 | 203 |

La propuesta se calcula al solicitar revisión. Un cálculo largo aún puede ocupar el hilo de interfaz. El banco anterior de 5.000 tareas densas en inversa, con CPU de renderizador ralentizada ×4, registró 251,9 ms de manejador y 1.842,1 ms hasta persistir. El arrastre de CHR-203-R registró 122,39 ms por movimiento en 20 movimientos. En E2EPro se observaron 368 MiB de Node y 745 MiB del navegador. La medición no garantiza 1 GiB total ni 50 ms de edición. No es una medición física del portátil. Conviene repetir sin cargas concurrentes tras integrar CHR-204-P. Se preservaron HTTP, borradores y detección global de cambios.

## Interoperabilidad y dictamen

El [indicador Recurring de MSPDI](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/recurring-element?view=project-client-2016) por sí solo no permite reconstruir la regla y las excepciones. El exportador emite las hojas activas con MSO efectivo, advirtiendo la pérdida. La importación avisa si encuentra el indicador. CSV y XLSX de tareas añaden ID de serie, fecha nominal y zona. El informe de tareas añade ID de serie y nominal. Conservar JSON para edición nativa.

En el [laboratorio de CHR-202-P](AUDITORIA-CHR-202-P.md) con Java 21 portátil, pasar los archivos generados por E2E204A y E2E204B. Usar rutas absolutas locales y el esquema generado desde MPXJ.

```powershell
$env:CHRONOS_SERIES_XML = Join-Path $runB 'e2e/11-series.xml'
$env:CHRONOS_MPXJ_XSD = $schema
& $check External204A -Lab $lab -Jdk $jdk -Xml (Join-Path $runA 'e2e/10-inverse.xml')
```

12/12 XML contra el XSD de MPXJ. ProjectLibre 1.9.3 y 1.9.8 mediante ImprovedMSPDIReader y escritor MPXJ incluido, y MPXJ 16.12.2 por API. Las tres devoluciones conservaron las cuatro hojas del 2 al 5 de noviembre de 2026 UTC, de 09 a 10 salvo el día 3 de 11 a 12, los títulos y la asignación al 100 %. Se comprobó la ausencia de serie reconstruida. Pasaron las comparaciones de CHR-202-P y la inversa 10. Pendientes GUI externa, Microsoft Project y XSD completo oficial. No se acredita conservación universal de reglas o costes por terceros.

**Dictamen**. Base apta para desarrollar CHR-204-C de forma aislada y volver a probar con CHR-204-P al integrar. La futura división debe conservar el ID de hoja como unidad de identidad, historial, dependencias y ejecución. Sus segmentos podrán cambiar de posición sin regenerar fechas nominales. Para recursos compartidos y multiproyecto, cualificar IDs por proyecto y conservar separación entre colocación y nivelación. Esta entrega no incluye segmentos ni sincronización multiproyecto.
