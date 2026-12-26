# Inventario de Licencias y Derechos — Chronos

Fecha de revisión: 2026-12-03

## 1. Código fuente propio

- **Licencia:** MIT ([LICENSE](../LICENSE)).
- Incluye el motor de planificación (`engine/`), servidor HTTP/SQLite (`server/`), componentes e interfaz Angular (`src/`), iconografía SVG propia (`public/favicon.svg`) y los cinco proyectos ficticios de demostración.

---

## 2. Dependencias de producción (`dependencies`)

| Paquete | Versión especificada | Licencia declarada | Uso |
| :--- | :--- | :--- | :--- |
| `@angular/core`, `common`, `compiler`, `forms`, `platform-browser`, `router` | `^20.3.35` | MIT | Framework frontend Angular 20 LTS |
| `rxjs` | `^7.8.1` | Apache-2.0 | Flujos reactivos requeridos por Angular |
| `tslib` | `^2.8.1` | 0BSD | Helpers estándar de TypeScript |
| `zone.js` | `~0.15.0` | MIT | Detección de cambios Angular |
| `fflate` | `^0.8.3` | MIT | Compresión/descompresión ZIP OOXML para Excel `.xlsx` |
| `@fontsource/fraunces` | `^5.1.0` | SIL OFL 1.1 | Tipografía serif editorial self-hosted |
| `@fontsource/ibm-plex-sans` | `^5.1.0` | SIL OFL 1.1 | Tipografía principal de interfaz self-hosted |
| `@fontsource/ibm-plex-mono` | `^5.1.0` | SIL OFL 1.1 | Tipografía tabular monoespaciada self-hosted |

---

## 3. Dependencias de desarrollo (`devDependencies`)

| Paquete | Versión especificada | Licencia declarada | Uso |
| :--- | :--- | :--- | :--- |
| `@angular/build`, `@angular/cli`, `@angular/compiler-cli` | `^20.3.35` | MIT | Compilación AOT y empaquetado de producción |
| `typescript` | `~5.8.2` | Apache-2.0 | Compilador TypeScript |
| `@types/node` | `^22.13.0` | MIT | Definiciones de tipos para Node.js |
| `playwright-core` | `^1.51.1` | Apache-2.0 | Automatización E2E, benchmarks sin GPU y capturas |

---

Las pruebas usan `node:test`, integrado en Node.js. `vitest` ya no es una dependencia del proyecto.

## 4. Módulos integrados del entorno de ejecución

- **Node.js `node:sqlite`, `node:http`, `node:fs`, `node:path`:** incluidos en Node.js v24 (licencia MIT / SQLite dominio público).
- **Generador PDF (`engine/pdf.ts`) y diagramas SVG:** implementación propia sin librerías de terceros ni fuentes propietarias incrustadas.
