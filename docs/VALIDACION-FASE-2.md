# Validación de Chronos 2.0 · Fase 2

Base de desarrollo `8954ef3bb90585b29fe37e73e83dc993b5625232`, árbol `f1c769e73c05589c61ee8b471ee3fb92a0871b60`. Candidato `2.0.0-dev.2`, probado el 4 de diciembre de 2026 con datos sintéticos.

## Comprobaciones reproducibles

~~~powershell
& ./scripts/with-v2-sandbox.ps1 -Check Build
& ./scripts/with-v2-sandbox.ps1 -Check Unit
& ./scripts/with-v2-sandbox.ps1 -Check E2EV1 -Browser '<ruta absoluta de Chrome>'
& ./scripts/with-v2-sandbox.ps1 -Check E2E -Browser '<ruta absoluta de Chrome>'
& ./scripts/with-v2-sandbox.ps1 -Check E2EPro -Browser '<ruta absoluta de Chrome>'
~~~

El ejecutor comprueba en un hijo las rutas de datos, SQLite, copias, marcador, temporales, cachés de Node y npm y destinos de descargas. La caché Angular y los artefactos quedan dentro del worktree. Los bancos comprueban mediante CDP que Chrome usa un perfil temporal. Las solicitudes de la aplicación se limitan al loopback y las restauraciones usan otra base sintética.

| Comprobación | Resultado |
|---|---|
| TypeScript y compilación Angular/Node | Correctas con Node 24.16.0. |
| Suite unitaria y de integración | 101 de 101. Incluye las 86 pruebas anteriores y 15 nuevas. Cero temporales sobrantes en la carpeta de la suite. |
| Histórico v1.3 | Siete recorridos con Chrome 158. Guardado, PERT/CPM, caída de red, borradores, concurrencia, EDT, PDF y XLSX. |
| Regresión de fase 1 | Seis grupos con Chrome 158. Entrada documental, revisión, conflicto entre pestañas, transporte, teclado móvil, 1.000 y 5.000 tareas. |
| Planificación profesional | Cuatro grupos con Chrome 158. Creación, turno, tareas, dependencias, recursos, sobrecarga, vista previa, cancelación, aplicación y línea base. Edición filtrada, reinicio de la base, JSON portátil y restauración en otro perfil. Importación, copia por minutos y apertura histórica. Escala de 20 a 5.000 tareas. |

Los casos manuales A–E cubren jornada partida, 8 horas de trabajo al 50 %, sobreasignación y nivelación a dos jornadas, festivo y fecha obligatoria imposible. Hay pruebas de ocho restricciones, enlaces y desfases, hitos, holguras, resúmenes, turnos sobre cambios de hora, calendarios disjuntos, recursos parciales, ausencia en una tarea manual, materiales y capacidad por franja. Un oráculo sencillo por minuto contrasta 160 tareas de cinco redes sembradas, con sus instantes esperados calculados independientemente. Las pruebas de almacenamiento rechazan una vista previa obsoleta y una escritura que sustituya el motor, y comprueban el reintento idempotente.

## Incidencias de la fase 1

- **Lanzamiento concurrente.** Se ejecutaron las pruebas del lanzador a la vez que los dos bancos de navegador, con sus límites originales y perfiles independientes. El timeout documentado en dev.1 no reapareció. La causa de aquel timeout sigue sin determinarse. El primer intento en el sandbox de escritorio sin permiso de loopback falló al abrir los servidores locales. La ejecución con loopback habilitado superó la suite.
- **Borradores y cuota.** Los bancos de 5.000 tareas verifican que la edición llega a SQLite y que la revisión queda estable. La regresión histórica conserva el escenario de caída de servidor y recuperación desde borrador. Una cuota agotada aún puede impedir proteger un borrador local. El editor por minutos evita escribir la caché completa en el momento de la edición si ya hay un borrador protegido. Actualiza la caché al confirmar SQLite.
- **Coste visual y memoria.** Las vistas mantienen la virtualización. La tabla histórica montó 46 filas y el cronograma por minutos hasta 30. La edición por minutos conserva la referencia del plan ya calculado cuando SQLite confirma sus mismos datos.

