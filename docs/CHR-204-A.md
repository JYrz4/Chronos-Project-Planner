# CHR-204-A · Programación profesional desde el fin

Base `chr-203-robustez-editor` en `3ae6239f20ee9f144dc049398f5d2ad1cd95d9f8`. Desarrollo `chr-204-a-programacion-inversa`. Motor, integración y oráculo en `48322b2`. Se mantienen los comandos, la previsualización temporal y el historial de CHR-203-R (referencia histórica). No se distribuye un paquete nuevo.

**Dictamen**. Apto para continuar el desarrollo sobre redes acíclicas y cantidades constantes por tarea. La planificación respeta la disponibilidad individual. La contención simultánea entre tareas se analiza por separado. Quedan límites de rendimiento y de interoperabilidad que impiden declarar equivalencia universal.

[Uso desde el editor](MANUAL-PLANIFICACION-PROFESIONAL.md) · [Previsualización](screenshots/chr204a-preview.png) · [Objetivo inviable](screenshots/chr204a-blocked.png) · [Costes antes de confirmar](screenshots/chr204a-economic-preview.png)

## Contrato estable y migración

| Ámbito | Entrada | Resultado o garantía |
|---|---|---|
| Directa | `working-minutes/v1` sin `backward` | `start` libera todas las hojas. El mayor fin temprano sirve de tope para analizar la red. |
| Inversa | `working-minutes/v2` con `backward: {finishBy, useStart}` | `finishBy` es tope duro para cada hoja, también en componentes desconectados. `start` queda como referencia de retorno a directa. Sólo libera tareas si `useStart` está activo. |
| Calendario | Minutos UTC enteros, intervalos [S,F), zona IANA | La entrada civil se resuelve en ProjectClock. Se rechazan horas inexistentes. La segunda hora repetida se puede pedir en la previsualización. |
| Resultado | `MinuteSchedule` | `valid` y `conflicts` indican la validez y las causas. `span` es la envolvente efectiva o null en vacío o conflicto. Los escalares start/finish permiten situar el visor vacío en el ancla. No son compromiso de ejecución. |
| Histórico | Líneas base temporales, instantáneas económicas y ejecución | Nunca se derivan de la nueva dirección. Se conservan versiones históricas, IDs y tramos originales. |

La propuesta CHR-204-D reservaba un posible modelo 5. Al revisar la base se comprobó que modelos 3 y 4 distinguen presencia de gestión, y que el validador ya exige una versión propia del motor. Por ello se versiona exclusivamente el plan. El validador rechaza combinaciones incoherentes, también dentro de las bases de gestión. El JSON nativo, SQLite, copias, borradores y restauración mantienen el mismo sobre. No se toca el esquema SQL. Versiones anteriores con el validador v1 rechazan planes v2. Volver a directa no convierte bases históricas v2 a v1. Conservar una copia previa si se necesita abrir el original con un cliente antiguo.

`directionCommand` genera una copia, valida y propone sólo el cambio de ancla y la adaptación opcional de preferencias en hojas automáticas. Ninguna conversión por apertura. Los modelos diarios y PERT siguen separados. El usuario puede mantener las preferencias, revisar coste y fechas, cancelar o confirmar. La propuesta se vincula al objeto de origen y exige revisión vigente al guardar. El historial incluye versión, ancla y cambios de tareas, respetando los 80 pasos y 8 MiB estimados. El cambio no sustituye demoras, fechas manuales, presupuesto, observaciones, previsión aprobada ni fecha de estado. Una nueva previsión se calcula por separado. Al simular desde una base se usa su versión y al simular el plan se usa la actual.

**Costes**. El cálculo vuelve a cruzar los tramos previstos con las tarifas. Sin tarifa o importe suficiente se muestra desconocido. Una hora trasladada a un período con otra tarifa pasó de 20 a 30 EUR y la entrada original de la base permaneció en 20 EUR tras deshacer, rehacer y recargar. Otra prueba conserva presupuesto 10.000, PV y EV 5.000 y AC 2.500 en céntimos, CPI 2 y registros originales. La comparación usa la base capturada, no la fecha de la nueva barra.

## Diseño CHR-204-D incorporado y diferencias con Python

Las relaciones imponen `Y ≥ g(X)`. FS usa F→S, SS S→S, FF F→F y SF S→F. El desfase transcurrido suma minutos. El laborable consume el calendario del proyecto, mientras la colocación usa proyecto, tarea y renovables con capacidad positiva salvo exclusión explícita. Los materiales no añaden eje. Duración derivada por trabajo fijo o unidades fijas con trabajo informado usa la tasa de dedicación y redondeo del motor. Un elapsed sin participantes es continuo UTC. Con participantes debe caber entero en una ventana continua. Hitos admiten S=F en pausa. Resúmenes sólo agregan. Una tarea manual se valida contra ambos extremos, calendario y duración.

