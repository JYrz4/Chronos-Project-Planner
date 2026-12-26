# Control económico y valor ganado

## Datos y fuentes

Un proyecto por horas pasa al modelo `4` cuando se activa **Gestión**. El campo `management.version: 1` contiene la fecha de estado, moneda, ejecución, economía y registros de gestión. Se conserva la versión del motor de minutos, incluida [la dirección inversa](CHR-204-A.md). Los proyectos diarios y los planes del modelo `3` se abren con sus contratos anteriores. Los registros se guardan en la misma transacción del proyecto y viajan en el JSON y las copias.

| Magnitud | Fuente |
|---|---|
| Fechas, trabajo previsto, dedicaciones | Plan profesional y sus calendarios, en minutos. |
| Avance físico, estado y fechas reales | Última observación de avance efectiva hasta la fecha de estado. Una terminación requiere el 100 % y ambas fechas reales. |
| Horas reales | Suma de partes vigentes hasta la fecha de estado. Cada parte identifica el recurso cuando consta. |
| Trabajo y duración restantes | Última estimación de pendientes. Una tarea terminada tiene cero pendiente. |
| Gasto real | Suma de gastos vigentes registrados. El valor cero requiere un registro. |
| Compromisos | Importes registrados aparte. Cada gasto asociado reduce lo pendiente del compromiso hasta un mínimo de cero. |
| Plan actualizado | Previsión confirmada de trabajo pendiente, con las fechas de estado y aprobación de esa propuesta. |

Cada registro tiene identificador, instante efectivo, fecha de registro y referencia. Una corrección crea un registro nuevo que sustituye al anterior. Conserva la cadena de modificaciones. Los informes retrospectivos muestran los datos efectivos hasta la fecha elegida con las correcciones conocidas en el momento de la consulta. Cambiar la fecha de estado carece de efectos sobre el avance. Las horas y los gastos son registros separados.

## Moneda y costes

- La moneda elegida se conserva para el proyecto. El importe persistido es un entero en la unidad menor de la moneda, por ejemplo céntimos en EUR. La precisión de entrada usa las cifras decimales de la moneda que reconoce Intl. Los importes se escriben sin separadores de miles.
- El coste previsto integra minutos de cada asignación renovable por la dedicación y la tarifa del periodo. Para materiales multiplica cantidad por tarifa vigente en el inicio previsto. Añade el coste fijo previsto. Cada tarea se redondea una vez a su unidad menor, al entero más próximo y con los medios alejándose de cero. Los productos de tarifa se calculan con enteros ampliados. Las cantidades y dedicaciones se expresan a seis decimales en ese cálculo.
- La tarifa introducida en Recursos actúa como valor inicial disponible, con la precisión de la moneda. Una tarifa con fecha sustituye ese valor para los intervalos posteriores. Una tarifa ausente deja el coste previsto sin dato cuando se consume el recurso correspondiente.
- El presupuesto explícito de tarea tiene precedencia en BAC. En su ausencia se usa el coste planificado, si puede calcularse. Una partida con importe conocido cero se registra como cero. Los gastos históricos guardan el importe introducido y su origen. Los abonos usan importes negativos con una referencia.
- La cartera presenta el gasto registrado de sus proyectos visibles por moneda y excluye las simulaciones de esos totales. No aplica conversiones. El módulo sirve para control presupuestario del proyecto.

## Líneas base

Cada captura conserva calendario y zona, plan, identificadores, asignaciones, recursos, tarifas, presupuestos y los intervalos resueltos de cada tarea hoja. Capturar otra línea base deja activa la que ya estaba seleccionada. Cambiar el plan, sus recursos o sus precios conserva las entradas de la captura. El servidor comprueba esa inmutabilidad en las escrituras sobre la misma revisión y linaje.

La distribución del presupuesto de una tarea es proporcional a los minutos de sus intervalos resueltos. El presupuesto de un hito se reconoce completo en su instante. La agenda puede mostrar la línea base anterior junto con ejecución, planificación actual y previsión aprobada. El informe de alcance identifica altas, bajas y modificaciones por ID.

## Indicadores

| Indicador | Cálculo |
|---|---|
| BAC | Suma del presupuesto de las hojas capturadas. |
| PV | Presupuesto distribuido hasta la fecha de estado. |
| EV | Suma del presupuesto de cada hoja por su avance físico vigente. El avance se representa en centésimas de punto porcentual. |
| AC | Gasto registrado hasta la fecha de estado para las tareas de la captura. |
| SV y CV | EV − PV y EV − AC. SV se expresa en dinero. |
| SPI y CPI | EV / PV y EV / AC, con denominador positivo. |
| EAC | BAC / CPI cuando CPI es positivo. Se redondea el resultado monetario final. |
| ETC y VAC | EAC − AC y BAC − EAC. |

PV y EV se redondean por tarea antes de sumar. Las tareas resumen se excluyen. Las tareas añadidas después de capturar se muestran como cambios de alcance y sus gastos entran en el gasto registrado del proyecto. Las tareas retiradas permanecen en la línea base. Borrar una tarea del plan conserva sus registros. EV necesita una observación para cada tarea con presupuesto positivo. AC exige un importe confirmado, incluido cero, para cada tarea de la referencia. Las métricas dependientes quedan en **No disponible** con datos faltantes, límites de precisión o denominadores inválidos.

Ejemplo comprobado en euros. Un BAC de 10.000, PV de 5.000, EV de 4.000 y AC de 5.500 generan SV de −1.000, CV de −1.500, SPI de 0,8 y CPI de aproximadamente 0,7273. EAC es 13.750, ETC 8.250 y VAC −3.750.

La previsión supone que se mantiene la eficiencia económica observada. La gráfica distingue la línea planificada, los puntos en fechas con registros y la trayectoria proyectada. La documentación oficial confirma líneas base y seguimiento de costes en Desktop. El laboratorio de EVM de ProjectLibre Academy describe Cloud. Chronos aplica sus propias reglas de avance físico, evidencias y disponibilidad de costes. [ProjectLibre Desktop](https://projectlibre.com/projectlibre-documentation/tasks/) · [EVM en ProjectLibre Cloud](https://projectlibre.com/academy/performance-management-earned-value/) · [Definiciones y guías de EVM](https://www.acq.osd.mil/asda/dpc/api/ipm/ipm-definitions.html)
