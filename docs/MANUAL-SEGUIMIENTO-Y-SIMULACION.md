# Seguimiento y simulación laboral

## Registrar el trabajo

1. Abre un plan por horas y entra en **Seguimiento del plan**. Al activar gestión, elige la moneda y la fecha inicial de estado.
2. En **Ejecución**, selecciona una tarea por nombre, fecha o columna del tablero. **Mis tareas por responsable** filtra por el responsable guardado en el plan.
3. Usa **Registrar avance** para indicar el estado, el porcentaje físico y las fechas reales conocidas. Usa **Registrar horas** para un parte de trabajo y **Registrar gasto** para un importe confirmado. Introduce la fecha efectiva de cada registro.
4. Abre **Historial de ejecución** para corregir un registro y consultar sus referencias. **Notas, comprobación y entregables** conserva observaciones y decisiones de aceptación por separado del porcentaje físico.
5. Cambia la **Fecha de estado** para consultar otro momento. Mantén disponible el historial aunque cambies de fecha o archives el proyecto.

**Profesional** habilita economía y previsión. Introduce presupuesto o costes fijos desde **Economía**. Las tarifas se aplican por hora renovable o unidad de material. Un pedido pendiente puede asociarse después a un gasto. Captura una línea base económica para habilitar el valor ganado y consultar cambios de alcance.

![Indicadores económicos con presupuesto y gastos sintéticos](capturas-v2-fase3/01-economia.png)

## Replanificar y resolver incidencias

- Registra duración o trabajo restante para las tareas iniciadas. En **Previsualizar trabajo pendiente**, compara el fin actual y el propuesto. Al confirmar, las fechas actualizadas aparecen junto al plan y las fechas reales. Las restricciones y dependencias de una tarea iniciada se contrastan con sus anclas reales.
- Abre **Registros del proyecto** para riesgos, incidencias y cambios. Valora probabilidad e impacto del riesgo de 1 a 5 y ajusta los umbrales de la matriz. Las decisiones de cambio guardan su situación, justificación, impacto y estado.
- El impacto de una incidencia queda como observación. Puedes previsualizar una consecuencia sobre una tarea vinculada y confirmar una demora o variación de coste fijo previsto. Las fechas reales quedan protegidas y los gastos se registran desde Ejecución.
- En la ficha de cartera indica programa, agrupación, prioridad y fecha límite. **Inicio → Cartera** permite filtrar y abrir proyectos, incluidos los archivados al habilitar su vista.

## Simular una alternativa

1. Usa **Escenarios → Crear escenario** para copiar un proyecto confirmado o una línea base. También puedes iniciar un escenario vacío o con un ejemplo en **Inicio → Más formas de empezar → Nuevo escenario laboral**.
2. Ajusta el **Reloj simulado** y elige una acción. Para una ausencia, selecciona el recurso y el intervalo local. Puedes ensayar fallos de equipo, retrasos, cambios de tarifa, nuevas tareas, límites, dependencias, asignaciones, duración o una finalización anticipada.
3. Previsualiza el efecto y confirma para modificar la copia. **Comparar resultados** muestra la referencia capturada y permite añadir otras alternativas. La referencia de origen sigue disponible aunque se archive o retire el proyecto original.

![Comparación de un escenario de ausencia con su proyecto de origen](capturas-v2-fase3/02-escenario.png)

## Guardar y recuperar

Espera **Guardado en SQLite** después de confirmar. El JSON del cronograma incluye la gestión y el historial de simulación. Para trasladar varios proyectos, descarga una copia completa desde **Herramientas → Informes y Copias** y restaura primero en otro perfil. Si se interrumpe una escritura, usa **Recuperar cambios** o compara el borrador con SQLite.

![Seguimiento tras restaurar datos sintéticos en una ventana estrecha](capturas-v2-fase3/03-seguimiento-movil.png)