En el laboratorio Python se enumeraban minutos comprimidos y se buscaba binariamente el último origen. TypeScript reutiliza `WorkAxis` y `place/earliest/latest` de CHR-203-R. Para invertir un desfase se necesita el mayor x que satisface g(x)≤y. Sea R(t) la cantidad de minutos productivos anteriores a t y T(k) el inicio del minuto productivo de índice k desde cero.

* Con n positivo, g(x)=T(R(x)+n−1)+1. Por tanto R(x)≤R(y)−n. El último origen es `shift(y,-n)`.
* Con adelanto de k minutos, g(x)=T(R(x)−k). Entonces R(x)≤R(y+1)+k−1. El último origen es `shift(y+1,k)−1`. Incluir y evita perder la meseta de una pausa. Cero es identidad.
* Al agotar el extremo superior en la segunda expresión se usa el máximo técnico y se vuelve a verificar la relación elegida. No se acepta un desfase inverso no evaluable. Presupuesto u horizonte agotados son diagnósticos técnicos y no prueban imposibilidad fuera del dominio disponible.

```text
validar dominio local, resolver calendarios y ordenar DAG
para cada hoja en orden
    formar bajos con mínimos, manual, nivelación y aristas entrantes conocidas
    obtener E cuando haya cota justificable
tope = objetivo explícito o mayor fin temprano en directa
para cada hoja en orden inverso
    formar altos con restricciones, tope y residuales contra L de sucesoras
    L = último par admisible, manuales permanecen fijas
    diagnosticar falta de par o cruce E > L
si viable, recorrer en orden inverso
    mantener ASAP en E y colocar las tardías contra sucesoras ya elegidas
    calcular holguras y enlaces conductores
verificar enlaces de la solución inversa, avisar plazos y agregar resúmenes
```

La función de fin es monótona en los comienzos permitidos porque la cantidad, calendario y dedicación son fijos durante la resolución. Por inducción inversa los sucesores elegidos en L dominan cualquier solución posible. Sus residuales dejan a cada predecesora el mayor dominio posible. Su último par domina todas las colocaciones restantes. La prueba dual justifica el mínimo E. No se aplica esta demostración a contención de recursos ni a producción variable por intervalo.

ASAP conserva E. ALAP se coloca tan tarde como permitan las sucesoras seleccionadas. Las restricciones fechadas aplican su desigualdad o igualdad y siguen la dirección para el resto. SNET, SNLT, FNET y FNLT acotan S o F. MSO y MFO fijan el extremo. El plazo informativo sólo avisa. En inversa sin mínimo deducible no se inventa E usando la frontera técnica. Una petición explícita ASAP en ese caso se bloquea con indicación de añadir mínimo o cambiar preferencia. Conservar una fecha de referencia posterior al objetivo es lícito sólo si no está activada como mínimo.

La holgura total es LS−ES medida en el eje efectivo para laborables y en reloj para hitos o elapsed. Sin E y en manuales queda indeterminada. Se muestran valores negativos cuando el último par obtenido por propagación precede al temprano. `targetVariance` informa el exceso del primer fin sobre la entrega cuando existe inicio mínimo y cálculo temprano disponible. Si fallan las propias fechas manuales, la red o un calendario no hay garantía de un valor numérico. La holgura libre **actual** mide cuánto puede retrasarse el inicio elegido con las sucesoras inmóviles. Una tarea ALAP puede tener holgura total positiva y libre actual cero. Una arista entre dos tareas críticas sólo se destaca si el siguiente comienzo posible violaría la relación. Se admiten varias ramas críticas. Sin mínimo no se colorea toda la red como crítica.

Coste de ordenación y adyacencias O(N+M), además de las exploraciones de intervalos de colocación y desfases. Los totales diarios compartidos por eje evitan recorrer otra vez los días interiores de cada holgura larga. Las cachés son locales a una resolución. Se conservan ±3.660 días, 650.000 visitas, 5.000 tareas, 25.000 relaciones y 25.000 asignaciones. Los casos con miles de ejes distintos o grandes períodos vacíos pueden alcanzar el límite. La previsualización de arrastre sigue siendo local y la confirmación evalúa la red. La edición de texto reutiliza la factibilidad sólo si el delta excluye cambios temporales, de orden, dependencias, recursos, calendarios y bases.

## Comprobación reproducible

