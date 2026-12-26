# CHR-206-A · Arquitectura Persistente de Carteras y Programas

**Rama:** `chr-206-a-arquitectura-carteras` (base: `chr-205-i-consolidacion-recursos` @ `0596656fb51ee6a6e012b1dc4f9ba65c36ae5119`)  
**Estado:** Implementado y verificado en sandbox aislado. Sin activar dependencias inter-proyecto (`CHR-206-B`) ni pools de recursos compartidos / nivelación multiproyecto (`CHR-206-C`).

---

## 1. Decisiones de arquitectura

1. **Pertenencia única estricta (*single-home*)**: `portfolio_memberships.project_id` es `UNIQUE`. Cada proyecto pertenece como máximo a un contenedor (independiente sin cartera, raíz de cartera o programa anidado sin ciclos). Esto elimina el doble conteo en totales y resúmenes.
2. **Identidades estructuradas sin colisión de delimitadores**: `encodeRefKey` / `decodeRefKey` (`engine/portfolio-types.ts`) serializan tuplas con `JSON.stringify([...])`, evitando colisiones ante `:`, `/`, `\`, espacios o Unicode. Nunca se empareja por nombre ni código.
3. **Independencia estricta del proyecto individual**: vincular, mover o desvincular un proyecto nunca muta su `payload_json`, `revision` ni `lineage` en la tabla `projects`. Los motores `working-minutes/v1..v6` y `legacy-day/v1` siguen funcionando de forma aislada.
4. **Agregación económica exacta por divisa**: `engine/portfolio-economics.ts` opera en unidades mínimas con `BigInt` (`EUR`: 2, `USD`: 2, `JPY`: 0, `KWD`: 3), separa `0n` de `null` (*No disponible*), excluye proyectos `simulation` y no realiza conversiones implícitas de tipo de cambio.
5. **Esquema SQLite aditivo y versionado (`schema_version = 2`)**:
   - `schema_meta`: control de versión idempotente; rechaza versiones futuras incompatibles (`v > 2`).
   - `portfolios`, `programs`, `portfolio_memberships`: jerarquía con `PRAGMA foreign_keys = ON`.
   - `portfolio_history`: auditoría persistente de cambios organizativos con reversión atómica para operaciones reversibles (`ON CONFLICT DO UPDATE`, evitando borrados en cascada de `INSERT OR REPLACE`).
   - `coordinated_operations`: registro persistente de idempotencia (`operationId` + `request_hash` SHA-256).
6. **Transacciones coordinadas atómicas (`BEGIN IMMEDIATE`)**: `PortfolioStore.applyCoordinatedTransaction()` valida vector de revisiones, `lineage` esperado, `expectedStructureRevision` y esquema completo antes de escribir ninguna fila. Cualquier fallo o excepción intermedia (`beforeCommitHook`) revierte toda la transacción (`ROLLBACK`). Reintentar con el mismo `operationId` y payload devuelve `{ replayed: true }`; reusarlo con payload distinto devuelve `409 OPERATION_CONFLICT`.
7. **Exportación e importación nativa (`chronos-portfolio/v1`)**: modos `structure-only` y `full`, firma de integridad `sha256` sobre JSON canónico y política explícita de colisión (`skip` / `replace`) con confirmación obligatoria.
8. **Contratos inertes para CHR-206-B / CHR-206-C**: `ExternalDependencyDraft` (`status: 'inactive-draft'`), `SharedResourcePoolContract` y `PoolResourceBindingContract` (`status: 'inactive-contract'`) quedan tipados pero desconectados del planificador y del nivelador.

---

## 2. API HTTP añadida (`/api/portfolio/*`)

Todas las mutaciones mantienen las protecciones locales (`X-Chronos-Session` y validación de origen en `server/security.ts`):

- `GET /api/portfolio/tree`
- `GET /api/portfolio/summaries`
- `GET /api/portfolio/history?limit=N`
- `POST /api/portfolio/undo`
- `POST /api/portfolio/portfolios` · `PUT/PATCH/DELETE /api/portfolio/portfolios/:id`
- `POST /api/portfolio/programs` · `PUT/PATCH/DELETE /api/portfolio/programs/:id`
- `PUT /api/portfolio/memberships` · `DELETE /api/portfolio/memberships/:projectId`
- `POST /api/portfolio/coordinated-transaction`
- `GET /api/portfolio/export?mode=full|structure-only`
- `POST /api/portfolio/import`

---

## 3. Benchmarks de escala en SQLite

Medidos en disco temporal local (`node --input-type=module`, mediana de 5 ejecuciones):

| Proyectos | Carteras | Programas | `getTree()` | `getSummaries()` | `export structure-only` | `export full` | Tamaño `full` |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 5 | 1 | 2 | 0,17 ms | 0,16 ms | 0,33 ms | 0,52 ms | 16,9 kB |
| 20 | 1 | 2 | 0,17 ms | 0,35 ms | 0,22 ms | 1,28 ms | 63,6 kB |
| 50 | 3 | 6 | 0,23 ms | 0,77 ms | 0,49 ms | 2,96 ms | 158,9 kB |
| 100 | 5 | 10 | 0,35 ms | 1,46 ms | 0,75 ms | 5,13 ms | 316,4 kB |

---

## 4. Verificación ejecutada

- **Build producción (`npm run build`)**: bundle inicial **653,79 kB** raw / **175,61 kB** transferido (presupuesto `< 800 kB`). `portfolio-page` diferido en **32,73 kB** raw / **8,65 kB** transferido.
- **Pruebas unitarias (`CHR-206-A`)**: `tests/chr206a-portfolio.test.ts` (**6/6 OK**), incluyendo codificación inyectiva de referencias, ciclos de programas, `BigInt` (`EUR`, `USD`, `JPY`, `KWD`), migración idempotente + rechazo de `v99`, independencia byte a byte de proyectos, atomicidad SQLite real + `ROLLBACK` ante excepción intermedia + idempotencia `operationId` y verificación SHA-256 en exportación/importación.
- **E2E en Chrome real (`E2E206A`)**: **8/8 OK** (`render-cartera-1366x768`, `create-portfolio-persisted`, `create-program-persisted`, `assign-project-preserves-v6`, `reload-persistence`, `timeline-individual-svg`, `history-audit-visible`, `responsive-dark-1280x720`).
- **Hallazgos reales corregidos durante la verificación**:
  1. `undoLastOrganizationalChange()` usaba `INSERT OR REPLACE`, que con `PRAGMA foreign_keys = ON` fallaba cuando un programa tenía subprogramas o membresías hijas. Se reemplazó por `INSERT ... ON CONFLICT(id) DO UPDATE SET ...`.
  2. `getSummaries()` dejaba `endDate = null` en proyectos `legacy-day/v1` sin `finishDate`. Ahora estima el rango para la vista general SVG a partir de `startDate` y la suma de duraciones (sin presentarlo como ruta crítica).

---

## 5. Riesgos y límites conocidos

- La línea temporal en `/cartera` muestra cronogramas individuales (en proyectos `legacy-day/v1` la fecha final es una estimación aproximada). No calcula ruta crítica ni dependencias inter-proyecto (`CHR-206-B`).
- No hay migración automática ni obligatoria de bases de datos de usuario reales; el esquema se aplica de forma aditiva al abrir cualquier base compatibile.
- `deleteProgram` y `deletePortfolio` se registran como operaciones de auditoría no reversibles mediante el botón *Deshacer* simple (porque afectan múltiples referencias en bloque), pero **nunca** eliminan proyectos.
- Se mantienen las limitaciones heredadas de `CHR-205-I` (sin pools compartidos ni nivelación multiproyecto hasta `CHR-206-C`).
