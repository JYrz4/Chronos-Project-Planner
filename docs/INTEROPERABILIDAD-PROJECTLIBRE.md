# Interoperabilidad con ProjectLibre Desktop (MSPDI XML) — Chronos 2.0

## 1. Flujo completo de trabajo recomendado

Chronos 2.0 cubre el ciclo práctico completo habitual en entorno académico y profesional:

```
Word / Excel / CSV / TXT / MD  --->  Centro de importación de Chronos
                                                |
                                                v
                           Planificación visual, calendarios y EVM
                                  /                            \
                                 v                              v
             Proyecto XML para ProjectLibre (.xml)      Copia íntegra Chronos (.json)
                     |
                     v
      ProjectLibre Desktop  --->  Exportar como XML (MSPDI)  --->  Revisión e importación en Chronos
```

1. **Entrada desde documentos (`.xlsx`, `.docx`, `.csv`, `.tsv`, `.txt`, `.md`):** El Centro de importación (`/importar`) extrae tablas, encabezados y propuestas sin sustituir datos en silencio.
2. **Planificación y control en Chronos:** Calendarios con jornada partida/nocturna/excepciones, enlaces `FS`/`SS`/`FF`/`SF` por minutos laborables o transcurridos, nivelación de recursos, línea base y valor ganado (EVM).
3. **Intercambio hacia ProjectLibre Desktop (`.xml` MSPDI):** Desde `Informes, Exportación y Copias` (`/reports`) → botón **`Proyecto XML para ProjectLibre (.xml)`**. Antes de descargar el archivo, Chronos muestra el resumen estructural y el **informe explícito de compatibilidad y pérdidas**.
4. **Entrada desde ProjectLibre Desktop (`.xml` MSPDI):** Desde el **Centro de importación** (`/importar`), seleccionando el XML exportado desde ProjectLibre o Microsoft Project. Chronos detecta el formato por estructura y contenido, exige confirmar la **zona horaria IANA** cuando el XML solo contiene fechas locales sin desplazamiento UTC y presenta el informe de compatibilidad antes de guardar de forma atómica.

> [!IMPORTANT]
> **Formatos binarios `.mpp` y `.pod` no admitidos:**
> Ni `.mpp` (Microsoft Project) ni `.pod` (ProjectLibre nativo) se leen o generan directamente. Si recibes un archivo `.pod` o `.mpp`, ábrelo en ProjectLibre Desktop y utiliza **Archivo → Guardar como → MS Project XML (`.xml`)** antes de importarlo en Chronos.

---

## 2. Uso habitual sin complicar el flujo diario

Cuando vayas a guardar o compartir un trabajo, elige directamente según tu objetivo:

| Necesidad habitual | Opción en `/reports` | Fidelidad |
|---|---|---|
| Seguir editando en Chronos o guardar copia segura | **Proyecto de Chronos (`.json`)** | **100 % íntegra** (conserva escenarios, riesgos, incidencias, checklists, entregables e historial de correcciones). |
| Abrir o entregar en ProjectLibre / MS Project | **Proyecto XML para ProjectLibre (`.xml`)** | **Estructura, calendarios, recursos, enlaces, costes y línea base 0** (muestra antes qué datos propios de Chronos no caben en XML). |
| Revisar números o entregar hojas de cálculo | **Libro Excel (`.xlsx`)** | Tablas tipadas por hojas elegibles + `Cronograma visual`, sin macros ni fórmulas activas. |
| Procesar una tabla concreta | **Datos CSV** | Un único conjunto de datos por descarga (separador `;`, `,` o tabulador). |
| Imprimir o entregar memoria | **Informe PDF / HTML** o **Diagramas PDF / SVG / PNG** | Maquetación multipágina reproducible con encabezados repetidos y separación entre realidad y simulación. |

---

## 3. Procedimiento manual reproducible de validación externa en ProjectLibre Desktop

En este entorno de desarrollo no estuvo instalado **ProjectLibre Desktop**, por lo que la comprobación directa abriendo y reexportando en dicha aplicación debe realizarse manualmente siguiendo estos pasos reproducibles:

1. **Exportar desde Chronos:**
   - Abrir un proyecto de referencia (por ejemplo el generado desde [`tests/fixtures/mspdi-fase4.xml`](../tests/fixtures/mspdi-fase4.xml) o el **Caso A/B/C/D/E** de pruebas).
   - Ir a `/reports` → pulsar **`Proyecto XML para ProjectLibre (.xml)`** → revisar el cuadro de compatibilidad → pulsar **`Confirmar descarga .xml`**.
2. **Abrir y comprobar en ProjectLibre Desktop:**
   - Iniciar ProjectLibre Desktop → **Archivo → Abrir** y seleccionar el archivo `.xml` descargado.
   - Comprobar visualmente:
     1. Jerarquía de tareas resumen y subtareas (`OutlineLevel` / `OutlineNumber`).
     2. Duraciones e hitos de duración `0` sin desplazamientos indebidos.
     3. Dependencias `FS`, `SS`, `FF`, `SF` y desfases/adelantos (`LinkLag` negativo y positivo).
     4. Calendario laboral, franjas partidas (`08:00–12:00` y `13:00–17:00`) y festivos/excepciones.
     5. Recursos (`Trabajo` con `MaxUnits` y `Material` con unidad) y sus asignaciones.
     6. Línea base (`Baseline`) y avances (`PercentComplete` / `ActualCost` / `StatusDate`), cuando estén presentes.
3. **Reexportar desde ProjectLibre Desktop y reimportar en Chronos:**
   - En ProjectLibre Desktop, añadir una nota o ajustar una tarea sencilla y elegir **Guardar como → MS Project XML (`.xml`)**.
   - Ir a `/importar` en Chronos → cargar el `.xml` guardado por ProjectLibre → confirmar zona horaria IANA (ej. `Europe/Madrid`) → revisar el informe de compatibilidad → validar y confirmar como **proyecto nuevo**.
   - Anotar cualquier diferencia en fechas de fin, etiquetas o campos de coste/calendario para ampliar el registro de compatibilidad externa.
