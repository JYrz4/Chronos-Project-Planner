# Arquitectura técnica de Chronos v1.3

## Núcleo, aplicación y proceso local

`engine/` es TypeScript compartido por Angular, `node:http` y la suite de Node. Tabla conserva su entrada sin validar y calcula la vista previa sobre un proyecto derivado. Al confirmar, aplica las hojas editadas sobre el modelo existente. Gantt y PERT consumen el mismo estado guardado del almacén. Gantt virtualiza las filas. Bienvenida, Espacios e Informes usan el mismo importador (`ImportService`), y los libros XLSX se procesan siempre en un worker con límite de 12 s.

El servidor escucha en loopback. Valida Host y Origin en todas las rutas. La interfaz obtiene en `/api/session` un token de la instancia que se exige en las mutaciones. El servidor no habilita CORS. Las peticiones directas desde otro proceso local siguen dentro del modelo de confianza de la sesión de Windows. La CSP limita scripts al origen de Chronos.

## Almacenamiento y recuperación

SQLite habilita WAL y `synchronous=FULL`. Cada proyecto tiene un contador de revisión y un linaje, un UUID opaco que se renueva al insertar y al restaurar. Las actualizaciones exigen las dos cosas. El identificador `X-Chronos-Operation` hace idempotente el reintento de una respuesta perdida. Tras borrar y recuperar un proyecto, su revisión avanza. Las escrituras del navegador se serializan por proyecto. BroadcastChannel avisa a las otras pestañas, mientras SQLite decide si la revisión es vigente.

Los borradores del navegador se identifican por pestaña, proyecto y edición. Incluyen las filas sin validar de Tabla y solo se eliminan al confirmar exactamente esa edición o al descartarlos explícitamente. La separación por origen de Web Storage impide acceder automáticamente desde otro puerto. El borrador portátil JSON permite cambiar de origen con intervención del usuario.

Al migrar v1.0, `VACUUM INTO` crea un snapshot de SQLite que incluye páginas comprometidas del WAL. Se verifican la integridad y las huellas deterministas de proyectos, papelera y ajustes antes de publicar en el mismo volumen. El estado de migración permite reintentar tras una interrupción. Un destino anterior distinto se conserva para revisión. La aplicación comprueba el puerto conocido de v1.0 antes de migrar. Si v1.0 utiliza otro puerto, ciérralo también antes de iniciar la actualización.

## Copias y lanzador

Las operaciones de papelera y restauración usan transacciones. El paquete `chronos-backup/v2` incluye proyectos, papelera y preferencias portátiles. Se excluyen secretos, estado de sesión y rutas de la instalación. Una copia en disco se escribe por destino y se vuelve a leer antes de marcarla verificada. La retención comprueba una firma de propiedad del perfil. Las copias anteriores sin esa firma permanecen disponibles para restaurar.

**Retención y restauración (v1.3).**

- La retención es escalonada: 10 recientes, 24 horarias, 7 diarias y 4 semanales.
- Las copias manuales y previas a restaurar no se podan. Reducir la retención exige confirmación.
- Los ajustes que trae un paquete no se aplican nunca.
- La verificación usa el mismo contrato que la restauración.
- La vista previa clasifica los proyectos en nuevos, idénticos, en conflicto o no restaurables. Una restauración parcial requiere confirmación, y en caso de conflicto se elige conservar ambos, omitir o reemplazar.
- La descarga completa se divide en partes restaurables de 64 MiB como máximo.

## Integridad y recuperación (v1.3)

- Una fila ilegible se aparta a una tabla de cuarentena que conserva su texto. Las demás operaciones siguen disponibles.
- `inspect()` distingue tres niveles de integridad: física (`quick_check`), lógica (validación) y restaurable.
- Si la base principal está dañada, el servidor se detiene con código 3 y explica los pasos de recuperación.
- `npm run recover` diagnostica y lista las copias. Con `--set-aside --confirm` aparta el archivo sin borrarlo. Con `--remigrate-v10 --confirm` autoriza otra migración de v1.0 cuando el destino publicado ha desaparecido; sin esa orden, la migración queda bloqueada.

## Estado de edición en el navegador (v1.3)

- El estado de guardado es por proyecto. El selector marca los proyectos con cambios sin confirmar.
- La Tabla y los campos de texto del inspector se registran como editores pendientes. Cambiar de proyecto o cerrar los vacía antes; si no se pueden guardar, el usuario decide y el borrador se conserva.
- Todo cambio se valida antes de aplicarse. El cálculo del plan está protegido y su error se muestra sin bloquear la interfaz.

El lanzador valida el manifiesto de fuentes, build y dependencias antes de abrir un servidor. Usa bloqueos de SQLite sin datos académicos para serializar el arranque y evitar instancias simultáneas del mismo perfil. El escritor de runtime publica PID, perfil, versión, puerto y un identificador de instancia. El lanzador confirma esos campos mediante la API de salud antes de reusar un servidor.

Ctrl+C solicita apagado cooperativo. El servidor deja de aceptar peticiones, intenta terminar la copia pendiente, cierra SQLite y retira su marcador. Una terminación abrupta puede omitir los pasos de cierre. Las rutas `CHRONOS_DATA_DIR`, `CHRONOS_DB_PATH`, `CHRONOS_BACKUP_DIR` y `CHRONOS_RUNTIME_FILE` permiten separar almacenamiento y pruebas.

[SQLite VACUUM INTO](https://sqlite.org/lang_vacuum.html#vacuuminto)