Ejecutar tras preparar las dependencias locales en un worktree independiente. El envoltorio genera rutas exclusivas y verifica las variables del proceso hijo. Usar Windows PowerShell con su propio PSModulePath para las pruebas de distribución y un ejecutable Chrome local para navegador.

```powershell
./scripts/with-v2-sandbox.ps1 Build
./scripts/with-v2-sandbox.ps1 Unit
./scripts/with-v2-sandbox.ps1 Bench204A
foreach ($case in 'E2EV1','E2E','E2EPro','E2EManagement','E2EPhase4','E2EPhase5A','E2E203','E2E203R','E2E204A') {
  ./scripts/with-v2-sandbox.ps1 $case -Browser $chrome
}
node scripts/check-repository-secrets.mjs
```

* `tests/chr204a.test.ts` compara 2.400 redes de tres tareas y 10 minutos con todas las combinaciones de inicios admisibles de cada red. Semilla 204. El oráculo consume minutos individualmente, sin WorkAxis, búsqueda inversa ni colocador. 1.832 viables, 568 inviables, 40 combinaciones de extremo, base y desfase −2…2 presentes entre las viables. Cero discrepancias en factibilidad y extremos. Retirar el mínimo satisfecho y permutar tareas y aristas mantuvo la solución tardía en las 1.832 redes. Los recuentos difieren del prototipo por el generador, las restricciones y la intersección de calendarios. Los cortes de CHR-204-D no se han implementado.
* Referencias a mano con jornadas 08–12 y 13–17, sucesora 09–12 y 14–16 de 60 minutos, objetivo 17:00 y predecesora de 120. FS +60 exige 11–14, SS −60 permite 15–17, FF +60 produce 13–15 y SF +120 produce 14–16. Con sucesora manual a las 13 en la jornada del proyecto, FS +60 laborable produce 09–11 y transcurrido 10–12.
* `tests/chr204a-contracts.test.ts` añade ausencia, festivo, dos tipos dirigidos por trabajo, traslación semanal, noches de 300 y 420 minutos en Madrid, EVM, previsión, escenarios, contraste de fin útil y objetivo, arrastre y ramas críticas con enlace redundante.
* 198/198 unitarias en 18 suites (188 + 10). Primer entorno restringido denegó enlaces de Windows. Se ejecutó de nuevo con permisos para esos enlaces y rutas aisladas. En una ejecución posterior apareció EPERM al renombrar la distribución sintética tras cerrarla. La suite final completa sin compilación web simultánea pasó sin modificar la prueba. La causa intermitente no está demostrada.
* 56/56 recorridos en Chrome 159 sin GPU, en el orden del comando anterior 7 + 6 + 4 + 5 + 4 + 5 + 10 + 10 + 5. Los cinco nuevos incluyen alta y enlace FS del 25 % resuelto a 30 minutos, previsualización con bloqueo y cancelación, cambio con historial, JSON en otra base, conversión económica con reapertura y un recorrido de escala con cuatro muestras. Los recuentos corresponden a grupos registrados por los scripts. Las restauraciones completas previas siguen cubiertas por las suites existentes. En inversa se probó específicamente traslado por JSON y persistencia SQLite.
* TypeScript y compilación correctos. Bundle inicial 607,43 kB frente a 606,62 en la base. Transferencia estimada 163,61 kB. Margen bruto de 192,57 kB bajo el presupuesto.

## Mediciones

Node 24.16.0, mediana por fase de cinco ejecuciones tras calentamiento. Calendarios de lunes a viernes en Madrid con siete variantes, horizonte de 1.500 días, tareas de 60 minutos, cadena o enlaces a los cinco siguientes. Datos de entrada ya creados. Cal es inicialización de reloj y eje. Las intersecciones diarias se materializan bajo demanda durante E, L y holgura. H incluye selección, comprobación y criticidad. Total incluye resúmenes y excluye validación y escritura. La suma de medianas puede diferir. SQLite es una inserción con posterior lectura verificada. Δ heap mide variación puntual, RSS el proceso Node, en MiB.

| N / enlaces | Validar ms | Cal | Grafo | E | L | H | Total ms | Δ heap | RSS | SQLite ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1.000 / 999 | 1,47 | 0,16 | 0,60 | 10,40 | 7,89 | 44,86 | 64,22 | 20,22 | 127,07 | 2,70 |
| 1.000 / 4.985 | 2,86 | 0,19 | 1,37 | 10,61 | 8,67 | 42,78 | 64,74 | 18,15 | 168,15 | 4,55 |
| 5.000 / 4.999 | 6,67 | 0,22 | 3,27 | 49,43 | 30,32 | 18,19 | 103,41 | 66,39 | 199,68 | 10,12 |
| 5.000 / 24.985 | 11,90 | 0,22 | 7,25 | 47,49 | 27,77 | 21,19 | 105,94 | 34,15 | 222,20 | 36,97 |

