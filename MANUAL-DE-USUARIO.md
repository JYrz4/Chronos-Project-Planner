# Manual de Usuario — Chronos v1.3

**Chronos** es un estudio interactivo de planificación temporal diseñado para el trabajo diario en **clase, prácticas universitarias, TFG y proyectos profesionales**, con cálculo determinista en local y persistencia real en **SQLite** fuera del código fuente.

> **Acceso rápido:** Si solo necesitas arrancar hoy en 30 segundos, consulta [LEEME.txt](LEEME.txt). Para detalles técnicos o de arquitectura, consulta [README.md](README.md) y la carpeta `docs/`.

---

## Índice

1. [Cómo iniciar y cerrar Chronos](#1-cómo-iniciar-y-cerrar-chronos)
2. [Cómo crear un proyecto desde cero (y gestionar ejemplos opcionales)](#2-cómo-crear-un-proyecto-desde-cero-y-gestionar-ejemplos-opcionales)
3. [Cómo introducir actividades y duraciones (días laborables vs naturales)](#3-cómo-introducir-actividades-y-duraciones-días-laborables-vs-naturales)
4. [Cómo introducir predecesoras y pegar datos desde Excel](#4-cómo-introducir-predecesoras-y-pegar-datos-desde-excel)
5. [Cómo generar y editar un diagrama de Gantt](#5-cómo-generar-y-editar-un-diagrama-de-gantt)
6. [Cómo calcular PERT, CPM y holguras](#6-cómo-calcular-pert-cpm-y-holguras)
7. [Cómo exportar a PDF, PNG, SVG y Excel](#7-cómo-exportar-a-pdf-png-svg-y-excel)
8. [Cómo guardar y recuperar proyectos (Ctrl+S, indicador y papelera)](#8-cómo-guardar-y-recuperar-proyectos-ctrls-indicador-y-papelera)
9. [Cómo importar datos](#9-cómo-importar-datos)
10. [Cómo realizar copias de seguridad](#10-cómo-realizar-copias-de-seguridad)
11. [Ejemplo académico completo y reproducible](#11-ejemplo-académico-completo-y-reproducible)

---

## 1. Cómo iniciar y cerrar Chronos

### Iniciar con doble clic
1. Abre la carpeta de Chronos y haz **doble clic** en **`INICIAR_CHRONOS.cmd`**.
2. El lanzador realiza automáticamente las comprobaciones previas (sin necesidad de permisos de administrador):
   - Verifica que **Node.js** (v24 o superior) está instalado.
   - Comprueba si ya existe una instancia de Chronos abierta para **evitar duplicados**; si ya estaba en marcha, simplemente reabre esa misma sesión en tu navegador.
   - Comprueba que las dependencias (`node_modules`) y la compilación (`dist-server/` y `dist/chronos/`) están listas; si falta algo, lo prepara automáticamente.
   - Elige el puerto libre real (`4300` por defecto, o el siguiente disponible si está ocupado).
   - Espera a que el servidor SQLite responda y abre tu navegador predeterminado en la URL exacta.

### Cerrar de forma segura
1. Comprueba que el indicador muestra **Guardado en SQLite**. Si muestra **Pendiente**, pulsa **Guardar** o **Ctrl+S**.
2. Cierra la pestaña del navegador.
3. En la consola de `INICIAR_CHRONOS.cmd`, pulsa **Ctrl+C** y espera el resultado. Si las copias automáticas están activas y hay una pendiente, el servidor intenta completarla antes de cerrar. Si cierras la ventana con la **X**, los datos quedan íntegros en SQLite, pero esa copia final se omite.

### Si la base de datos está dañada
Chronos no arranca, **no modifica el archivo** y muestra en la consola el motivo y los pasos. Con Chronos cerrado, abre una consola en la carpeta de Chronos y ejecuta:

1. `npm run recover -- --list`: diagnóstico y lista de copias disponibles.
2. `npm run recover -- --set-aside --confirm`: renombra el archivo dañado (sin borrarlo) y crea una base vacía.
3. Inicia Chronos y restaura la copia elegida en **Informes › Copias de seguridad**.

---

## 2. Cómo crear un proyecto desde cero (y gestionar ejemplos opcionales)

En una **instalación nueva**, Chronos arranca **completamente vacío (0 proyectos)** para no mezclar enunciados ficticios con tus ejercicios de clase. En la pantalla inicial dispones de cuatro vías directas:

![Pantalla de bienvenida vacía en Chronos](docs/screenshots/manual-01-bienvenida.png)

1. **Crear proyecto en tabla (`Abrir tabla vacía`).** Puedes guardar el nombre y la fecha antes de introducir actividades. Tabla conserva la estructura EDT existente al editar sus hojas.
2. **Gantt rápido en 3 pasos (`Crear Gantt rápido`):** introduce nombre del proyecto, fecha de inicio, tipo de días (**laborables L–V** o **naturales L–D**) y una lista de tareas encadenadas.
3. **Importar archivo:** abre un proyecto `.json`, una copia de seguridad completa (v1 o v2), un borrador de Tabla o un libro `.xlsx`. Es el mismo importador que en Espacios e Informes.
4. **Usar una plantilla:** elige entre 7 plantillas preparadas (Trabajo Universitario Grupal, TFG, Proyecto de Ingeniería, Preparación de Exámenes, Software, Exposición Cultural o Investigación Científica).

### Cargar o retirar proyectos de ejemplo de forma segura
- Si quieres explorar datos de demostración, pulsa el botón independiente **`Cargar ejemplos (opcional)`** en la bienvenida o en **Espacios**.
- Los ejemplos aparecen marcados con **Ejemplo**. Volver a cargarlos incorpora los que falten y conserva las ediciones de los que ya existen.
- Para retirar ejemplos, pulsa **Retirar ejemplos** en **Espacios** y confirma. Los ejemplos retirados pasan a la papelera. Consulta el estado de cada destino en **Informes** si las copias automáticas están activadas.

---

## 3. Cómo introducir actividades y duraciones (días laborables vs naturales)

Haz clic en la pestaña **`Tabla`** (o pulsa la tecla `0` fuera de campos de texto).

![Tabla rápida editable en modo sencillo para clase](docs/screenshots/manual-02-tabla-sencilla.png)

### Modo sencillo (clase) frente a Modo completo
- **Modo sencillo (clase):** muestra únicamente **Código**, **Nombre de tarea**, **Duración** y **Predecesoras** (junto con el cálculo automático de **Inicio**, **Fin**, **Holgura** y **Ruta crítica**). No obliga a configurar responsables, fases, asignaturas ni recursos.
- **Modo completo:** añade **Tipo de dependencia** (`FS`, `SS`, `FF`, `SF`), **Lag / Adelanto** en días, **Responsable** y las columnas **PERT O / M / P** (también activables desde la casilla `Mostrar PERT (O / M / P)` en modo sencillo).
- **Hitos:** escribe duración **`0`** en cualquier fila para convertirla en un hito (diamante en el cronograma).

### Diferencia entre días laborables y días naturales
Según el enunciado del ejercicio de clase, selecciona el modo correcto en la barra **Cómputo de días del enunciado**:

| Modo | Cómo avanza las fechas | Cuándo usarlo |
| :--- | :--- | :--- |
| **Laborables (L–V)** | Cuenta lunes a viernes y **salta sábados, domingos y festivos** definidos. | Prácticas con calendario laboral estándar o proyectos profesionales. |
| **Laborables (L–S)** | Cuenta lunes a sábado, saltando domingos y festivos. | Planificación académica de lunes a sábado. |
| **Días naturales (L–D)** | Cuenta los **7 días corridos de la semana** sin descontar fines de semana ni festivos. | Enunciados de clase que indican "días" sin calendario laboral específico. |
| **Personalizar días y festivos** | Permite activar cualquier día de la semana (`L M X J V S D`) y añadir fechas festivas concretas (`YYYY-MM-DD`). | Enunciados con festivos locales o jornadas particulares. |

---

## 4. Cómo introducir predecesoras y pegar datos desde Excel

### Reglas de predecesoras
- **Sin predecesoras (actividades iniciales):** deja la celda vacía o escribe `-`, `ninguna`, `none` o `N/A`. Si alguna actividad se llama realmente `0` o `NA`, Chronos la trata como predecesora, no como «ninguna».
- **Varias predecesoras:** sepáralas por comas o punto y coma, por ejemplo `B, C` o `A; B`.
- **Dependencias avanzadas y adelantos/retrasos:** puedes usar las columnas **Tipo** y **Lag** en *Modo completo*, o escribir notación directa en línea: `A(SS+2)`, `B(FF-1)`, `C:FS+1`. También se reconocen alias habituales como `FC`/`FI` (Fin-Inicio), `II` (Inicio-Inicio) y los de Project en español, `CC` (comienzo-comienzo, SS) y `CF` (comienzo-fin, SF). Un tipo desconocido se marca como error; no se convierte en FS.

### Pegar directamente desde Excel, LibreOffice Calc o Google Sheets
1. Selecciona las filas en tu hoja de cálculo y cópialas (`Ctrl+C`).
2. Haz clic en **`Pegar desde Excel`** en la vista **Tabla** (o pulsa directamente `Ctrl+V` sobre la tabla).
3. Chronos detecta el separador (tabulador, `;` o `,`, con comillas al estilo CSV) y las columnas, con o sin fila de cabecera. Reconoce los nombres habituales en español: por ejemplo, `Predecesoras`, `Precedentes`, `Antecesoras`, `Precedencias` o `Actividad anterior`. Si una cabecera no se reconoce o es ambigua, la vista previa pide asignar cada columna a mano.
4. Revisa la vista previa y elige el modo:
   - **Añadir filas al final:** incorpora las filas nuevas.
   - **Actualizar por código:** modifica las actividades con el mismo código y añade las nuevas; las demás se conservan.
   - **Reemplazar todas las actividades…:** la tabla pasa a contener solo las filas pegadas. Antes de confirmar, la vista previa enumera las tareas y dependencias que desaparecerán.

![Pegado de actividades tabuladas desde Excel en Chronos](docs/screenshots/manual-03-pegar-excel.png)

### Detección automática de errores
Mientras escribes o pegas, Chronos valida cada fila en tiempo real y resalta en burdeos cualquier problema antes de guardar:
- Códigos de actividad repetidos o vacíos.
- Nombres de tarea en blanco o duraciones negativas/no enteras.
- Predecesoras inexistentes o autodependencias (`A` depende de `A`).
- **Dependencias circulares** (indicando la cadena exacta, por ejemplo `A → C → A`).
- Estimaciones PERT que incumplan $0 < O \le M \le P$.

![Tabla completa con PERT, validación sin errores e indicador Guardado](docs/screenshots/manual-04-tabla-completa-pert.png)

---

## 5. Cómo generar y editar un diagrama de Gantt

En cuanto la tabla es válida y pulsas **`Guardar y generar Gantt / PERT`** (o **`Ctrl+S`**), cambia a **`Cronograma`** (o pulsa **`Ver Gantt →`**):

![Cronograma Gantt generado automáticamente desde la tabla rápida](docs/screenshots/manual-05-gantt-ejercicio.png)

- **Escala y zoom:** cambia entre escala **diaria**, **semanal**, **mensual** o **trimestral**, y ajusta el zoom (`60 %` – `200 %`).
- **Agrupación:** agrupa por **fase**, por **responsable** o **sin agrupar**.
- **Edición directa en el lienzo:** arrastra una barra horizontalmente para replanificar (la tarea cae en el día que muestra la vista previa) o estira su borde derecho para cambiar la duración. Con el teclado: **Alt+flechas** mueve la barra y **Alt+Mayús+flechas** cambia la duración. Haz clic en cualquier barra para editar sus propiedades, restricciones, fecha límite o dependencias en el panel derecho **Inspector**.
- **Inspector:** el título y el responsable se guardan tras una breve pausa al escribir. Mientras tanto, el indicador muestra **Cambios pendientes**. Los demás campos se aplican al confirmarlos (Tab o Intro); un valor inválido se rechaza con un mensaje y no cambia nada.
- **Hitos de entrega:** un hito que sigue al fin de una tarea se fecha **el mismo día en que esta termina** y se dibuja en el borde derecho de ese día. Por ejemplo, la entrega de una tarea de lunes a viernes es el viernes.
- **Ruta crítica accesible:** las tareas críticas se muestran en burdeos con **trama diagonal** y etiqueta **`CRÍT`**, de modo que nunca dependen únicamente del color.
- **Modo presentación (`P`):** pulsa `P` (o el botón **`Presentar`**) para proyectar el Gantt, la red PERT, el árbol EDT o la Curva S a pantalla completa en clase.

---

## 6. Cómo calcular PERT, CPM y holguras

Accede a la pestaña **`PERT / EDT`**:

![Red PERT/CPM, tiempos tempranos/tardíos y holguras](docs/screenshots/manual-06-pert-cpm-holguras.png)

1. **Red de precedencias (AON/PDM):** cada nodo muestra código, título, tiempos tempranos (**ES / EF**), tiempos tardíos (**LS / LF**), **Holgura total (`TF`)**, badge **`CRÍTICA`** y, si tiene datos PERT, duración esperada $T_e$ y varianza $\sigma^2$.
2. **Resumen estadístico PERT (parte superior):** muestra la duración CPM determinista, la media PERT del camino clásico ($\mu = \sum T_e$), la desviación típica ($\sigma = \sqrt{\sum \sigma^2}$), el intervalo orientativo y la media de la red simulada. Si hay varios caminos críticos empatados, se usa el de mayor varianza. Si el camino tiene vínculos que no son FS, Chronos explica por qué no ofrece σ clásica.
3. **Calculadora PERT de tres puntos:** edita **Optimista ($O$)**, **Probable ($M$)** y **Pesimista ($P$)** directamente en la tabla inferior o desde la pestaña **`Tabla`**. Cada campo se aplica al confirmarlo, y un valor que incumple $0 < O \le M \le P$ se rechaza sin modificar los otros dos.
   - Chronos aplica $T_e = (O + 4M + P)/6$ y $\sigma^2 = ((P - O)/6)^2$.
   - La tabla y la red PERT usan $T_e$ **con decimales**, así que tiempos, holguras y criticidad corresponden a las medias.
   - El Gantt usa días enteros ($\text{round}(T_e)$), porque fecha días completos. El selector de modelo de la red permite ver los dos.
4. **Probabilidad de finalización:** indica un plazo en días y Chronos muestra la probabilidad de terminar a tiempo, con la aproximación normal del camino clásico y con la simulación de la red.
5. **Árbol EDT / WBS:** cambia a **`Árbol EDT / WBS`** para visualizar y exportar la descomposición jerárquica por fases y responsables.

> **Nota metodológica:** Las estimaciones PERT y fechas calculadas son apoyo conceptual a la planificación y **no constituyen predicciones garantizadas**.

---

## 7. Cómo exportar a PDF, PNG, SVG y Excel

Desde las barras superiores de **Cronograma**, **PERT / EDT** o en la pestaña **`Informes`**:

- **Diagramas (`Gantt`, `PERT / Precedencias`, `EDT / WBS`):**
  - **`SVG`:** gráfico vectorial puro, ideal para ampliar sin pérdida en memorias o presentaciones.
  - **`PNG`.** Un diagrama grande se descarga como una sola imagen reducida o como un ZIP `…-N-imagenes.zip` con imágenes numeradas.
  - **`PDF`.** Documento A4 apaisado con títulos en español. Los diagramas grandes se dividen en páginas que repiten la columna de tareas y la escala de fechas. El Gantt utiliza la escala seleccionada y sangra cada nivel de la EDT.
- **Datos tabulares y documentos:**
  - **`Excel (.xlsx)`.** Las hojas Tareas, Dependencias, Recursos y Proyecto preservan fecha de inicio, calendario, festivos y relaciones. Usa JSON para recuperar el historial, líneas base y notas completas.
  - **`CSV (UTF-8)`.** Por defecto usa `;` y coma decimal, como espera Excel en español. También puede elegirse `,` o tabulador. El archivo conserva tildes y `ñ`, antepone una comilla a los textos que una hoja de cálculo podría interpretar como fórmulas y conserva los campos numéricos.
  - **`JSON proyecto`:** exportación completa validable (`chronos-project/v1`).
  - **`Informe HTML imprimible`:** ficha lista para imprimir o guardar como PDF desde el navegador.

---

## 8. Cómo guardar y recuperar proyectos (Ctrl+S, indicador y papelera)

En Tabla, el borrador se registra en el navegador al editar. El guardado automático en SQLite de un proyecto existente espera aproximadamente 0,9 segundos y requiere que las filas sean válidas. Usa **Guardar** o **Ctrl+S** para confirmar de inmediato.

El indicador corresponde al **proyecto activo**. El selector marca los demás proyectos que tengan cambios sin confirmar con **(cambios sin confirmar)**. Al cambiar de proyecto, Chronos intenta guardar primero la edición pendiente. Si no puede, te pregunta y conserva el borrador para recuperarlo.

| Estado | Qué significa |
|---|---|
| Guardado en SQLite | El servidor confirmó esa revisión. |
| Cambios pendientes o Guardando | Hay cambios más recientes que SQLite (por ejemplo, texto que se está escribiendo en el inspector). |
| Borrador local | La revisión quedó en el navegador y la escritura en SQLite está pendiente. |
| Conflicto | Otra sesión cambió la revisión. Puedes reabrir el borrador, compararlo con SQLite o guardarlo como copia. |
| Error guardado | Consulta el mensaje visible. Si el navegador no pudo escribir el borrador, mantén la pestaña abierta. |

Volver al mismo navegador, dirección y puerto permite reabrir los borradores conservados. Si vas a cambiar de puerto, pulsa **Borradores → Descargar borrador** e impórtalo en **Informes**. El navegador separa su almacenamiento por origen y no traslada borradores automáticamente. En **Espacios**, la papelera permite recuperar proyectos eliminados y ejemplos retirados.

---

## 9. Cómo importar datos

**Bienvenida**, **Espacios** e **Informes** usan el mismo importador y aceptan los mismos archivos:
- **JSON de proyecto** y **copias v1 y v2**. Antes de escribir nada, Chronos muestra qué contiene la copia:
  - **Proyectos que no se pueden restaurar:** se pide confirmar una restauración parcial. Lo no recuperable queda en cuarentena, sin perder su contenido.
  - **Proyectos que ya existen con otro contenido:** eliges conservar ambos (se añade «(copia restaurada)») o mantener solo el actual.
  - **Ajustes de copias del archivo:** no se aplican nunca.
- **Borrador de Tabla** (`chronos-table-draft/v1`): se abre para revisarlo y guardarlo.
- **XLSX**. Importa valores y procesa el archivo en segundo plano, con un límite de 12 s. Lee las hojas por su nombre y entiende las fechas nativas de Excel (sistemas 1900 y 1904).
  - Un valor inválido se rechaza con un mensaje; no se sustituye.
  - Se rechazan los libros con vínculos externos o DTD.
  - Límites: 8 MiB comprimidos, 24 MiB descomprimidos, 256 entradas y 15.000 filas por hoja.
  - Los libros antiguos sin la hoja Proyecto usan el calendario predeterminado.
- **Límites de un proyecto:** 8 MiB, 5.000 tareas y fechas entre 1900 y 2399. Un proyecto importado siempre se puede volver a guardar.

---

## 10. Cómo realizar copias de seguridad

En la pestaña **`Informes`** (sección **`Copias de seguridad automáticas y recuperación`** —accesible incluso si la lista de proyectos está vacía—):

Los campos de esta sección dependen de la carpeta de datos que tenga configurada cada usuario.

1. Por defecto, SQLite y las copias están fuera del código, en `%LOCALAPPDATA%\Chronos\` en Windows. Cierra v1.0 antes de migrar. Si Chronos detecta un destino anterior distinto, conserva los dos archivos y avisa por consola.
2. Los cambios pendientes se copian al vencer la cadencia. La retención es escalonada: por defecto conserva **10 copias recientes, 24 horarias, 7 diarias y 4 semanales**.
   - Solo se aplica a las copias automáticas verificadas como propias del perfil.
   - Las copias **manuales** y las **previas a una restauración** no se borran automáticamente; puedes eliminarlas tú desde la lista.
   - Si reduces la retención, Chronos indica qué copias se borrarían y pide confirmación.
3. Configura una carpeta externa local sin enlaces. Los informes indican por separado si la escritura local y la externa se verificaron. Los fallos dejan una copia pendiente para reintentar.
4. El paquete JSON v2 incluye proyectos, papelera y ajustes portátiles. La ruta externa y las claves de sesión quedan en la instalación.
5. Antes de restaurar, Chronos muestra una vista previa: proyectos nuevos, idénticos, en conflicto y no restaurables. Exige una copia previa cuando hay datos y destinos configurados, conserva los proyectos actuales e incorpora las versiones que faltan. Las copias parciales se marcan como tales.
6. **Descarga completa:** si supera el límite de importación, se divide en partes que se restauran una a una.
7. **Integridad:** Informes muestra el estado físico, lógico y restaurable de la base. Una fila dañada se puede apartar a la cuarentena (con confirmación) y descargar, sin bloquear las copias ni el resto de proyectos.

---

## 11. Ejemplo académico completo y reproducible

Este ejemplo **no** viene cargado por defecto en Chronos para mantener la aplicación limpia. Puedes **copiar y pegar** la tabla directamente en **Tabla → Pegar desde Excel** y comprobar los resultados matemáticos exactos.

### Datos del enunciado

- **Fecha de inicio:** `2026-11-02` (lunes)
- **Actividades (tabla lista para copiar/pegar en Excel o Chronos):**

```tsv
Codigo	Tarea	Duracion	Predecesoras	Tipo	Lag	Responsable	O	M	P
A	Revision bibliografica	4	-	FS	0	Grupo A	2	4	6
B	Diseno de experimentos	6	A	FS	0	Grupo A	4	6	8
C	Adquisicion de sensores	3	A	FS	0	Grupo B	2	3	4
D	Montaje de prototipo	5	B, C	FS	0	Grupo A	3	5	7
E	Calibracion y pruebas	2	C	FS	0	Grupo B	1	2	3
F	Analisis de resultados	4	D, E	FS	0	Grupo A	2	4	6
G	Memoria y defensa	2	F	FS	0	Equipo	1	2	3
```

### Resultados reproducibles verificados

| Código | Duración ($T_e$) | ES | EF | LS | LF | Holgura total ($TF$) | Ruta crítica |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **A** | `4` (`Te=4.0`, `σ²=0.44`) | `0` | `4` | `0` | `4` | `0 d` | **Sí** |
| **B** | `6` (`Te=6.0`, `σ²=0.44`) | `4` | `10` | `4` | `10` | `0 d` | **Sí** |
| **C** | `3` (`Te=3.0`, `σ²=0.11`) | `4` | `7` | `7` | `10` | **`3 d`** | No |
| **D** | `5` (`Te=5.0`, `σ²=0.44`) | `10` | `15` | `10` | `15` | `0 d` | **Sí** |
| **E** | `2` (`Te=2.0`, `σ²=0.11`) | `7` | `9` | `13` | `15` | **`6 d`** | No |
| **F** | `4` (`Te=4.0`, `σ²=0.44`) | `15` | `19` | `15` | `19` | `0 d` | **Sí** |
| **G** | `2` (`Te=2.0`, `σ²=0.11`) | `19` | `21` | `19` | `21` | `0 d` | **Sí** |

- **Ruta crítica:** `A → B → D → F → G`
- **Duración total CPM / Media PERT crítica ($\mu$):** `21` días
- **Varianza crítica ($\sum \sigma^2$):** `0.444 + 0.444 + 0.444 + 0.444 + 0.111 = 1.889` → **Desviación típica ($\sigma$):** `±1.37 d`
- **Comprobación de calendario según enunciado:**
  - En **Días naturales (L–D):** inicia `2026-11-02` y finaliza **`2026-11-22`** (`21` días naturales corridos).
  - En **Días laborables (L–V)** añadiendo festivo `2026-11-09`: inicia `2026-11-02` y finaliza **`2026-12-01`** (`21` días laborables reales).
