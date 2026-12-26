# Importar documentos en Chronos

## Preparar el material

| Formato | Datos que puedes revisar |
|---|---|
| XLSX | Hojas y tablas con cabeceras, tareas, fases, duración, predecesoras, fechas, responsables, PERT, esfuerzo y avance. Puedes asignar también tablas de recursos con capacidad, ausencias y tarifas. |
| DOCX | Títulos, párrafos, listas y tablas del cuerpo principal. Los textos seleccionados se guardan en la descripción del proyecto. Las tablas se asignan igual que las hojas de Excel. |
| CSV y TSV | Tablas UTF-8. CSV acepta el separador detectado y admite celdas entre comillas. |
| TXT y Markdown | Líneas, títulos y listas en UTF-8. Las reglas de duración en español también se aplican aquí. |
| XML (MSPDI) | Proyectos de ProjectLibre o MS Project en XML: calendarios, jornadas partidas/excepciones, tareas, resúmenes, hitos, dependencias `FS/SS/FF/SF`, recursos, asignaciones, costes, línea base 0 y seguimiento. Requiere confirmar zona horaria IANA antes de guardar. |
| Archivo portátil | JSON de proyecto, respaldo o borrador de Chronos. Los XLSX exportados por Chronos se reconocen y pueden abrirse como proyecto. Para trasladar el proyecto completo, usa el JSON. |

Ejemplo de tabla de tareas. Puedes añadir más columnas y asignarlas en la pantalla.

| Código | Tarea | Duración | Predecesoras | Responsable |
|---|---|---|---|---|
| A | Montaje | 3 días | | Equipo de planta |
| B | Verificación | 2 | A | |
| H | Entrega | 0 | B | |

- Usa códigos estables para reunir datos de una misma tarea procedentes de distintos documentos. Sin código, Chronos propone uno propio que puedes editar.
- En proyectos diarios, introduce duración en días enteros y usa `0` para un hito. También puedes proporcionar las estimaciones PERT `O`, `M` y `P`.
- Usa una celda vacía si la tarea carece de predecesoras. El código de la otra tarea crea una relación fin–inicio. Para otros enlaces puedes escribir `A(SS+2)` o asignar las columnas de tipo y retraso.
- Las fechas admiten `AAAA-MM-DD`, `DD/MM/AAAA` y valores de fecha de Excel. **Inicio mínimo** es una restricción de comienzo. **Fecha límite** conserva el plazo y permite detectar incumplimientos.
- Para un recurso, indica **Nombre del recurso** y **Capacidad (h/día)**. Puedes añadir **Tarifa por hora** y **Ausencias (fechas)**. Para asignarlo a una tarea, usa **Recurso asignado** y **Asignación (%)**. Una tarifa ausente permanece vacía. Los costes fijos y las tarifas de material quedan pendientes.

## Revisar y guardar

1. Pulsa **Importar documentos** en Inicio. Selecciona un libro, un Word o varios documentos a la vez.
2. Abre las hojas o tablas que necesites. Marca **Incluir tabla**, elige la fila de cabecera y comprueba la asignación. Una columna con datos requiere un campo o una omisión explícita.
3. Expande un documento de texto para elegir el contexto que quieras conservar. Mantén activadas sus propuestas de tareas si quieres incluirlas.
4. Elige un proyecto nuevo o existente. Para uno nuevo, indica el nombre, fecha de inicio y tipo. Los datos se interpretan con el calendario del proyecto de destino.
5. Pulsa **Revisar propuesta**. Cada campo muestra el origen y si procede de un valor explícito o de una inferencia. Las opciones incompatibles requieren una elección. Puedes corregir valores o excluir filas.
6. Pulsa **Validar propuesta**, atiende los errores y confirma con **Guardar y abrir cronograma**. Los proyectos por minutos abren la tabla y el Gantt coordinados. Los proyectos diarios abren su cronograma habitual.

![Asignación de columnas de un libro sintético](capturas-v2/02-asignacion.png)

**Añadir a un proyecto** incorpora tareas con códigos nuevos. Puedes conservar una fila del documento cambiando su código y revisando sus enlaces, o excluirla. Los enlaces a actividades existentes se pueden usar como predecesoras. La vista de revisión se prepara desde una versión concreta del proyecto. Si otra pestaña guardó antes, SQLite rechaza el cambio. Usa **Revisar con última revisión** y valida de nuevo con tus correcciones cargadas.

**Cancelar importación** descarta la propuesta antes de confirmar. Los documentos fuente se leen localmente y permanecen intactos. Las notas de cada tarea guardan las referencias de los valores incorporados o identifican una revisión manual.

## Cómo se interpreta el texto

Ejemplo reconocido: «El análisis durará dos días. Después se realizará el diseño durante tres días». Chronos propone dos tareas con las duraciones indicadas y un enlace fin–inicio, respaldado por la frase «Después». La revisión muestra el párrafo original. Una expresión aislada «Después…» requiere revisar el enlace si falta una tarea anterior inequívoca. Las frases que queden fuera de las reglas siguen disponibles como contexto.