## Rendimiento del candidato

Medición puntual con datos sintéticos y Chrome 158 sin GPU. El renderizador se ralentizó 4× en el banco por tamaños y V8 usó un límite de heap antiguo de 512 MiB. El cálculo Node se midió sin esa ralentización. La serie profesional usa tareas de 15 minutos, un recurso, una cadena y un solapamiento inicial. El tiempo de apertura incluye navegación, lectura y primer render visible. La respuesta visual mide dos fotogramas desde el evento de edición. La confirmación de SQLite se mide desde el mismo evento.

| Tareas | Motor | Carga | Nivelación | Abrir plan | Manejador de edición | Dos fotogramas | Confirmar SQLite |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | 0,80 ms | 0,81 ms | 1,91 ms | 421 ms | 8,5 ms | 32,7 ms | 57,7 ms |
| 100 | 0,94 ms | 0,34 ms | 3,26 ms | 604 ms | 12,1 ms | 48,1 ms | 86,9 ms |
| 350 | 3,20 ms | 0,89 ms | 10,55 ms | 647 ms | 20,7 ms | 75,5 ms | 222,9 ms |
| 1.000 | 6,63 ms | 2,10 ms | 23,03 ms | 669 ms | 27,8 ms | 107,6 ms | 224,6 ms |
| 5.000 | 29,84 ms | 6,80 ms | 111,01 ms | 897 ms | 98,3 ms | 352,5 ms | 776,3 ms |

El servidor de prueba estuvo listo en 106 ms y la primera pantalla en 590 ms desde su creación directa, incluyendo el navegador. La prueba del lanzador comprueba el uso de artefactos preparados. La revisión de un CSV de dos tareas en el navegador tomó 187 ms y la descarga de un JSON pequeño 134 ms. A 5.000 tareas, serializar el JSON en Node tomó 7,5 ms e insertar en SQLite 10,9 ms. El banco de regresión concurrente midió 110 ms para leer el XLSX y el DOCX sintéticos.

Tras el guardado grande se observaron 265 MiB de Node (servidor y banco) y 651 MiB de *working set* de los procesos de Chrome. Las páginas compartidas pueden contarse en varios procesos. El consumo agregado durante los dos segundos posteriores al último guardado fue de 1.976 ms de CPU. Esa ventana incluye trabajo posterior a la edición y solo aproxima el reposo. En el banco de regresión concurrente, la tabla histórica de 5.000 tareas tardó 549 ms hasta dos fotogramas y empleó 1.042 MiB sumados de Node y Chrome. En dev.1 fueron 433 ms y 1.012 MiB en su escenario. La concurrencia del banco de regresión condiciona la comparación.

El objetivo de 50 ms se cumple para el manejador profesional hasta 1.000 tareas en esta muestra. La latencia visual supera 50 ms desde la muestra de 350 tareas bajo ralentización. El plan de 5.000 se conserva y permite editar la última fila, con latencia perceptible. La validación en el Ryzen 5 de 8 GB y el intercambio directo con ProjectLibre Desktop siguen pendientes. Queda pendiente una auditoría de accesibilidad completa. Los recorridos automatizados cubren teclado, controles y ancho móvil.

[Datos del banco profesional](validacion-v2-fase2-e2e.json) · [Referencia de dev.1](VALIDACION-FASE-1.md) · [Semántica y límites](MOTOR-PROFESIONAL.md)

## Capturas reales con datos sintéticos

- [Escala horaria y sobreasignación](capturas-v2-fase2/01-plan-por-horas.png)
- [Carga y vista previa de la nivelación](capturas-v2-fase2/02-nivelacion.png)
- [Plan restaurado en ventana móvil de 420 píxeles](capturas-v2-fase2/03-plan-movil.png)
