# Validación de Chronos 2.0 · Fase 3

Punto de partida `8bd085851495ed0349a05c0da7e5461065ef89f4`, árbol `a4c4dd26cfd80edbff0cc87ab7160b41f0ec136e`. Candidato `2.0.0-dev.3`, comprobado el 4 de diciembre de 2026 con datos sintéticos.

## Reproducir

~~~powershell
& ./scripts/with-v2-sandbox.ps1 -Check Build
& ./scripts/with-v2-sandbox.ps1 -Check Unit
& ./scripts/with-v2-sandbox.ps1 -Check E2EV1 -Browser '<ruta absoluta de Chrome>'
& ./scripts/with-v2-sandbox.ps1 -Check E2E -Browser '<ruta absoluta de Chrome>'
& ./scripts/with-v2-sandbox.ps1 -Check E2EPro -Browser '<ruta absoluta de Chrome>'
& ./scripts/with-v2-sandbox.ps1 -Check E2EManagement -Browser '<ruta absoluta de Chrome>'
~~~

El ejecutor comprueba en un proceso hijo las cuatro rutas de Chronos, temporales, cachés y carpeta de descargas. Los bancos verifican el perfil temporal de Chrome, usan solicitudes loopback y restauran sobre una base separada. Se reutilizan las dependencias del worktree, con compilación local y GPU desactivada en los bancos.

## Resultados

| Comprobación | Resultado |
|---|---|
| Compilación TypeScript y Angular de producción | Correcta con Node 24.16.0. |
| Suite unitaria y de integración | 112 de 112. Conserva las 101 pruebas anteriores y añade 11 para gestión. Sin restos temporales dentro de la suite. |
| Histórico y fases anteriores | 7 recorridos históricos, 6 grupos de fase 1 y 4 grupos profesionales de fase 2. Los escenarios y esperas originales se conservaron. |
| Gestión y simulación | 5 grupos de navegador. Creación, recursos, presupuesto, línea base, horas, gastos, avance y fecha de estado. Riesgos, incidencias, cartera y ausencia simulada. Borrador tras interrumpir SQLite, importación, JSON, reinicio, restauración separada, teclado, móvil y escala de 20 a 5.000. |

Los oráculos A–G verifican el ejemplo EVM, el 90 % ganado al completar una tarea con 9.000 de un total de 10.000, la falta de coste frente a cero, las capturas inmutables, correcciones y reintentos, la ausencia simulada y los totales por moneda. Se añadieron comprobaciones de naturaleza monetaria y temporal, replanificación con anclas reales, costes asociados a compromisos, archivo y retirada del origen de un escenario y conservación de referencias a celdas y tablas.

## Incidencias y recuperación

- **Borrador profesional.** El banco interrumpe el PUT y comprueba la cantidad exacta de 25 € en el borrador local, con SQLite todavía en la revisión anterior. Tras cerrar la página y reabrir el mismo perfil de navegador, la recuperación guarda ese gasto en una única revisión. El primer guion esperaba el indicador ya visible de guardado y leyó demasiado pronto. La comprobación final espera el recibo HTTP y el indicador antes de leer SQLite.
- **Escrituras concurrentes.** Una propuesta obsoleta devuelve 409. Repetir el ID de una escritura ya recibida devuelve el resultado persistido sin duplicar registros. El intento de reescribir una línea base o quitar el contrato de gestión se rechaza.
- **Ventana estrecha.** La primera ejecución detectó un ancho de 687 px en una ventana de 420 px. Se contuvo la tabla dentro de su región desplazable. La repetición comprobó el ancho y la navegación por teclado.
- **Lanzamiento concurrente.** La suite se ejecutó junto a los tres bancos anteriores sin repetir el timeout histórico. La causa de aquel timeout permanece abierta.

## Rendimiento

