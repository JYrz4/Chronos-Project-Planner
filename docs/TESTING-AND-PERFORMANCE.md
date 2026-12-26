# Pruebas y rendimiento de Chronos v1.3

## Repetir la verificación

1. `npm run typecheck` y `npm run build`.
2. Unitarias en sandbox:

   ```powershell
   $env:CHRONOS_TEST_SANDBOX = 'D:\ruta\absoluta\exclusiva'
   npm test
   ```

   - `scripts/run-tests.mjs` exige `CHRONOS_TEST_SANDBOX` y coloca dentro `CHRONOS_*`, `TEMP`, `TMP`, `TMPDIR`, la caché de compilación de Node y la salida compilada.
   - Verifica las rutas normalizadas, también desde un proceso hijo, antes de ejecutar nada.
   - Ejecuta `node --test` con concurrencia 1 y límite de 180 s por prueba.
   - Si alguna prueba deja archivos temporales, lo informa y termina con código 3.
   - `scripts/test-resolve.mjs` resuelve los paquetes desde el `node_modules` del repositorio.
3. E2E. Defina las cuatro rutas `CHRONOS_*` dentro de `CHRONOS_E2E_OUTPUT` y la ruta de Chrome en `CHRONOS_E2E_BROWSER`. Después ejecute `node scripts/check-v12-e2e.mjs`.
4. `node scripts/check-repository-secrets.mjs`. Es un escaneo local de patrones sobre los archivos candidatos del árbol.

Las pruebas usan datos sintéticos, Chrome sin interfaz y `--disable-gpu`, y servidores en loopback con puerto efímero.

## Cobertura

- `v12-*.test.ts` y las suites anteriores cubren CPM con FS, SS, FF y SF, la EDT, SQLite, papelera, copias y migración.
  - En v1.3 cambian dos expectativas por la convención de hitos. Cada una conserva anotado su valor de v1.2.
- `v13-math` cubre la red PERT decimal, la regla del camino clásico, el hito de inicio, la probabilidad y la convención de hitos.
- `v13-validation` cubre el contrato de validación, los límites, las fechas fuera de rango y `checkProjectBounds`.
- `v13-storage` cubre linaje, operación idempotente, cuarentena, retención escalonada, ajustes no aplicados, vista previa, restauración parcial, descarga por partes y recuperación.
- `v13-tabular` cubre cabeceras y sinónimos, el analizador RFC 4180, los tipos CC/CF, los códigos 0/NA, el reemplazo explícito y la robustez frente a filas sin resolver.
- `v13-xlsx` cubre el tokenizador lineal con presupuesto, las celdas con formato, las entidades, las hojas por nombre y las fechas nativas.
- `v13-exports` cubre las páginas con regiones congeladas, la sangría EDT, el hito al borde del día, el CSV con separador y los rótulos partidos entre palabras.
- `v13-modules` cubre la edición (`engine/editing.ts`), recursos, plantillas y curva S.

Las siete suites `v13-*` fallan sobre 5aef837 y pasan en v1.3. El resultado de la v1.3 es de 79/79.

## Rendimiento medido (banco 07, este equipo, Node 24.16, Chrome 158 sin GPU)

Son mediciones puntuales en este equipo, no un compromiso de latencia.

| Tareas | Plan (cadena PERT) | Guardar (PUT) | Abrir Gantt | Tecla Gantt | Abrir Tabla | Tecla Tabla | Espacios |
|---|---|---|---|---|---|---|---|
| 20 | 6 ms | 7 ms | 185 ms | 34 ms | 133 ms | 33 ms | 117 ms |
| 100 | 11 ms | 13 ms | 187 ms | 33 ms | 184 ms | 33 ms | 117 ms |
| 350 | 11 ms | 17 ms | 219 ms | 33 ms | 267 ms | 34 ms | 133 ms |
| 1.000 | 20 ms | 34 ms | 339 ms | 34 ms | 500 ms | 34 ms | 182 ms |
| 5.000 | 124 ms | 191 ms | 1.020 ms | 33 ms | 2.266 ms | 186 ms | 489 ms |

- **5.000 tareas:**
  - SVG del Gantt en 21 ms, CSV en 10 ms.
  - XLSX: exportar 130 ms, importar 422 ms.
  - Listado de 3,4 MB en 241 ms.
- **Tabla con 5.000 filas.** Monta todas las filas editables, y cada tecla revalida y recalcula el plan completo. Es el límite práctico actual; con 1.000 filas o menos la tecla sigue en unos 33 ms.
- **E2E**, de la Tabla al Gantt: edición de 15 a 36 ms y apertura del Gantt de 82 a 312 ms, entre 20 y 1.000 actividades.

Detalle y trazabilidad: [correcciones v1.3](AUDITORIA-CORRECCIONES-v1.3.md).
