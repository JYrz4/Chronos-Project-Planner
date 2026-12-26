# Motor profesional de Chronos

## Contrato de datos

Un proyecto por horas directo almacena `professionalPlan.engine: "working-minutes/v1"` en el modelo `3`. Activar gestión pasa el proyecto al modelo `4` y conserva el motor. El plan contiene el inicio, la zona IANA, los calendarios, las equivalencias de duración y las tareas, dependencias, recursos y asignaciones por identificador. SQLite guarda el mismo objeto validado que se usa en la exportación JSON y las copias. Las fechas calculadas se derivan de las entradas. La línea base conserva las fechas capturadas. [Contrato de gestión y economía](CONTROL-ECONOMICO-Y-EVM.md)

Los proyectos v1.3 y dev.1 con modelo ausente o `2` siguen con CPM diario y PERT decimal. **Previsualizar conversión** proyecta una copia independiente por horas. Conserva el original en su revisión, con su red y sus datos académicos. La copia convierte días y desfases con las horas nominales del calendario anterior y muestra la apertura local elegida. Conserva en el original las fases, el progreso, las líneas base antiguas, las estimaciones PERT y las cantidades que requieren revisión. Los materiales históricos necesitan una unidad de consumo antes de asignarse.

El documento JSON conserva el sobre `chronos-project/v1` y la marca obligatoria del modelo en el contenido. Las versiones anteriores rechazan el modelo 3. CSV y XLSX profesionales son proyecciones parciales. Para intercambiar un plan por minutos usa su JSON o un respaldo. El servidor impide alternar entre motor diario y profesional en el mismo identificador. Dentro del profesional, el [cambio explícito de dirección](CHR-204-A.md) usa working-minutes/v2 al programar desde fin.

## Instantes, calendarios y duración

- Los instantes son minutos UTC desde el 1 de enero de 1970. Un intervalo `[a,b)` incluye `a` y termina en `b`. Dos intervalos que se tocan en el borde pueden usar el mismo recurso sin solaparse.
- Una hora equivale a 60 minutos. En duración laborable, días y semanas usan sendas equivalencias nominales configurables. El arranque propone 480 y 2.400 minutos. En duración transcurrida equivalen a 1.440 y 10.080 minutos. Una magnitud introducida debe equivaler a minutos enteros. Las equivalencias afectan a entradas nuevas. Los valores ya guardados conservan su número de minutos.
- El horario semanal y las excepciones están en hora local del proyecto, con siete días numerados del domingo al sábado. Un turno nocturno puede terminar al día siguiente. Una excepción reemplaza la jornada de su fecha y cancela el tramo que entre desde la noche anterior. Un festivo, una vacación o una ausencia de día completo se representa con una excepción de franjas vacías.
- Una tarea automática laborable consume los intervalos en común del calendario del proyecto, el calendario específico de la tarea y cada asignación renovable imprescindible, con capacidad positiva en cada recurso. La duración transcurrida sin recursos imprescindibles avanza de forma continua. Cuando los exige, busca un tramo continuo compatible con todos sus calendarios. Un permiso explícito en una asignación permite calcularla fuera del calendario del recurso. La carga conserva el aviso si supera su capacidad.
- Las transiciones de la zona se obtienen mediante Intl y se resuelven al minuto. Una hora local inexistente se rechaza al editar. Para una hora repetida, la interfaz toma la primera ocurrencia y el reloj interno admite la segunda. Las franjas semanales consumen los minutos UTC efectivos, por lo que un turno de 22:00 a 04:00 en Madrid dura cinco o siete horas durante las transiciones indicadas en las pruebas. Se redondean los antiguos desfases de zona con segundos al minuto más próximo. Los resultados históricos y futuros sujetos a cambios legales necesitan la misma versión de datos de zona para reproducirse.
- Las tareas resumen toman el inicio más temprano y el fin más tardío de sus hijos. El trabajo o esfuerzo agregado exige datos en todos los hijos. El resumen admite jerarquía pero las dependencias, asignaciones y restricciones se aplican a hojas. Los hitos tienen duración cero y se sitúan en el instante exigido por el inicio, el vínculo o la restricción, incluido el cierre de un turno.

La búsqueda está acotada a 3.660 días naturales a cada lado del inicio y al rango general de fechas. El motor itera por días e intervalos y cachea las franjas consultadas. Las redes que agotan el presupuesto de exploración devuelven un conflicto. El plan puede guardarse con conflictos para corregirlo después.

## Dependencias, restricciones y holgura

FS exige que el inicio del sucesor sea mayor o igual que el fin del predecesor más el desfase. SS compara inicios, FF compara fines y SF compara el fin del sucesor con el inicio del predecesor. El desfase laboral cuenta franjas del calendario de proyecto. El transcurrido suma o resta minutos UTC. El cálculo sigue la red en orden topológico y respeta el borde exacto del hito.

| Restricción | Interpretación |
|---|---|
| ASAP · Lo antes posible | Primera posición factible desde el inicio del proyecto. |
| ALAP · Lo más tarde posible | Retrasa la tarea hasta la posición compatible con el fin obtenido y las fechas seleccionadas de sus sucesoras. |
| SNET, SNLT | Cota inferior o superior de inicio. |
| FNET, FNLT | Cota inferior o superior de fin. |
| MSO, MFO | Igualdad obligatoria del inicio o fin. |
| Fecha límite | Aviso si el fin calculado supera el plazo. |

