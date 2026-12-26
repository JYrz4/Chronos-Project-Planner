# Distribución Ligera Windows x64 — Chronos `2.0.0-dev.6`

Este documento describe el empaquetado reproducible y no destructivo, las dos modalidades, sus comprobaciones de seguridad e integridad y el inventario de dependencias y licencias.

> [!NOTE]
> **Política de repositorio:** El repositorio Git contiene el código fuente y los scripts reproducibles (`scripts/build-dist-windows.mjs`), nunca el binario `node.exe` ni paquetes `.zip` compilados.

---

## 1. Modalidades de distribución

| Aspecto | Modalidad A (`A-sistema-node24`) | Modalidad B (`B-autocontenida`) |
|---|---|---|
| **Requisito previo en el portátil** | Node.js `>= 24.0.0` instalado en el sistema + navegador web | **Solo navegador web del sistema** (`Edge` o `Chrome`, ya en Windows) |
| **Binario Node incluido** | No | Sí (`runtime/node/node.exe`, verificando firma/arquitectura/licencia) |
| **Archivos en el paquete** | **170 archivos** *(medido en `2.0.0-dev.6`)* | `+2` archivos (`runtime/node/node.exe` y `runtime/node/LICENSE` completo) |
| **Tamaño sin comprimir** | **3,77 MiB** (`3.948.851` bytes en `2.0.0-dev.6`) | `~91,8 MiB` aprox. con binario oficial x64 + `LICENSE` completo |
| **Tamaño comprimido `.zip`** | **1,76 MiB** (`1.846.507` bytes en `2.0.0-dev.6`) | `~35,2 MiB` aprox. |
| **Compilación o descarga al iniciar** | Ninguna | Ninguna |

---

## 2. Protecciones del empaquetador (no destructivo)

`scripts/build-dist-windows.mjs` genera cada distribución únicamente en un **directorio nuevo y exclusivo**:

