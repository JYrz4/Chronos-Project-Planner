# Manual de Informes y Exportaciones — Chronos 2.0

## 1. Elegir el formato adecuado según el uso

En `/reports` (**Informes, Exportación y Copias**) de un proyecto profesional (`modelVersion 3` o `4`), las salidas se organizan de forma clara según su finalidad:

1. **Proyecto de Chronos (`.json`):** formato maestro de respaldo e intercambio entre instalaciones de Chronos. Conserva calendarios, motor por minutos, seguimiento inmutable, líneas base múltiples, riesgos, incidencias, entregables y simulaciones al 100 %.
2. **Proyecto XML para ProjectLibre (`.xml`):** intercambio estándar MSPDI con ProjectLibre Desktop o Microsoft Project. Antes de descargar el archivo muestra la tabla de compatibilidad y advierte expresamente de los datos propios de Chronos que no tienen equivalente en XML.
3. **Libro Excel profesional (`.xlsx`):** genera un archivo OOXML con estilos reales, fechas/horas nativas de Excel y números tipados, **sin macros ni fórmulas activas**. Permite elegir qué hojas incluir de entre las **17 disponibles**:
   - `Resumen`, `Tareas`, `Dependencias`, `Calendarios`, `Recursos`, `Asignaciones`, `Ejecución`, `Presupuestos`, `Costes`, `Compromisos`, `Líneas base`, `Valor ganado`, `Riesgos`, `Incidencias`, `Entregables`, `Escenarios` y **`Cronograma visual`** (rejilla coloreada por estilos).
   - Los valores ausentes o matemáticamente indeterminados (como `SPI` cuando `PV = 0` o `CPI` cuando `AC = 0`) se dejan **vacíos** sin sustituirse por ceros.
   - Cualquier texto introducido por el usuario que empiece por `=`, `+`, `-`, `@` o tabulador se neutraliza como texto seguro (`inlineStr`), mientras que los importes y desviaciones numéricas negativas (`-1000`, `-1500,50`) conservan su tipo numérico genuino.
4. **Datos CSV:** exportación tabular de un único conjunto de datos (**14 conjuntos disponibles**), con selector de separador (`;` para Excel en español, `,` internacional o `\t` TSV) y BOM UTF-8. Neutraliza ataques de inyección de fórmulas en cadenas sin alterar números negativos reales. Recuerda que un CSV es un volcado parcial de una tabla y no sustituye a una copia completa en JSON.
5. **Informes configurables (17 vistas):** vista previa en vivo y exportación a **HTML imprimible** (`@media print`), **PDF**, **Excel (`.xlsx`)** y **CSV**:
   - `Plan general`, `Cronograma`, `Tareas`, `Hitos`, `Tareas vencidas`, `Responsabilidades`, `Carga de recursos`, `Calendarios`, `Presupuesto`, `Gastos`, `Valor ganado`, `Desviaciones`, `Seguimiento a una fecha`, `Riesgos e incidencias`, `Entregables`, `Comparación de escenarios` y `Cartera`.
   - Filtros por estado real, ruta crítica, tareas vencidas y responsable; agrupación por resumen, responsable, estado o moneda; distintivo visible entre **«Datos reales y planificados»** y **«Incluye simulación (escenario)»**.
6. **Exportaciones visuales paginadas (`SVG`, `PNG`, `PDF`):**
   - Diagramas disponibles: `Gantt por horas`, `Calendarios`, `Carga de recursos`, `Curvas económicas (PV / EV / AC)`, `Comparación de líneas base`, `Comparación de escenarios` y `Red de precedencias (AON)`.
   - Configuración de impresión PDF: tamaño de papel (**`A4`**, **`A3`**, **`Letter`**), orientación (**Horizontal / Vertical**) y escala (**Ajustar / 100 % / 150 %**). En impresiones multipágina se repiten automáticamente la columna congelada de tareas y la escala temporal, omitiendo cualquier hoja vacía.

## 2. Proyectos históricos en días (`modelVersion 2`)

Los proyectos creados en el modo clásico por días mantienen intactos sus exportadores específicos (`exportProjectXlsx`, `exportProjectCsv`, SVG/PNG/PDF de Gantt/PERT/EDT y HTML imprimible diario) sin cambios de comportamiento.
