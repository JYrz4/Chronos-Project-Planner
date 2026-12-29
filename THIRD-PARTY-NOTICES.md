# Avisos de Licencias y Componentes de Terceros — Chronos `2.0.0-beta.2`

Chronos se distribuye bajo licencia **MIT** (texto completo incluido en [`LICENSE`](LICENSE)). Todas las distribuciones preparadas para Windows x64 incluyen los textos completos de licencia (no únicamente enlaces URL).

## 1. Textos completos incluidos en cada paquete Windows x64

- **`LICENSE`**: licencia MIT completa de Chronos.
- **`dist/chronos/3rdpartylicenses.txt`**: textos de licencia completos generados durante la compilación para todas las bibliotecas incluidas en el cliente (`@angular/*`, `rxjs`, `tslib`, `zone.js`, `@fontsource/*`, etc.).
- **`node_modules/fflate/LICENSE`**: texto MIT completo de `fflate@0.8.3` utilizado por `dist-server`.
- **`runtime/node/LICENSE`** *(exclusivo de Modalidad B)*: texto completo oficial `LICENSE` de Node.js (MIT más avisos de V8, OpenSSL, libuv y restantes componentes embebidos). El empaquetador rechaza construir Modalidad B si falta este texto completo o si se intenta sustituir por un enlace o aviso mínimo.

## 2. Dependencias de ejecución

| Componente | Versión (`package-lock.json`) | Uso | Licencia |
|---|---|---|---|
| `fflate` | `0.8.3` | Lectura y generación ZIP/XLSX/PDF en cliente y servidor | `MIT` |
| `@angular/common`, `@angular/compiler`, `@angular/core`, `@angular/forms`, `@angular/platform-browser`, `@angular/router` | `22.3.2` | Compilados estáticamente en `dist/chronos/browser` | `MIT` |
| `rxjs` | `7.8.2` | Compilado estáticamente en `dist/chronos/browser` | `Apache-2.0` |
| `tslib` | `2.9.1` | Compilado estáticamente en `dist/chronos/browser` | `0BSD` |
| `zone.js` | `0.15.1` | Compilado estáticamente en `dist/chronos/browser` | `MIT` |
| `@fontsource/fraunces`, `@fontsource/ibm-plex-mono`, `@fontsource/ibm-plex-sans` | `5.3.0` | Fuentes locales integradas en CSS compilado | `OFL-1.1` |

## 3. Entorno de ejecución Node.js (solo en Modalidad B si se incluye `node.exe`)

- **Node.js `>=24.0.0` (Windows x64)**: Licencia **MIT** (contiene componentes OpenSSL, V8, libuv, zlib, c-ares y dependencias documentadas en el archivo completo `LICENSE` oficial de Node.js que acompaña al paquete oficial `win-x64.zip`).

## 4. Herramientas de desarrollo y pruebas (excluidas de la distribución ligera de usuario)

- `@angular/build`, `@angular/cli` (`22.3.2`, `MIT`), `@angular/compiler-cli` (`22.3.2`, `MIT`)
- `typescript` (`6.0.3`, `Apache-2.0`)
- `@types/node` (`22.20.7`, `MIT`)
- `playwright-core` (`1.65.2`, `Apache-2.0` — solo para automatización E2E en desarrollo; usa Chrome/Edge instalado en el sistema).

En esta beta, la actualización de Angular incorpora transitivamente Zod y @standard-schema/spec (MIT), además de Lightning CSS y sus binarios específicos de plataforma (MPL-2.0), utilizados exclusivamente durante compilación, no distribuidos como ejecutables o bibliotecas en el ZIP de código fuente. Se conserva el inventario exacto en package-lock.json y el archivo generado de avisos de cliente.
