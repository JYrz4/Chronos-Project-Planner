# CHR-202-P · Interoperabilidad MSPDI

**Dictamen favorable para el subconjunto ensayado en bibliotecas.** No certifica equivalencia de escritorio. Base `chr-202-robustez` en `6b3aa021268dadda604683ddd78c770d0c8f41b1`. Se consultaron las auditorías CHR-200 y CHR-202 y la matriz. No se encontró una copia independiente de CHR-202-V en el historial local. Los identificadores V-01 a V-04 proceden del encargo.

## V-01 · Escala y archivos anteriores

[Microsoft describe CurrencyDigits como precisión de presentación](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/currencydigits-element?view=project-client-2016). Su documentación de 2007 enumera 0–2. No es el exponente del coste XML. [DatatypeConverter de MPXJ](https://github.com/joniles/mpxj/blob/master/src/main/java/org/mpxj/mspdi/DatatypeConverter.java) diferencia parseCurrency/printCurrencyMandatory y parseRate/printRateMandatory. La observación de ambos lectores respalda esa distinción. Microsoft Project no se ejecutó. No queda acreditada la presentación de KWD con tres cifras en ese producto.

Para una moneda con d decimales, el coste XML es el entero interno multiplicado por 100 y dividido por 10^d. La tarifa se expresa en unidades principales por hora o unidad material. StandardRateFormat no multiplica la tarifa. El conversor usa aritmética decimal entera, límite absoluto de 100 000 000 000 unidades menores y rechazo de costes no representables. Las tarifas temporales se redondean a precisión de moneda con aviso. Un código de moneda desconocido se rechaza. Si falta CurrencyCode se mantiene el valor histórico EUR indicado en la revisión.

Se aceptan abonos reales con signo. Los presupuestos y las tarifas negativos no caben en el modelo actual. El coste total tiene prioridad sobre los componentes para no sumar dos veces. RemainingCost se obtiene por diferencia si hay presupuesto y coste real. Con dos de los tres campos explícitos se puede reconstruir el tercero. Si los tres difieren se avisa y prevalecen Cost y ActualCost. El remanente no se persiste independientemente. No se agregan automáticamente campos de horas extra, coste por uso o tablas distintas de la 0. La base económica utiliza Baseline 0, sin suplir costes ausentes con importes actuales.

**Importación histórica.** SaveVersion 14 expresa el formato, sin identificar al emisor. No hay marca fiable en los XML originales de Chronos. Para un XML original anterior a esta corrección, seleccionar «XML antiguo de Chronos» antes de validar o usar `costEncoding: 'chronos-legacy'`. Así 600 equivale a 600 unidades principales. Por defecto equivale a 6. Las tarifas permanecen iguales. Cambiar la opción invalida la propuesta. Si el origen es dudoso, cotejar un importe conocido antes de confirmar. Para archivos ya reescritos por otra aplicación hay que comprobar las cifras y recuperar el JSON original si se perdió información.

El escritor empaquetado con ProjectLibre puede expresar 123,4 como la expansión decimal exacta del doble binario. Solo se abrevia cuando coincide íntegramente esa representación. La prueba rechaza una cifra adicional arbitraria. Ambos escritores pueden omitir ActualCost igual a cero. Se recupera con Cost menos RemainingCost cuando ambos están presentes, dejando aviso y procedencia. Sin esos datos queda desconocido.

## V-02 y V-03 · Referencias y tiempo

El lector de ProjectLibre crea un recurso sin nombre con UID -65535. Solo se ignora su perfil de campos y valores por defecto. Se rechazan nombre, tarifa, calendario, UID duplicado u otros negativos. En el caso 05 ambos escritores crean además trabajo sin personal. MPXJ puede omitir la fila de recurso. Se exige tarea hoja, trabajo real coincidente, suma de trabajo real y restante, unidades y marcas compatibles, sin asignación real simultánea ni fechas contradictorias. El trabajo se conserva sin fabricar personal.

Cada recurso de trabajo recibe su propio calendario derivado vacío con BaseCalendarUID. El recurso material no lo necesita. Antes, las lecturas de 04 y 06 sustituían el nombre base por el del último recurso. Ahora los tres bancos conservan el nombre del proyecto y la relación de los derivados con UID 1. Los UID positivos importados de calendarios concretos, tareas y recursos se reservan antes de asignar nuevos. Los alias vacíos se resuelven al padre y pueden recibir otro UID al exportar. Los calendarios con cambios se materializan con su semana y excepciones efectivas. Se conserva la programación comprobada, no el árbol de herencia editable completo. Las pruebas internas cubren turnos nocturnos, sustitución de jornada y continuidad tras medianoche.

Los escritores de ProjectLibre 1.9.3 y 1.9.8 sustituyen el comienzo de la primera tarifa por 1984-01-01. En 06 y 07 también repiten el fin inclusivo de un tramo como principio del siguiente. Con ese patrón completo se avisa y se pasa al minuto siguiente. La primera fecha perdida no se inventa. El comparador registra el cambio y contrasta la vigencia desde el inicio del proyecto. No se garantiza el historial anterior ni la recuperación de una tarifa futura si el escritor borró su fecha. MPXJ 16.12.2 devolvió 65 como tarifa general en 07, frente a 50 en ProjectLibre. La tabla conservó 50 hasta el 3 de noviembre inclusive y 65 desde el día 4. Chronos utiliza la tarifa vigente en la fecha de seguimiento.

## V-04 · Tres comprobaciones diferentes

1. **Orden.** [Secuencia Project de Microsoft](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/xml-schema-for-the-project-element?view=project-client-2016) y orden JAXB de MPXJ. Se verificaron Project, Task, Resource, Calendar, Assignment, Rate, Baseline, excepciones y enlaces en los documentos ensayados. La prueba previa situaba Manual al final. Para SaveVersion 14 se situó entre Name y Type. Se actualizaron los importes de entrada de la prueba de valor planificado manteniendo sus aserciones económicas.
2. **XSD.** 16/16 documentos válidos con el esquema generado por JAXB de MPXJ mediante SchemaFactory de Java 21. No equivale al esquema oficial. La [copia pública de pj14](https://github.com/nasa/CertWare/blob/master/net.certware.planning.mspdi/model/mspdi_pj14.xsd) de 2022 bytes está truncada y no compiló. No se modificó para obtener un resultado positivo.
3. **Semántica.** Se leyeron objetos externos antes de escribir y se reimportaron sus salidas. Se compararon tareas, duración, asignaciones, dependencias, desfases, tarifas, disponibilidad, semanas, excepciones, fin calculado, importes y presupuestos de base. El fin tras la vuelta lo calcula Chronos. No se ejecutó el planificador gráfico de ProjectLibre.

### Resultados observados

| Caso | Evidencia |
|---|---|
| 01 | Resumen, dos tareas de dos días y un hito de duración cero. |
| 02 | Dos jornadas partidas, excepción del 4 de noviembre y fin de vuelta el 5 a las 17 h. |
| 03 | Cuatro enlaces, incluido adelanto de una hora y desfase transcurrido. |
| 04 | 50 % y 20 unidades de material. Coste calculado de 460 en la exportación de Chronos (4 × 40 + 20 × 15). Supervisión sin tarifa mantiene el coste desconocido. |
| 05 | Antes se interpretaban 6 de coste, 3,50 reales y 5 de base. Ahora se leen 600, 350 y 500. |
| 06 | Dos tarifas y restricción. En la exportación de Chronos se leen 520 por 8 h a 65. |
| 07 | Tareas 2 y 3 de noviembre de 2026 de 08 a 17 h UTC, enlace FS, calendario partido, festivo, recurso y tarifas. Primer paquete con 600 de coste y fijo, 350 reales, 250 restantes y 500 de base en los tres lectores. |
| 08 | 1234 unidades menores dan 12,34 EUR, 1234 JPY y 1,234 KWD. Los tres lectores interpretaron los abonos opuestos y las tres vueltas preservaron el signo. |

En 04 y 06 el XML manual no trae presupuesto. Chronos exporta el coste calculado y su reimportación lo convierte en un importe explícito. El banco distingue los dos recorridos y verifica ese efecto. El XML no conserva la procedencia de la estimación. Usar JSON para mantenerla.

**Diagnóstico del NullPointerException.** Las seis entradas históricas fallaron en MSPDIWriter.writeProjectProperties de ProjectLibre 1.9.8 al desempaquetar getCurrencyDigits() nulo. Añadir únicamente CurrencyDigits=2 al 05 permitió escribir con la misma JVM headless. El campo es opcional en la documentación. Es una limitación del escritor ante datos mínimos. Los seis casos corregidos incluyen el dato. Los originales se conservan en Git. Para extraerlos sin alterar el árbol usar `git archive --format=zip -o originales.zip 6b3aa021268dadda604683ddd78c770d0c8f41b1 tests/fixtures/projectlibre-manual` con destino nuevo.

## Reproducción externa

En un directorio vacío fuera del repositorio usar Temurin 21 portátil (probado 21.0.13.1+2), [ProjectLibre 1.9.8](https://sourceforge.net/projects/projectlibre/files/ProjectLibre/1.9.8/) y [1.9.3](https://sourceforge.net/projects/projectlibre/files/ProjectLibre/1.9.3/). Obtener [MPXJ 16.12.2](https://repo.maven.apache.org/maven2/net/sf/mpxj/mpxj/16.12.2/) y dependencias con Maven portátil, POM mínimo con dependencia net.sf.mpxj:mpxj:16.12.2 y objetivo dependency:copy-dependencies. Aislar user.home, java.io.tmpdir, repositorio Maven y temporales. Usar zona UTC y java.awt.headless=true. No instalar en Chronos.

SHA-256 de los ZIP 1.9.8 y 1.9.3 y del JAR MPXJ respectivamente

```text
380C569399CFD54471BF45F33F8DF08818B3A0D12A1F8724B96DADE0EBFCCE9A
1256FA9D4906A957389AE6F35E79B9D84A90C15D2C432CDD916FFFF420F7C1EC
B7138826C03953AD15F16AC1B816E0AFBC5C1622F1DC1F0BBC1FFDDE6597B4CE
```

Tras compilar Chronos, desde el laboratorio en PowerShell, con $repo apuntando al worktree y java, javac y node disponibles en el proceso

```powershell
node "$repo/scripts/check-mspdi-external.mjs"
javac -d . "$repo/scripts/MspdiProbe.java"
$manual = (Resolve-Path "$repo/tests/fixtures/projectlibre-manual/*.xml").Path
$generated = (Resolve-Path '0*.xml').Path
$all = $manual + $generated
java -cp 'target/dependency/*' "$repo/scripts/MspdiSchema.java" $all
foreach ($version in '1.9.3','1.9.8','mp') {
  $mode = 'pl'
  $cp = "..;../projectlibre-$version/projectlibre.jar;../projectlibre-$version/lib/*"
  if ($version -eq 'mp') { $mode = 'mp'; $cp = '..;../target/dependency/*' }
  foreach ($kind in 'manual','generated') {
    $out = "$version-$kind"
    $files = if ($kind -eq 'manual') { $manual + (Resolve-Path 07*.xml,08*.xml).Path } else { $generated }
    New-Item -ItemType Directory $out -ErrorAction Stop
    Push-Location $out
    try {
      java -Djava.awt.headless=true -Duser.timezone=UTC -cp $cp MspdiProbe $mode $files
      if ($LASTEXITCODE) { throw 'Lectura o escritura fallida' }
    } finally { Pop-Location }
    node "$repo/scripts/check-mspdi-external.mjs" $out
    if ($LASTEXITCODE) { throw 'Diferencia en la vuelta' }
  }
}
```

Se ejecutaron dos series de diez por biblioteca, ambas con el 07 y las tres variantes 08. Son 16 entradas distintas por biblioteca. Las seis series superaron las comparaciones de ámbito descrito. ProjectLibre usa ImprovedMSPDIReader y el MSPDIWriter incluido en su JAR. No se invocó ModifiedMSPDIWriter con el proyecto nativo de escritorio. MPXJ usó sus clases MSPDIReader y MSPDIWriter. **GUI de ProjectLibre y Microsoft Project pendientes.** Para la prueba interactiva abrir en un perfil desechable, revisar valores de la tabla antes de recalcular, guardar en otro XML y cotejar fechas, costes y base tras la vuelta.

## Regresión de Chronos

Se ejecutó scripts/with-v2-sandbox.ps1 con Build, Unit, E2EV1, E2E, E2EPro, E2EManagement, E2EPhase4 y E2EPhase5A. Windows PowerShell 5.1 evitó el fallo de carga de Microsoft.PowerShell.Security al heredar PSModulePath de PowerShell 7 en dos pruebas de firma. No se cambió Authenticode. Typecheck y producción correctos. 169/169 unitarias (158 existentes y 11 nuevas). 31/31 E2E en Chrome 159 sin excepciones. Se repitieron compilación, unitarias y los cuatro recorridos de fase 4 tras los últimos ajustes exclusivos del importador. Las demás suites corresponden a la ejecución completa anterior. Se revisó la captura real del selector histórico y se comprobó que cambiarlo invalida la confirmación.

En el último recorrido de fase 4 con 1000 tareas, Node sin limitación de CPU midió 22,64 ms de exportación XML y 34,79 ms de importación. Son medidas puntuales de esta máquina. El escáner del repositorio revisó 195 archivos de texto entre 228 candidatos sin coincidencias.
