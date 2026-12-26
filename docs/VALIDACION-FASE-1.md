# Validación de Chronos 2.0 · Fase 1

Base estable verificada `b7ef38a8acb973e7f277e5abd2901aef8d77a188`, árbol `1ccb8deded8b3dfd5a6ab3c9da898911d7b09da5`. Trabajo realizado en un worktree de `chronos-v2` con un perfil de instalación independiente.

## Comprobaciones reproducibles

Ejecuta los comandos por separado desde el worktree preparado. Usa la ruta del ejecutable Chrome/Edge disponible en el equipo.

```powershell
& ./scripts/with-v2-sandbox.ps1 -Check Build
& ./scripts/with-v2-sandbox.ps1 -Check Unit
& ./scripts/with-v2-sandbox.ps1 -Check E2EV1 -Browser 'C:\Program Files\Google\Chrome\Application\chrome.exe'
& ./scripts/with-v2-sandbox.ps1 -Check E2E -Browser 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

El ejecutor crea una carpeta exclusiva fuera del repositorio y comprueba, también en un hijo, las rutas de los cuatro ajustes `CHRONOS_*`, los temporales del sistema, npm y la caché de Node. La caché de Angular y los artefactos compilados se resuelven dentro del worktree. El recorrido nuevo confirma el perfil temporal de Chrome por CDP. La ejecución de navegador usa únicamente proyectos y documentos sintéticos, bloquea solicitudes ajenas al servidor local y conserva las evidencias en el sandbox.

| Comprobación | Resultado |
|---|---|
| TypeScript y producción Angular/Node | Compilación correcta en Node 24.16.0. |
| Suite unitaria y de integración | 86 de 86 en ejecución aislada, 79 de regresión y 7 nuevas. Cero temporales sobrantes en la carpeta de la suite. |
| Regresión de navegador v1.3 | Siete recorridos y cuatro tamaños hasta 1.000 tareas. Conserva borradores, concurrencia, caída de red, EDT, PDF y XLSX propios. |
| Recorrido documental y usabilidad | Seis grupos automatizados. Creación, simulación y nivel visual, cancelación, archivos dañados o excesivos, XLSX y DOCX combinados, contradicciones, campos faltantes, Gantt, ampliación y conflicto de revisión, traslado a otro perfil, navegación móvil por teclado y carga de 1.000/5.000 tareas. |

El banco histórico ahora baja al último índice lógico de las tablas virtuales antes de comprobar esa fila. Se conservaron los escenarios y criterios de guardado y exportación. Una ejecución simultánea de unitarias y bancos de navegador agotó la espera del mensaje de la segunda instancia del lanzador. La suite ejecutada sola pasó. La causa de aquel tiempo agotado quedó sin identificar.

## Rendimiento

Chrome 158 sin GPU, renderizador limitado a 4× de ralentización de CPU durante la carga grande y heap antiguo de V8 limitado a 512 MiB. La prueba se realizó en el equipo disponible. El ajuste de V8 limita parte de la memoria del navegador. La referencia física del Ryzen 5 con 8 GB sigue pendiente.

En un recorrido aislado, el servidor local de prueba estuvo listo en 9 ms y el inicio de la interfaz desde la creación directa del servidor tardó 380 ms, incluyendo Chrome. El banco anterior comprueba por separado que el lanzador encuentra y reutiliza artefactos preparados.

| Carga sintética | Abrir tabla | Filas montadas | Manejador de edición | Edición a dos fotogramas | Autoguardado después de la edición |
|---:|---:|---:|---:|---:|---:|
| 1.000 tareas | 538 ms | 46 | 13,5 ms | 111,7 ms | 1.346 ms |
| 5.000 tareas | 1.967 ms | 46 | 31,9 ms | 433,2 ms | 2.841 ms |

La lectura del libro y el Word sintéticos tardó 75 ms. Confirmar y abrir el Gantt tardó 63 ms. El uso de CPU agregado durante los dos segundos posteriores a la última comprobación fue de 2.399 ms. La ventana incluye el trabajo de fondo posterior al guardado. Se observaron 303 MiB de Node (incluye servidor y banco) y 709 MiB de *working set* sumado de Chrome. Las páginas compartidas pueden contarse en más de un proceso. La latencia visible con CPU ralentizada supera 50 ms y la memoria medida a 5.000 tareas queda cerca del objetivo de 1 GiB.

[Resultados del banco de fase 1](validacion-v2-e2e.json) · [Resultados de la regresión](validacion-v2-regresion.json).

En la primera ejecución de 5.000 tareas, la cuota de almacenamiento del navegador dejó la Tabla sin una referencia de borrador y la vista programó guardados repetidos. La Tabla ahora distingue las ediciones pendientes de la disponibilidad de un borrador persistido. El banco obliga a que una edición genere exactamente una revisión y que el valor se mantenga estable. En proyectos grandes, sigue siendo posible agotar la cuota del navegador y recibir el aviso correspondiente.

## Capturas reales con datos sintéticos

- [Inicio vacío](capturas-v2/01-inicio.png)
- [Asignación de columnas](capturas-v2/02-asignacion.png)
- [Resolución de un conflicto documental](capturas-v2/03-contradiccion.png)
- [Cronograma de la importación](capturas-v2/04-cronograma.png)
- [Navegación móvil por teclado](capturas-v2/05-navegacion-movil.png)
- [Tabla virtual de 1.000 tareas](capturas-v2/06-tabla-1000.png)

La verificación de accesibilidad cubre navegación por teclado en móvil, nombres de controles y avisos en los recorridos. Quedan pendientes una auditoría de accesibilidad completa, el intercambio con ProjectLibre Desktop y la medición sobre el portátil físico.
