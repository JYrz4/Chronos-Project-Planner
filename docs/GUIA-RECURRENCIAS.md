# Plan por horas · Recurrencias

## Programar una serie

1. Abre un proyecto por minutos. En **Plan por horas → Recurrencias** elige **Nueva serie**. Si entras desde el símbolo de una fila, el selector mostrará su serie.
2. Escribe el título, la duración (cero para hitos), la base de tiempo, el responsable y la primera fecha admisible en la zona del proyecto. En planificación inversa cambia el valor inicial, que propone el objetivo de fin, por el comienzo de la serie.
3. Selecciona la frecuencia y el intervalo. Para el segundo martes de cada dos meses elige **Mensual**, intervalo **2**, **Segundo**, **Martes**. El primer mes se cuenta desde la fecha de comienzo. Para una semana alterna selecciona **Semanal**, intervalo **2** y marca los días.
4. Termina por cantidad o por fecha inclusiva. En los campos de excepciones escribe fechas como `2026-03-10, 2026-04-14`. Las adicionales usan la misma hora. Las exclusiones tienen prioridad y consumen una posición del recuento. Una fecha adicional puede aumentar el total.
5. Elige la política de inicio y el calendario. Añade cada recurso con su dedicación en porcentaje o cantidad de material. Para cambiar una dedicación, quita el recurso de la plantilla y vuelve a añadirlo.
6. Pulsa **Revisar recurrencia**. Comprueba las fechas nominales, los inicios previstos, las excepciones, las retiradas y los avisos de carga. Usa **Anterior** y **Siguiente** para revisar la lista. **Confirmar serie** aplica el conjunto. **Cancelar propuesta** deja el plan intacto y permite ajustar el formulario. Cierra el editor para descartar el formulario.

![Editor con plantilla y recurso](screenshots/chr204b-editor-1280.png)
![Comparación de fechas antes de confirmar](screenshots/chr204b-preview-1280.png)

## Interpretar las fechas

- **Primer hueco desde la fecha** admite desplazamientos por calendario o precedencias. Un sábado y un domingo podrían acabar juntos el lunes. Revisa la carga. Chronos no nivela la serie automáticamente.
- **Exigir hora exacta** impone una restricción de comienzo obligatorio. Un festivo, una dependencia o el fin objetivo pueden impedir confirmar.
- **Omitir si está cerrado** comprueba la apertura en el minuto nominal al aplicar la regla. La omisión cuenta para la cantidad. Revisa la regla de nuevo tras cambiar horarios o disponibilidad. La omisión no garantiza que toda la duración quepa en esa jornada.
- Un mes sin día 31, un quinto lunes inexistente o un 29 de febrero inexistente se saltan sin consumir cantidad. Una hora que desaparece durante el cambio horario se omite con aviso. Si es el inicio explícito o una fecha añadida, elige una hora válida. Para una hora repetida indica si quieres la primera o la segunda.

## Modificar, terminar o copiar

Despliega el resumen con su botón. **↻** identifica la serie y las ocurrencias ordinarias. **⊘** señala una excepción. Usa Tab y Enter para abrir la edición desde una fila. También puedes buscar por fecha nominal en formato `AAAA-MM-DD`, título o responsable. El filtro permite ver coincidencias aunque el grupo esté plegado. El selector agrupa las fechas largas en bloques de 50.

![Serie en el cronograma con una excepción](screenshots/chr204b-grid-1366.png)

- **Sólo esta ocurrencia** permite cambiar título, duración e inicio fijo. Usa el inspector de la fila para asignaciones individuales, trabajo, manuales y restricciones. Cambiar la fecha efectiva de esa fila conserva su identidad nominal.
- **Esta y las futuras** sustituye el tramo desde la fecha nominal elegida. Revisa la cantidad restante, que se propone según las ocurrencias activas. Un cambio de frecuencia puede retirar fechas y crear otras.
- **Toda la serie** propone la regla más reciente. Si ya hay tramos, comprueba el comienzo y el final antes de unificarlos. Las diferencias individuales se respetan por defecto. Marca la sustitución sólo si aceptas reemplazar los campos heredables y retirar excepciones que ya no coincidan. Las referencias protegidas siguen bloqueadas.
- **Cancelar ocurrencia** conserva la cancelación aunque la regla vuelva a incluir esa fecha. Puedes deshacer la operación mientras permanezca en el historial. **Finalizar desde esta fecha** deja las fechas anteriores y cierra la serie. **Retirar toda la serie** retira las filas activas. Las series cerradas siguen accesibles desde el selector para reabrirlas. **Duplicar** crea tareas independientes.
- Si una tarea tiene enlaces, gastos, avances, compromisos, riesgos o líneas base, conserva la ocurrencia y cambia sólo un tramo posterior libre de referencias. El botón de confirmación queda bloqueado ante conflictos. Si otra pestaña guardó cambios, vuelve a abrir el editor sobre la revisión actual.

![Protección de una ocurrencia con gestión](screenshots/chr204b-protected.png)

## Trasladar y recuperar

Usa **Exportar JSON** para trasladar el proyecto a una versión compatible. Para recuperar la instalación conserva también las copias verificadas. Antes de actualizar, guarda una copia legible por la versión anterior. Los lectores antiguos pueden rechazar el motor v3. XML MSPDI publica las tareas activas con inicios fijos. CSV, XLSX e informes permiten consultar filas. Para editar la serie completa conserva el JSON.

Consulta los [límites y pruebas de CHR-204-B](CHR-204-B.md).