![Valores de duración contradictorios entre Excel y Word](capturas-v2/03-contradiccion.png)

## Importar a un plan por minutos

- Elige **Profesional por horas** al crear el proyecto o selecciona uno por minutos como destino. Define la hora inicial y la zona antes de revisar los campos.
- Escribe `90 min`, `4 h`, `1 d` o `1 semana`. Una cabecera **Duración (horas)** aporta la unidad a las celdas numéricas. Un número en una columna genérica de duración usa días nominales del proyecto. Conserva los desfases en una columna separada con su unidad, por ejemplo `-30 min`.
- En Word y texto se reconocen frases acotadas como «El montaje requiere cuatro horas» o «La revisión comienza después del montaje y dura dos horas». Un horario como «El técnico trabaja de 08:00 a 14:00» aporta las franjas y exige revisar los días laborables. Un turno nocturno puede terminar al día siguiente.
- En una tabla de recursos puedes aportar **Horario**, **Días laborables**, **Capacidad (%)**, **Ausencias** y tarifa. Indica los días mediante números del 0 al 6, con 0 para el domingo. Una capacidad en h/día necesita horario explícito para crear la jornada. La asignación requiere identificar un recurso existente y declarar su dedicación.
- Las restricciones se indican con el código y una fecha y hora `AAAA-MM-DDTHH:mm` en la zona elegida. Una fecha límite de día completo vence al comenzar el día siguiente. Un valor de Excel con fracción compatible con minutos se conserva para restricciones de fecha y hora.
- Las contradicciones y los campos sin evidencia siguen sometidos a revisión. Las celdas, filas y párrafos que respaldan los valores se conservan en el plan. El avance y las estimaciones PERT se guardan como notas en esta modalidad.

## Límites

- Los resultados guardados en celdas con fórmulas van etiquetados. Un resultado ausente o erróneo requiere revisión. La lectura usa valores almacenados y mantiene inactivo el contenido del documento.
- Máximo de ocho documentos por operación, 16 MiB comprimidos o de texto en conjunto para una selección múltiple y 8 MiB por documento. Los JSON portátiles seleccionados de uno en uno admiten hasta 64 MiB sujetos a validación. Cada archivo se lee en un worker con 12 segundos de espera, límites internos de estructura y hasta 24 MiB de partes de Office descomprimidas.
- Las fórmulas y los estilos avanzados pueden requerir copiar valores o exportar CSV desde la aplicación de origen. Se conserva la ubicación de las celdas y el texto admitido. Los objetos incrustados, encabezados, pies, cajas de texto, vínculos y relaciones externas quedan fuera de la extracción.
- El importador de texto reconoce instrucciones acotadas en español y no calcula un plan con campos obligatorios pendientes. Los archivos binarios `.mpp`, `.pod`, `.pdf`, `.xls` y `.doc` antiguos no son compatibles directamente (exporta primero `.mpp` o `.pod` a **XML MSPDI** desde ProjectLibre o Microsoft Project). Los archivos XML ajenos a MSPDI o que contengan `DOCTYPE`, entidades externas o XSLT se rechazan por seguridad.

## Incorporar registros de gestión

Activa gestión y moneda en el proyecto por minutos de destino. En una hoja de Excel, tabla de Word o CSV, usa **ID de registro** y **Tipo de registro**. Cada fila debe identificar inequívocamente su tarea, si corresponde. Una fila de ejecución tiene fecha local explícita con hora. Las celdas aportan la evidencia y la propuesta se confirma junto al resto de la importación.

| Tipo de registro | Campos según la evidencia |
|---|---|
| Presupuesto | Código, Presupuesto, Coste fijo. |
| Tarifa | Recurso, Fecha del registro, Tarifa por hora o unidad según el tipo de recurso. |
| Horas | Código, Fecha del registro, Horas trabajadas, Recurso si consta. |
| Gasto | Código, Fecha del registro, Coste real, Clase de gasto. Valores `work`, `fixed`, `equipment`, `facility`, `material` y `service`. |
| Avance | Código, Fecha del registro, Avance, Estado de ejecución y fechas reales que consten. Valores `pending`, `active`, `blocked` y `done`. |
| Riesgo | Notas con la descripción, Probabilidad e Impacto de 1 a 5, responsable y código si constan. |
| Incidencia | Notas con la descripción, Fecha del registro, gravedad de 1 a 5, responsable e impactos si constan. |
| Entregable | Código, Entregable y Criterio de aceptación o Requisito si constan. |

Puedes usar el código o nombre inequívoco de una tarea en la columna Código. La moneda se toma del destino. Un ID de horas, gasto o avance ya incorporado con los mismos datos se omite. Los valores incompatibles requieren corregir el registro o la propuesta. El texto sobre trabajos futuros permanece como contexto o planificación. Los registros reales proceden de tablas con un tipo y fecha explícitos.
