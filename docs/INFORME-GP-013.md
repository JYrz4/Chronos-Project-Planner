# Informe técnico GP-013 Chronos v1.3

La versión 1.3.0 corrige los 56 hallazgos de la tercera auditoría (de Claude, sobre `5aef837`, v1.2.0) y revisa de nuevo los 30 hallazgos de Codex. Las verificaciones usan exclusivamente datos sintéticos, en un sandbox con todas las rutas de escritura comprobadas.

## Causas estructurales atendidas

Más allá de cada caso, se corrigieron las causas comunes:

- **Validación que saneaba en lugar de validar.** Ahora hay un contrato explícito: ausente → valor por defecto, presente e inválido → error, vacío → se conserva. Los límites se aplican al plan completo.
- **Tres importadores y lectores frágiles.** Hay un importador común. El XLSX usa un tokenizador lineal con presupuesto, en un worker, y el pegado usa un analizador RFC 4180 con sinónimos exactos.
- **Copias que mezclaban ajustes, retención y verificación.** Los ajustes no se importan, la retención es escalonada, la verificación usa el mismo contrato que la restauración y la restauración parcial es explícita.
- **Lotes «todo o nada» frente a una fila dañada.** Hay cuarentena e integridad en tres niveles.
- **Revisión insuficiente para identificar una base.** Se añaden linaje y operación idempotente.
- **Un modelo entero para calendario y PERT.** Hay una red decimal, una regla de camino clásico, una convención de hitos y probabilidad de finalización.
- **Estado de guardado global.** El estado es por proyecto, con editores pendientes en la Tabla y el inspector.

## Revalidación

- La suite unitaria pasa 79/79. Las siete suites nuevas fallan sobre 5aef837.
- Los 15 bancos de la auditoría se ejecutaron sobre la versión corregida. Los resultados originales se conservan y se añaden complementos cuando el banco usaba una API o un selector retirado.
- El E2E pasa completo.
- La revalidación encontró y corrigió cinco defectos más:
  - inspector con cambios no confirmados y la píldora en «Guardado»;
  - contraste en tema oscuro;
  - desbordamiento de las tablas de Informes a 390 px;
  - búsqueda cuadrática en la Tabla;
  - rótulos del Gantt partidos a mitad de palabra.

## Estado

No queda ningún P0 ni P1 abierto. Queda pendiente A-48 (P3): avisos en las dependencias de desarrollo, que exigen Angular CLI 22, una actualización mayor que se ha excluido. Producción tiene 0 avisos.

El informe de Gemini no se encontró, y ninguno de sus hallazgos se declara cerrado. La trazabilidad completa está en [AUDITORIA-CORRECCIONES-v1.3.md](AUDITORIA-CORRECCIONES-v1.3.md). La matriz anterior se conserva en [AUDITORIA-CORRECCIONES-v1.2.md](AUDITORIA-CORRECCIONES-v1.2.md).