Chrome CPU ×4, GPU desactivada, 30 filas montadas, una muestra por red. Edición del título de la última tarea. El primer controlador de la red densa de 5.000 tardó 763,1 ms antes de reutilizar la factibilidad. El tiempo hasta dos fotogramas sigue incluyendo la actualización reactiva del cronograma.

| N / enlaces | Apertura ms | Controlador ms | Dos fotogramas ms | Guardado ms |
|---|---:|---:|---:|---:|
| 1.000 / 999 | 1.011,78 | 38,0 | 388,0 | 607,7 |
| 1.000 / 4.985 | 1.128,66 | 63,2 | 428,1 | 689,3 |
| 5.000 / 4.999 | 1.469,15 | 111,7 | 806,0 | 1.678,4 |
| 5.000 / 24.985 | 1.673,88 | 258,6 | 969,8 | 1.956,3 |

En el banco directo comparable de CHR-203-R, 5.000 tareas dieron controlador 106,5 frente a 112,7 ms, dos fotogramas 348,9 frente a 359,1 ms y persistencia 955,3 frente a 953,8 ms. Motor 35,5 frente a 24,83 ms. Arrastre 114,22 ms/movimiento y 746 MiB de navegador en E2EPro. La suite de distribución llegó a 1.179 MiB de pico de navegador. No se acredita el objetivo de 50 ms o 1 GiB global ni se ha probado el portátil físico. Python medía una pasada distinta. No se usa como referencia de velocidad comparable.

## Interoperabilidad y siguientes contratos

[Microsoft Learn documenta ScheduleFromStart](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/schedulefromstart-element?view=project-client-2016) y [los datos de PredecessorLink](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/predecessorlink-element?view=project-client-2016). Chronos exporta 0, StartDate efectivo y FinishDate objetivo en inversa. Al importar, StartDate no impone un mínimo. Se advierte la posible pérdida de ese límite y del pliegue horario. Una preferencia ASAP sin mínimo deducible exige revisión. XML no conserva la intención de porcentaje dinámico. Se mantiene la conversión MSPDI heredada a minutos y los avisos de compatibilidad. La entrada directa de porcentaje calcula minutos fijos sobre la duración efectiva y rechaza fracciones no representables. CSV de tareas añade dirección, objetivo, mínimo y holgura libre. XLSX e informes indican objetivo y fin previsto. JSON sigue siendo la vía de traslado completo.

Con JDK 21 portátil, laboratorio de [CHR-202-P](AUDITORIA-CHR-202-P.md) y el archivo `e2e/10-inverse.xml` de E2E204A, definir las rutas locales del laboratorio, JDK, XML y opcionalmente `CHRONOS_MPXJ_XSD` con la ruta absoluta del esquema JAXB generado.

```powershell
./scripts/with-v2-sandbox.ps1 External204A -Lab $lab -Jdk $jdk -Xml $xml
```

Se comprobaron los seis casos regenerados, el proyecto 07, EUR/JPY/KWD y el inverso 10. XSD de MPXJ 11/11. ProjectLibre 1.9.3 y 1.9.8 por ImprovedMSPDIReader con el escritor MPXJ incluido, y MPXJ 16.12.2 por su propia API, procesaron los once casos cada uno. El lector expuso en los tres casos inversos ScheduleFrom=1 en su API interna, inicio 05/11/2026 11:30 UTC, fin 17:00, Fabricar 11:30–14:30 y Revisar 15–17. La vuelta XML conservó la dirección inversa, ambas ALAP, el FS +30 y los cuatro extremos al reimportar. Es lectura y escritura por biblioteca. No acredita recálculo de escritorio, GUI, Microsoft Project ni XSD oficial completo.

* CHR-204-B materializará ocurrencias con identidad independiente y límites propios antes de ordenar la red. No usar fechas calculadas como IDs.
* CHR-204-C conservará extremos y tramos de Placement. Antes de admitir pausas deberá demostrar la monotonía de su colocador y revisar el residual de duración. Los descansos actuales no son cortes.
* CHR-205 consumirá las cargas por intervalo. La nivelación por demora de la versión directa queda desactivada en inversa. Requerirá previsualizar movimientos hacia atrás y revalidar la red.
* CHR-206 necesitará identificadores de proyecto, linaje, tarea y recurso, además de revisiones consistentes antes de reservar capacidad compartida. Nada se enlaza por nombre.