Si una fecha exacta, un calendario o una precedencia dejan la tarea automática sin posición, la tarea muestra el conflicto y las sucesoras dependientes quedan pendientes. Una tarea manual conserva los dos instantes introducidos. Se avisa si incumple una condición o depende de una tarea sin fechas. La carga manual refleja los minutos solicitados para que las ausencias sean visibles. Un ciclo invalida el plan.

En un plan coherente, el pase hacia atrás calcula la última posición compatible con el fin obtenido. La holgura total es la diferencia entre inicios temprano y tardío, medida en la base temporal de la tarea. Las tareas automáticas con holgura cero se resaltan en el Gantt. Los hitos conservan su instante exacto aunque caigan en una pausa. El resultado habitual incluye disponibilidad y demoras aprobadas. La comparación de precedencias conserva el trabajo y las unidades, y retira del cálculo los calendarios de recursos y las demoras de nivelación. En inversa el tope es la entrega elegida y el inicio mínimo es opcional. Sin mínimo deducible la holgura total es indeterminada. Consulte [límites y preferencias](CHR-204-A.md).

## Tipos de tarea y trabajo

En una tarea con recursos renovables, el esfuerzo asignado es la suma del tiempo de ocupación de cada tramo multiplicado por su porcentaje de dedicación. Una hora al 50 % aporta 30 minutos de trabajo. El trabajo de entrada expresa la cantidad objetivo. En tareas dirigidas por este valor, la duración se calcula como `ceil(trabajo / suma de unidades)`. Se ocupa el último minuto completo y el esfuerzo reservado puede superar el trabajo objetivo por esa discretización.

| Tipo | Si cambian las asignaciones o dedicaciones | Si se edita la duración | Si se edita el trabajo |
|---|---|---|---|
| Duración fija | Conserva los minutos de duración y deriva esfuerzo. | Mantiene dedicaciones y ajusta esfuerzo. | Conserva duración y escala las dedicaciones renovables en su proporción previa. |
| Trabajo fijo | Conserva trabajo y calcula duración desde las unidades resultantes. | Conserva el objetivo y escala las dedicaciones renovables. | Cambia el objetivo y recalcula duración con las unidades actuales. |
| Unidades fijas | Usa las dedicaciones explícitas y aplica el último objetivo elegido de duración o trabajo. | Conserva las dedicaciones y vuelve a derivar trabajo desde duración. | Conserva las dedicaciones y deriva duración desde el trabajo indicado. |

Cambiar un calendario o una disponibilidad cambia los tramos y las fechas. Los minutos de duración laborable y la dedicación siguen la regla del tipo elegido. El tipo y la entrada editada determinan la hipótesis de redistribución, con una asignación porcentual uniforme por recurso. Los recursos añadidos se incorporan con la dedicación escrita. El redimensionamiento de unidades requiere asignaciones y magnitudes positivas.

Personas, equipos, instalaciones y servicios son renovables y admiten porcentaje de capacidad, calendario, ventanas de disponibilidad y tarifa horaria. El material es consumible y tiene cantidad, unidad y tarifa unitaria. Su cantidad se informa en el inicio previsto. Las tarifas se conservan como entrada para la fase económica. Un recurso sin asignaciones muestra carga sin datos y puede tener capacidad calculada.

## Carga y nivelación

Un barrido de inicios y fines integra, para cada recurso, la suma de dedicaciones, la capacidad y el exceso de ambas por tramo. Un 200 % durante una jornada de ocho horas con capacidad del 100 % equivale a 16 horas de demanda, 8 de capacidad y 8 de exceso. La disponibilidad temporal reemplaza la capacidad dentro de su ventana y nunca abre un calendario cerrado.

La heurística prueba demoras en los intervalos con conflicto, ordenados por fecha. Considera primero las tareas de menor prioridad, luego las de mayor holgura y su orden guardado en empates. Mantiene tareas manuales y restricciones exactas. Cada propuesta aceptada conserva la factibilidad temporal y reduce el exceso integrado. El número de intentos está acotado y la vista previa muestra el resultado residual. La comparación incluye el inicio y fin por tarea, los hitos y el plazo total. Aplicar guarda la demora como un campo separado de las restricciones, con revisión, linaje e identificador de operación. Cada demora puede retirarse en el inspector.

El alcance es un proyecto local y una heurística de demoras, con holgura calculada para el plan y sus calendarios. Quedan fuera la nivelación multiempresa, la optimización global, la división voluntaria de tareas por capacidad y la contabilidad. La documentación de Desktop confirma vínculos, calendarios, restricciones, holguras y vistas de uso. La ficha de ProjectLibre anuncia la nivelación automática en Cloud. La heurística de esta fase pertenece a Chronos. [Tareas en Desktop](https://projectlibre.com/projectlibre-documentation/tasks/) · [Recursos en Desktop](https://projectlibre.com/projectlibre-documentation/resources/) · [Desktop y Cloud](https://projectlibre.com/projectlibre-desktop/)

## PERT

El laboratorio académico conserva estimaciones y probabilidades para la red decimal diaria auditada. Las duraciones convertidas, los calendarios distintos, las restricciones exactas y la nivelación introducen condiciones que requieren otro modelo probabilístico. El cronograma por minutos muestra fechas deterministas. Conserva como notas las estimaciones importadas a ese cronograma.
