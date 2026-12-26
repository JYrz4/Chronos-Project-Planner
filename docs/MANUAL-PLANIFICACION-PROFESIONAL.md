# Planificar por horas con Chronos

## Crear el cronograma

1. En **Inicio**, elige **Nuevo plan por horas**. Indica el nombre, dirección, fecha y hora de inicio o fin y zona horaria. `Europe/Madrid` es la propuesta inicial y puedes cambiarla al crear el proyecto.
2. En **Cronograma**, escribe el nombre de la tarea y elige su duración en minutos, horas, días o semanas. Una duración cero crea un hito.
3. Selecciona la fila o la barra. Introduce el responsable y, si tienes una fecha de inicio mínima, indícala en el inspector. Utiliza **Dependencias** para indicar la predecesora y la relación, por ejemplo **Fin a inicio (FS)**.
4. Abre **Calendarios y recursos** para ajustar el horario, registrar festivos o crear un calendario reutilizable. Para una jornada partida escribe `08:00–12:00, 13:00–17:00`. Usa `22:00–06:00` para un turno nocturno. Guarda una excepción sin franjas para marcar una ausencia.
5. Crea el recurso en ese mismo panel. Vuelve a la tarea y usa **Asignaciones** para introducir su dedicación o la cantidad de material.

La tabla y el Gantt comparten la selección. Puedes editar el nombre en la fila, filtrar por nombre o responsable y saltar a la fecha de la tarea seleccionada. La rejilla permite desplazarse con teclado. La escala y las columnas activas se recuerdan en el navegador.

![Plan de taller con tres tareas sintéticas y escala horaria](capturas-v2-fase2/01-plan-por-horas.png)

## Ajustar un plan en nivel Profesional

**Profesional** habilita columnas, orden, agrupación por responsable, jerarquía, carga y línea base. Puedes volver a **Sencillo** en cualquier momento. Ambos niveles guardan el mismo proyecto.

- En el inspector, abre **Duración, trabajo y restricciones** para cambiar la base temporal o el tipo de tarea. Introduce magnitudes como `90 min`, `4 h` o `1 semana`. Una dedicación del 50 % aporta media hora de trabajo por hora de tarea. Selecciona **Trabajo fijo** cuando debas mantener el objetivo de trabajo al variar la capacidad.
- Para planificar manualmente, completa el inicio y fin manuales. Vacía los dos campos para volver a planificar automáticamente. Una restricción **Debe comenzar el** fija el inicio exacto de una tarea automática. **Fecha límite** avisa si se supera el plazo.
- Elige horario, fecha de referencia y **Capturar línea base** para comparar fechas. La barra fina corresponde a las fechas capturadas y las tareas críticas se resaltan en burdeos.
- Usa **Ver carga** para comparar dedicación y capacidad por intervalo. Selecciona **Previsualizar nivelación** para ver las demoras y los hitos afectados. Puedes cancelar o aplicar. Si otra pestaña guardó antes, regresa a la revisión vigente y vuelve a calcular.

![Comparación de fechas y sobrecarga antes y después de la nivelación](capturas-v2-fase2/02-nivelacion.png)

## Guardar, exportar y recuperar

Cada edición aplicada se confirma en SQLite. El indicador de la cabecera muestra si el guardado se completó. Ante un fallo, revisa **Borradores** y compara con la revisión guardada.

- **Exportar JSON** conserva el contrato y todas las entradas del proyecto. En **Herramientas → Informes y Copias** puedes descargar o restaurar una copia completa.
- En **Importar documentos**, elige el proyecto por horas como destino o crea uno con el tipo **Profesional por horas**. Revisa las unidades, el origen de cada valor y las contradicciones antes de guardar. [Importación documental](IMPORTACION-DOCUMENTAL.md)
- Para abrir un proyecto académico o diario, elige su vista habitual. **Previsualizar conversión** en Inicio enseña cómo quedaría una copia por minutos. El original conserva sus resultados y se puede seguir editando.

![Cronograma profesional en una ventana estrecha](capturas-v2-fase2/03-plan-movil.png)

## Programar desde una entrega

En **Dirección del plan**, selecciona **Fin** e indica el objetivo en la zona del proyecto. Si además está prohibido empezar antes de una fecha, indica el inicio de referencia y activa **Exigir inicio mínimo**. Sin esa marca se puede comenzar antes del inicio anterior. El objetivo admite terminar antes, por ejemplo el viernes si la entrega cae en domingo. Un hito MFO fija un instante exacto.

Al convertir, revisa la casilla de adaptación de preferencias. Las nuevas tareas inversas se sitúan lo más tarde posible (ALAP). Para adelantar una tarea al primer hueco (ASAP), proporciona un mínimo de proyecto o una cota deducible de su red. Mantener ASAP sin ninguna cota puede bloquear el cambio. Las fechas manuales y restricciones fechadas se mantienen.

Pulsa **Previsualizar dirección**. Comprueba tareas, fin, avisos y, con gestión activa, coste previsto. **Cancelar cambio** descarta la propuesta. **Confirmar dirección** guarda un único cambio reversible. En la interfaz profesional usa Deshacer o Rehacer. Para volver a planificar desde inicio, elige Inicio y revisa la fecha de referencia. Los límites SNLT creados al arrastrar siguen vigentes hasta que los edites.

En Desfase, `-25%` sobre una predecesora de dos horas guarda un adelanto de 30 minutos. No se vuelve a escalar al editar la duración. Elige la base de tiempo del enlace. Guarda JSON o copia completa para conservar semántica e historia. Consulta el [alcance y las pruebas](CHR-204-A.md).