- **Prohibición de borrado automático:** nunca elimina carpetas de destino ni distribuciones anteriores (`fs.rmSync` sobre `--out` eliminado). Si el directorio de destino `--out` o el archivo `--zip-out` ya existen (incluso vacíos), el empaquetador los rechaza sin modificar su contenido (`flag: 'wx'` al escribir `.zip` y `dist-manifest.json`).
- **Rutas rechazadas:** unidades raíz (`C:\`, UNC), rutas de sistema (`Windows`, `Program Files`, `ProgramData`), carpetas raíz de usuario (`USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP` raíz), el propio repositorio Git o cualquiera de sus subcarpetas y ancestros, perfiles de datos de Chronos (`%LOCALAPPDATA%\Chronos*`, `CHRONOS_DATA_DIR`, etc.) y cualquier enlace simbólico o junction en la jerarquía.
- **Validación previa completa:** todas las rutas, artefactos compilados y la inspección de `node.exe` se validan **antes** de crear el directorio de salida, de modo que un error de preparación nunca deja restos ni afecta a directorios existentes.

---

## 3. Verificación previa de `node.exe` y licencias para Modalidad B

Antes de ejecutar o copiar el binario pasado en `--node-exe`, `inspectAuthorizedNodeExe` realiza todas estas comprobaciones:

1. **Archivo regular y nombre exacto:** rechaza enlaces simbólicos/junctions y nombres distintos de `node.exe`.
2. **Cabecera PE de Windows x64 (antes de ejecutar):** lee la firma `MZ` / `PE\0\0`, exige `Machine = 0x8664` (`AMD64`) y formato `PE32+` (`0x020B`), rechazando scripts o binarios falsos antes de invocar ningún proceso.
3. **Procedencia Authenticode y `VersionInfo` en Windows (antes de ejecutar):** exige firma digital `Status = Valid`, firmante oficial `OpenJS Foundation` / `Node.js Foundation`, `ProductName = Node.js` y `FileVersion >= 24`.
4. **Sonda aislada de ejecución:** solo tras superar los pasos 1–3, comprueba `win32`, `x64`, `>= 24.0.0`, soporte `node:sqlite` y coincidencia exacta con `FileVersion`.
5. **Licencia completa obligatoria (`runtime/node/LICENSE`):** exige el texto completo oficial `LICENSE` de Node.js (MIT + avisos de `V8`, `OpenSSL` y `libuv`, nunca solo un enlace URL).
   - **Nota verificada en este equipo (`2.0.0-dev.6`):** el binario `C:\Program Files\nodejs\node.exe` (`v24.16.0`) supera la inspección PE x64 y Authenticode (`Valid`, `OpenJS Foundation`), pero el instalador MSI en `Program Files` **no incluye** el archivo `LICENSE` de Node.js. Por seguridad y cumplimiento, el empaquetador **rechaza** generar Modalidad B salvo que se utilice el paquete oficial `node-v24.x-win-x64.zip` (que sí trae `LICENSE` junto a `node.exe`) o se aporte `--node-license <ruta>` apuntando al `LICENSE` oficial correspondiente. No se descargan binarios automáticamente.

---

## 4. Generación reproducible e integridad frente a autenticidad

```powershell
# Modalidad A (carpeta nueva y exclusiva fuera del repositorio)
node scripts/build-dist-windows.mjs --out C:\Distribuciones\Chronos-2.0.0-dev.6-Win64-A --zip

# Modalidad B (desde paquete oficial node-v24.x-win-x64.zip extraído localmente)
node scripts/build-dist-windows.mjs --out C:\Distribuciones\Chronos-2.0.0-dev.6-Win64-B --node-exe C:\Herramientas\node-v24.16.0-win-x64\node.exe --zip
```

Para comprobar integridad en `dist-manifest.json`:

```powershell
node scripts/build-dist-windows.mjs --verify C:\Distribuciones\Chronos-2.0.0-dev.6-Win64-A
# o desde dentro del paquete con doble clic:
VERIFICAR_CHRONOS.cmd
```

- **Reglas estrictas de `verifyWindowsDist`:** exige `schema === 'chronos-dist/v1'`, `modality` válida, `targetArch === 'win32-x64'`, `fileCount === files.length` y suma exacta de `totalBytes`; rechaza rutas absolutas, `../`, `\`, duplicados insensibles a mayúsculas, archivos extra no declarados, enlaces simbólicos/junctions y cualquier escape fuera de `realpathSync` de la carpeta de distribución. En Modalidad B exige además `runtime/node/node.exe` y `runtime/node/LICENSE`.
- **Integridad vs. autenticidad:** esta comprobación acredita la **integridad interna respecto al `dist-manifest.json` local**, no la autenticidad criptográfica externa del distribuidor del paquete.

---

## 5. Contenido incluido, lanzadores y licencias

- **Incluido:** `dist/chronos/browser/**`, `dist/chronos/3rdpartylicenses.txt` (textos completos de licencias frontend), `dist-server/**`, `node_modules/fflate/**` (incluido `LICENSE`), `package.json` mínimo, `scripts/` (`launch-chronos.mjs`, `profile.mjs`, `build-manifest.mjs`, `recover-chronos.mjs`, `stop-chronos.mjs`, `build-dist-windows.mjs`), `INICIAR_CHRONOS.cmd`, `VERIFICAR_CHRONOS.cmd`, `RECUPERAR_CHRONOS.cmd`, `CERRAR_CHRONOS.cmd`, `LICENSE`, `THIRD-PARTY-NOTICES.md`, `GUIA-PORTATIL.md` y `dist-manifest.json`.
- **Excluido absolutamente:** `src/`, `tests/`, `.angular/`, `.git/`, herramientas de compilación y pruebas (`@angular/*`, `typescript`, `playwright-core`, etc.), bases SQLite personales y copias de seguridad.

| Archivo | Función | ¿Descarga o compila? |
|---|---|---|
| [`PREPARAR_CHRONOS.cmd`](../PREPARAR_CHRONOS.cmd) | Prepara el entorno desde código fuente (`npm ci` + `npm run build`). | Sí (solo bajo orden explícita) |
| [`INICIAR_CHRONOS.cmd`](../INICIAR_CHRONOS.cmd) | Arranca Chronos preparado (`runtime\node\node.exe` o `node` en `PATH`) y abre el navegador sin duplicados. | **No** en paquetes preparados |
| [`VERIFICAR_CHRONOS.cmd`](../VERIFICAR_CHRONOS.cmd) | Comprueba integridad SHA-256 (`dist-manifest.json`) sin expansión prematura de `%errorlevel%`; devuelve código `!= 0` ante fallos. | No |
| [`RECUPERAR_CHRONOS.cmd`](../RECUPERAR_CHRONOS.cmd) | Diagnostica SQLite (`--list`) y aparta bases dañadas (`--set-aside --confirm`) sin depender de `npm`. | No |
| [`ACTUALIZAR_CHRONOS.cmd`](../ACTUALIZAR_CHRONOS.cmd) | Recompila código fuente o indica extraer la nueva distribución en carpeta nueva y limpia sin tocar `%LOCALAPPDATA%\Chronos-v2`. | Solo recompila código fuente |
| [`CERRAR_CHRONOS.cmd`](../CERRAR_CHRONOS.cmd) | Cierra únicamente la instancia acreditada mediante `POST /api/shutdown` + `shutdownToken` y `/api/health` exacto (sin fallback `SIGTERM`). | No |

---

## 6. Resumen de licencias (`package-lock.json`)

El análisis de `package-lock.json` contabiliza **504 paquetes** totales con licencias abiertas permisivas (`MIT` 372, `ISC` 70, `BlueOak-1.0.0` 17, `Apache-2.0` 16, `BSD-2-Clause` 15, `BSD-3-Clause` 7, `OFL-1.1` 3, `0BSD`/`CC0-1.0`/`CC-BY-3.0`/`CC-BY-4.0` 1 c/u). Todos los textos completos aplicables al runtime se entregan físicamente dentro del paquete (`LICENSE`, `dist/chronos/3rdpartylicenses.txt`, `node_modules/fflate/LICENSE` y, en Modalidad B, `runtime/node/LICENSE`). Ver [`THIRD-PARTY-NOTICES.md`](../THIRD-PARTY-NOTICES.md).

**Consumo objetivo en portátil:** `< 1 GiB` combinado de RAM en uso habitual en equipos de 8 GB.
