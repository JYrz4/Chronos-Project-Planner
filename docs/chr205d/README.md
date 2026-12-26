# CHR-205-D — Paquete reproducible de cierre y diseño

- `CHR-205-D.md`: dossier técnico completo (`CHR-204-DI` + diseño avanzado de recursos `CHR-205`).
- `probe-chr204-di.mjs` / `probe-chr204-di-results.json`: sondas adversariales y micro-perfilado de `5.000` tareas.
- `chr205-lab.mjs` / `chr205-lab-results.json`: laboratorio aislado con oráculo exacto, contraejemplo Kolisch, inversa, división automática con procedencia, contornos de dedicación, Pareto y contención multi-rama en `1.000` y `5.000` tareas.

## Reproducción

```powershell
# Reejecutar sondas CHR-204-DI (requiere dist-server compilado)
node docs/chr205d/probe-chr204-di.mjs .

# Reejecutar laboratorio RCPSP CHR-205-D
node docs/chr205d/chr205-lab.mjs
```

Ninguno de estos scripts modifica repositorios, perfiles de usuario ni ramas protegidas.
