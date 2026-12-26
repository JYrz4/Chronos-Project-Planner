# Guía Rápida para el Portátil de Clase — Chronos `2.0.0-dev.6`

Guía práctica en español para usar Chronos en un portátil Windows de forma estable, sin Internet después de preparar el paquete y protegiendo tus proyectos en SQLite.


**Candidata CHR-300:** en paquete Modalidad A requiere Node 24+ y navegador ya instalados; no requiere npm ni red al abrir. Desde el repo, primero ejecuta PREPARAR_CHRONOS.cmd o npm ci + npm run build. Economía está en Cartera y es de solo consulta. Para probar sin tocar tus proyectos habituales, usa una carpeta de datos propia mediante CHRONOS_DATA_DIR antes de iniciar. Los tipos FX declarados no se persisten automáticamente.

---

## 1. Dónde están tus archivos y tus proyectos

- **Carpeta del programa:** donde copies Chronos (por ejemplo `D:\Chronos-2.0.0-dev.6` o `C:\Aplicaciones\Chronos`). Admite rutas con espacios y tildes/Unicode.
- **Carpeta de tus datos (separada del programa):** `%LOCALAPPDATA%\Chronos-v2\`
  - Contiene tu base de datos `chronos.sqlite`, tus copias automáticas en `backups\` y el marcador temporal `chronos.runtime.json` mientras está abierto.
  - Gracias a esta separación, **extraer una nueva versión en una carpeta nueva nunca borra tus proyectos**.

---

## 2. Cómo usar los 6 accesos en Windows

1. **`PREPARAR_CHRONOS.cmd`** *(solo si partes del código fuente en lugar de un paquete ya preparado)*
   - Instala las dependencias locales (`npm ci`) y compila la aplicación por primera vez.
2. **`INICIAR_CHRONOS.cmd`** *(uso diario en clase)*
   - Haz **doble clic**. Arranca el servidor local en `127.0.0.1` en el primer puerto libre desde `4300` y abre el navegador automáticamente.
   - Si ya estaba abierto en este mismo perfil, **evita duplicados** y simplemente vuelve a abrir la pestaña conectada al proyecto activo.
   - En un paquete ya preparado no intenta descargar ni compilar nada (usa `runtime\node\node.exe` en Modalidad B sin requerir Node ni `npm` en el sistema).
3. **`VERIFICAR_CHRONOS.cmd`**
   - Comprueba la integridad interna de todos los archivos respecto a `dist-manifest.json` (`SHA-256` y tamaños exactos) en paquetes preparados, o los artefactos compilados en código fuente. Devuelve un código distinto de cero ante cualquier alteración o archivo extra.
4. **`ACTUALIZAR_CHRONOS.cmd`**
   - En código fuente, recompila la aplicación tras actualizar archivos sin tocar tus datos en `%LOCALAPPDATA%\Chronos-v2`.
   - En paquetes preparados sin carpeta `src`, extrae siempre la nueva versión en una **carpeta nueva y limpia** (nunca sobrescribas encima de una distribución anterior) y tus proyectos en `%LOCALAPPDATA%\Chronos-v2` se conservarán intactos.
5. **`RECUPERAR_CHRONOS.cmd`** *(recuperación sin depender de `npm`)*
   - Diagnostica `chronos.sqlite`, lista copias verificadas (`--list`) y permite apartar una base dañada sin borrarla (`--set-aside --confirm`) usando el runtime integrado en Modalidad B o el `node` del sistema.
6. **`CERRAR_CHRONOS.cmd`**
   - Cierra únicamente la instancia activa de Chronos de este perfil tras acreditar su identidad y `shutdownToken`, asegurando el cierre limpio de SQLite y la copia automática de cierre sobre los datos ya guardados en disco.
   - **Aviso importante:** cerrar el servidor (`CERRAR_CHRONOS.cmd` o `Ctrl + C`) **no garantiza guardar una edición que siga pendiente únicamente en memoria dentro de una pestaña del navegador**. Comprueba antes que la pastilla superior muestre **`✓ Guardado en SQLite`** (o pulsa `Ctrl + S`).

---

## 3. Buenas prácticas al trabajar en clase

- **Fíjate en la pastilla superior de estado antes de cerrar:**
  - `✓ Guardado en SQLite`: tus cambios ya están confirmados en disco.
  - `⚠ Error al guardar` o tarjeta roja superior: si el navegador tuviera lleno su almacenamiento temporal (`QuotaExceededError`) o no respondiera el servidor local, pulsa inmediatamente **«Descargar copia JSON ahora»** antes de cerrar la pestaña.
- **Atajos útiles:** `Ctrl + S` (guardar ahora), `Ctrl + K` (buscar en proyectos/tareas), `Ctrl + Z / Ctrl + Y` (deshacer/rehacer), `Alt + P` (modo presentación), `?` (ayuda de atajos).
- **Copias en carpeta externa:** en **Informes › Copias de seguridad**, puedes indicar una carpeta adicional (por ejemplo un pendrive o carpeta sincronizada local) y usar **«Crear copia ahora»**.
- **Consumo orientativo en portátil:** el objetivo de funcionamiento habitual de servidor + navegador en proyectos docentes y medios permanece por debajo de **1 GiB** de RAM en equipos Windows de 8 GB.

---

## 4. Cómo pasar tus proyectos de un PC a otro

Tienes dos formas compatibles e independientes de rutas locales:

1. **Un proyecto concreto (`.json` de Chronos):**
   - En el PC origen, ve a **Informes** (o a **Plan por horas**) y pulsa **«Proyecto de Chronos (.json)»**. (Para intercambiar con ProjectLibre, usa **«.xml»**, sabiendo que riesgos, escenarios y datos exclusivos solo viajan completos en `.json`).
   - En el PC destino, entra en **Importar**, selecciona el archivo `.json` y pulsa **«Confirmar apertura»**.
2. **Todos tus proyectos, papelera y copias de golpe (copia completa):**
   - En el PC origen, en **Informes › Copias de seguridad**, pulsa **«Descargar copia completa (.json)»**.
   - En el PC destino, en **Informes › Copias de seguridad**, pulsa **«Importar respaldo (.json)»** y confirma tras revisar el resumen previo.

---

## 5. Qué hacer si aparece un problema al abrir (`recuperación`)

Si alguna vez se apaga el portátil de golpe durante una escritura y Chronos detecta un problema al abrir `chronos.sqlite`:

1. No borres ni reescribas archivos manualmente; Chronos deja la base dañada intacta.
2. En la carpeta del programa, abre una terminal y consulta el diagnóstico y tus copias disponibles (**sin necesidad de `npm`**):
   ```cmd
   RECUPERAR_CHRONOS.cmd --list
   ```
   *(Equivalente directo en Modalidad B: `runtime\node\node.exe scripts\recover-chronos.mjs --list`; en código fuente también funciona `npm run recover -- --list`).*
3. Si necesitas apartar la base dañada conservándola intacta para arrancar limpio:
   ```cmd
   RECUPERAR_CHRONOS.cmd --set-aside --confirm
   ```
   *(Equivalente directo en Modalidad B: `runtime\node\node.exe scripts\recover-chronos.mjs --set-aside --confirm`).*
4. Vuelve a abrir con **`INICIAR_CHRONOS.cmd`** y restaura tu última copia desde **Informes › Copias de seguridad**.