Chrome 158 sin GPU y con el renderizador ralentizado 4× en el banco por tamaños. Node se midió sin esa ralentización. Cada muestra profesional tiene presupuesto por tarea, gasto registrado y una línea base. La cartera se midió al acumular hasta siete proyectos en la base. El tiempo de respuesta visual se midió a dos fotogramas desde el evento que cambia la fecha de estado. La confirmación de SQLite se midió desde ese mismo evento.

| Tareas | Costes en Node | EVM en Node | Comparación en Node | Cartera | Manejador | Dos fotogramas | Confirmar SQLite |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 20 | 0,07 ms | 0,10 ms | 0,25 ms | 131 ms | 17,8 ms | 33,9 ms | 52,2 ms |
| 100 | 0,05 ms | 0,09 ms | 0,51 ms | 134 ms | 11,3 ms | 43,5 ms | 103,9 ms |
| 350 | 0,18 ms | 0,39 ms | 1,05 ms | 142 ms | 20,1 ms | 36,6 ms | 112,3 ms |
| 1.000 | 0,37 ms | 0,50 ms | 2,87 ms | 194 ms | 53,8 ms | 83,9 ms | 269,5 ms |
| 5.000 | 1,69 ms | 1,98 ms | 17,82 ms | 323 ms | 224,8 ms | 269,8 ms | 1.035,9 ms |

El servidor local quedó listo en 127 ms y el inicio de la interfaz desde la creación directa del servidor tomó 660 ms, incluido Chrome. En el recorrido normal y sin ralentización, el paso de confirmación de avance tomó 49 ms y el de gasto 52 ms. La revisión de un CSV y su incorporación tomó 370 ms. La descarga de un JSON pequeño tomó 149 ms. Para 5.000 tareas, serializar tomó 22 ms y volver a validar el archivo tomó 49 ms en Node.

En el banco de gestión se observaron 286 MiB RSS de Node, que incluye servidor y banco, y 631 MiB de *working set* de Chrome. El total aproximado fue 917 MiB. La suma puede contar páginas compartidas. Durante los dos segundos posteriores al último guardado hubo 2.012 ms agregados de CPU, incluida actividad posterior a la edición. El banco anterior de Tabla diaria concurrente llegó a 1.132 MiB sumados de Node y Chrome. En el cronograma por minutos, la respuesta visual con 1.000 tareas fue 114 ms en la regresión concurrente, frente a 107,6 ms del banco dev.2 aislado.

La gestión mantiene 24 filas montadas y un guardado por cambio. Bajo ralentización, la respuesta visual de 350 tareas varió de 36,6 a 68,6 ms entre dos ejecuciones, y superó 50 ms en ambas para 1.000 tareas. Con 5.000 tareas, el tamaño del proyecto y la protección previa del borrador siguen teniendo un coste perceptible. La medición física en el portátil de 8 GB sigue pendiente. [Mediciones del banco](validacion-v2-fase3-e2e.json) · [Referencia dev.2](VALIDACION-FASE-2.md) · [Referencia dev.1](VALIDACION-FASE-1.md)

## Alcance pendiente

- Planificación inversa desde una entrega fija, intercambio con ProjectLibre Desktop y exportación profesional a XLSX o CSV.
- Capacidad de recursos compartida entre proyectos. La cartera trabaja con fichas, observaciones y referencias guardadas por proyecto.
- Gestión detallada de varias partidas de coste por tarea con calendarios de pago propios. Las proyecciones usan el coste previsto y la hipótesis de CPI persistente.
- Revisión completa de accesibilidad y cuota de borradores. El recorrido cubre teclado y un ancho de 420 px.

## Capturas reales con datos sintéticos

- [Economía e indicadores del caso EVM](capturas-v2-fase3/01-economia.png)
- [Comparación frente al origen tras una ausencia](capturas-v2-fase3/02-escenario.png)
- [Seguimiento en móvil tras restaurar](capturas-v2-fase3/03-seguimiento-movil.png)
