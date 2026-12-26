# CHR-203-I · Integración del editor profesional y MSPDI

**Dictamen favorable como base de desarrollo para CHR-204.** Se ha comprobado el intercambio del subconjunto ensayado mediante bibliotecas. Sigue pendiente la validación interactiva en los programas de escritorio. Esta intervención no inicia CHR-204 ni sustituye la distribución congelada dev.6.

## Procedencia

| Referencia | Commit |
|---|---|
| Base común comprobada con merge-base | `6b3aa021268dadda604683ddd78c770d0c8f41b1` |
| CHR-203, primer padre | `da3a0624f2e712ed41e6350c4a77f689804146fc` |
| CHR-202-P, segundo padre | `2ae4a82451f2a1280319ae5c08b9b0f321ace8ba` |
| Merge explícito en chr-203-integracion | `1a2329b49f28331a22e20f2603ff2b4a8e7f0965` |
| Correcciones funcionales | `9767fcf50f0c368462c567c157240fc0da88273a` |
| Pruebas cruzadas | `a986d8dea2f9f1c7873942182c4a58a72ee51637` |

Git fsck completo sin errores. Los tres árboles originales estaban limpios. La rama de MSPDI se publicó primero en su SHA aceptado. El merge ort en un worktree nuevo no produjo conflictos textuales. Los problemas de integración aparecieron al cambiar tareas con gestión activada y reimportar el resultado.

## Decisiones y defectos corregidos

- **Referencias.** El editor anterior permitía retirar una tarea que aún figuraba en ejecución, presupuestos o seguimiento. El validador de gestión comprobaba la forma de esos registros y la inmutabilidad del historial, sin contrastar la retirada con el plan anterior. Ahora taskTransition compara ambas estructuras antes de editar, deshacer o rehacer y en el PUT del servidor tras cotejar linaje y revisión. Una operación que retire o transforme en resumen una tarea vinculada se rechaza entera. Incluye compromisos, detalles, previsión, riesgos, incidencias, cambios y objetivos de eventos. Los registros históricos de tareas retiradas en versiones anteriores siguen siendo legibles.
- **Asignaciones y duplicados.** La conversión a resumen requiere retirar antes las asignaciones. La eliminación confirmada de una tarea sin vínculos borra sus asignaciones y enlaces. Al duplicar se copian las asignaciones del plan con identidad nueva. No se clonan facturas, partes ni presupuestos históricos. Los códigos de 80 caracteres reservan espacio al sufijo antes de buscar una variante única. La prueba HTTP rechaza con 400 un borrado con historial y comprueba la igualdad del proyecto completo, incluida su revisión.
- **Línea base parcial.** Al añadir tareas tras la captura faltan fechas históricas de las nuevas hojas. La importación anterior retenía las fechas de las otras hojas y descartaba sus valores económicos. Ahora las entradas temporales admiten datos opcionales validados de moneda, presupuesto, duración, base temporal y trabajo. Sobreviven a otra exportación y alimentan la comparación de costes. La base económica activa prevalece sobre la temporal al generar Baseline 0, sin mezclar capturas. No se fabrican valores para las tareas nuevas ni se activa EVM con una base parcial. En las bases completas se respeta el DurationFormat histórico aunque cambie la base temporal de la tarea actual.
- **Hitos.** Las tres bibliotecas omitieron la duración histórica cero del hito en la escritura. Se reconstruye cero únicamente cuando inicio y fin históricos coinciden. No se deducen costes ni trabajo a partir de esa coincidencia.
- **Moneda.** La pantalla identifica la interpretación seleccionada, muestra el equivalente de 600 y advierte del riesgo de multiplicar o dividir por 100. El selector histórico es explícito, invalida la confirmación previa y vuelve al estándar al cargar otro documento. El recorrido confirmó 60 000 unidades menores de EUR para 600 del XML antiguo. No se infiere la procedencia por magnitud.
- **Banco de navegador.** Tras duplicar, el indicador de guardado podía seguir mostrando el estado de la revisión anterior. Las nuevas acciones esperan el PUT correspondiente antes de leer SQLite.

## Validación reproducible

Ejecutar `scripts/with-v2-sandbox.ps1` en Windows PowerShell con cada valor de Check. Para E2E pasar también Browser con la ruta absoluta de Chrome. Se usaron carpetas exclusivas por batería y comprobación de rutas heredadas. Se revisaron las capturas del selector monetario y del editor a 1280 × 720.

| Batería | Resultado |
|---|---:|
| Build, typecheck web y servidor, Angular producción y manifiesto | Correcto |
| Unit | 181/181, 16 suites, 0 omitidas |
| E2EV1 / E2E / E2EPro | 7/7 · 6/6 · 4/4 |
| E2EManagement / E2EPhase4 / E2EPhase5A | 5/5 · 4/4 · 5/5 |
| E2E203 | 10/10 |
| Total navegador | 41/41, 0 excepciones |

Las 158 pruebas comunes se cuentan una vez. Se suman 6 de editor, 11 de MSPDI y 6 de integración. La prueba HTTP ampliada se cuenta una vez. Los 31 escenarios comunes más 8 de editor alcanzan 39. Se añaden dos recorridos con gestión activa. Se amplió también la prueba histórica de importación sin incrementar su contador. El escáner `node scripts/check-repository-secrets.mjs` no encontró coincidencias.

## Intercambio externo

El caso 09 usa la descarga de la interfaz tras editar y recargar un proyecto de diez tareas. Comprende arrastre y cancelación, restricción SNET, cambio de duración, enlaces FS/SS/FF/SF con desfases, modificación de jerarquía, lote, TSV, duplicación, eliminación, deshacer y rehacer, calendario partido, festivo, recurso al 50 %, tarifas 50 y 65, factura 100 y abono 20, hito y base anterior a la ampliación. Las operaciones rechazadas conservan el proyecto. El seguimiento persistido conserva ambas transacciones. El XML transmite el acumulado.

| Banco con Java 21 aislado | XML originales y generados | Caso 09 |
|---|---:|---|
| ProjectLibre 1.9.3 | 10 + 10 | Vuelta correcta |
| ProjectLibre 1.9.8 | 10 + 10 | Vuelta correcta |
| MPXJ 16.12.2 | 10 + 10 | Vuelta correcta |
| XSD generado desde JAXB de MPXJ | 16 documentos distintos | Válido, 17/17 en total |

Los lotes de diez comparten 07 y las tres variantes 08. Se observaron objetos interpretados por los lectores antes de escribir. En el caso 09 la primera tarea dio coste 600 EUR, fijo 400, real 80, restante 520 y base 600. El derivado de Ana apunta al calendario 1. El proyecto termina el 6 de noviembre de 2026 a las 17 h locales. Se contrastaron además las fechas por tarea, restricciones, jerarquía, enlaces y desfases, jornada, festivo, asignaciones, tramos efectivos, importes históricos y trabajo positivo. Se revalidaron EUR, JPY y KWD, abonos, cero y desconocido. La primera fecha de tarifa puede volver como 1984 en ProjectLibre. Se comprueba su efecto dentro del horizonte del proyecto y se registra la diferencia histórica.

Para repetir, seguir [el laboratorio de CHR-202-P](AUDITORIA-CHR-202-P.md) en una carpeta nueva. E2E203 genera 09-edited.xml y 09-edited.json en su salida aislada. Añadir la ruta absoluta del XML descargado a la lista de generados antes de formar la lista de validación XSD y ejecutar los tres lectores y escritores. Desde el worktree, con $ui apuntando a la salida E2E y $lab al laboratorio, comparar también el original y las devoluciones del caso 09.

```powershell
$returns = (Resolve-Path "$lab/*-generated/*09-edited.xml").Path
node scripts/verify-chr203-xml.mjs "$ui/09-edited.json" "$ui/09-edited.xml" $returns
```

ProjectLibre se ejercitó a través de ImprovedMSPDIReader y el escritor de MPXJ incluido en cada distribución. La GUI, el cálculo nativo de escritorio, Microsoft Project y su XSD oficial completo siguen pendientes. El JSON de Chronos es necesario para conservar la historia contable individual, escenarios y bases múltiples.

## Rendimiento y límites

| Métrica | CHR-203 documentado | Integración |
|---|---:|---:|
| Bundle inicial bruto | 597,33 kB | 598,67 kB |
| Transferencia estimada | 161,18 kB | 161,57 kB |
| Página profesional diferida | 145,89 kB | 146,27 kB |
| Navegador en E2EPro | 719 MiB | 736 MiB |
| Arranque preparado en E2EPhase5A | 290,3 ms | 196,5 ms |

Quedan 201,33 kB hasta el presupuesto de 800 kB. Referencia anterior en CHR-203 (referencia histórica). Las medidas son puntuales y no permiten atribuir causalidad a cambios pequeños.

| Métrica en ms salvo filas | 1.000 tareas | 5.000 tareas |
|---|---:|---:|
| Renderizado profesional | 542,42 | 828,63 |
| Filas montadas | 30 | 30 |
| Manejador de edición | 30,3 | 101,0 |
| Dos fotogramas | 96,3 | 280,6 |
| Persistencia | 224,9 | 801,9 |
| Exportación XML en Node, fase 5A | 81,71 | 406,20 |
| Importación XML en Node, fase 5A | 108,58 | 499,80 |

Chrome 159 sin GPU y con ralentización de CPU ×4 en el editor profesional. Los tiempos de Node son sin limitación de CPU. El objetivo orientativo de 50 ms de edición se supera con 5.000 tareas. En fase 5A se midieron 996 MiB de memoria residente agregada del navegador con pico de 1.149 MiB. El servidor preparado en reposo marcó 57 MiB y 0 % de CPU en su muestra. No se ha certificado consumo total inferior a 1 GiB ni se ha probado físicamente el portátil. Conviene mantener estos límites bajo seguimiento antes de una distribución estable.
