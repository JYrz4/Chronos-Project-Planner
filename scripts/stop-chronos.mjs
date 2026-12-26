import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { resolveStoragePaths, storageProfile } from './profile.mjs';

function livePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function stopChronosInstance(options = {}) {
  const paths = options.runtimeFile
    ? { ...resolveStoragePaths(), runtimeFile: path.resolve(options.runtimeFile) }
    : resolveStoragePaths();
  const profile = options.profile ?? storageProfile(paths);

  if (!fs.existsSync(paths.runtimeFile)) {
    return { status: 'not-running', message: 'No hay ninguna instancia activa registrada para este perfil.' };
  }

  let runtime;
  try {
    runtime = JSON.parse(fs.readFileSync(paths.runtimeFile, 'utf8'));
  } catch {
    throw new Error(`El archivo runtime está dañado o ilegible: ${paths.runtimeFile}`);
  }

  if (
    !runtime ||
    typeof runtime.url !== 'string' ||
    !Number.isInteger(runtime.pid) ||
    runtime.pid <= 0 ||
    !Number.isInteger(runtime.port) ||
    runtime.url !== `http://127.0.0.1:${runtime.port}` ||
    typeof runtime.instance !== 'string' ||
    runtime.instance.length === 0
  ) {
    throw new Error('El marcador runtime no contiene la identidad completa de una instancia verificada de Chronos.');
  }

  if (runtime.profile !== profile) {
    throw new Error('El marcador runtime pertenece a otro perfil de datos; no se detendrá ningún proceso ajeno.');
  }

  if (typeof runtime.shutdownToken !== 'string' || runtime.shutdownToken.length < 32) {
    throw new Error(
      `El marcador runtime carece de shutdownToken autorizado para el PID ${runtime.pid}. Por seguridad, no se terminará ningún proceso sin autenticación ni identidad acreditada.`,
    );
  }

  let health;
  try {
    const res = await fetch(`${runtime.url}/api/health`, { signal: AbortSignal.timeout(1200), redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    health = await res.json();
  } catch {
    if (!livePid(runtime.pid)) {
      try { fs.unlinkSync(paths.runtimeFile); } catch { /* ignore */ }
      return { status: 'stale-cleaned', message: `El servidor PID ${runtime.pid} ya no estaba en ejecución; se limpió el marcador.` };
    }
    throw new Error(
      `No se pudo verificar /api/health en ${runtime.url}. Por seguridad, no se terminará el PID ${runtime.pid} sin confirmación de Chronos.`,
    );
  }

  if (
    health.status !== 'ok' ||
    health.app !== 'chronos' ||
    health.pid !== runtime.pid ||
    health.profile !== profile ||
    health.instance !== runtime.instance
  ) {
    throw new Error('El servicio que responde en el puerto no coincide con esta instancia verificada de Chronos.');
  }

  const sessRes = await fetch(`${runtime.url}/api/session`, { signal: AbortSignal.timeout(1200), redirect: 'error' });
  if (!sessRes.ok) throw new Error('No se pudo obtener el token de sesión local para el cierre.');
  const { token } = await sessRes.json();
  const stopRes = await fetch(`${runtime.url}/api/shutdown`, {
    method: 'POST',
    headers: {
      'x-chronos-session': token,
      'x-chronos-shutdown-token': runtime.shutdownToken,
    },
    signal: AbortSignal.timeout(2000),
    redirect: 'error',
  });
  if (!stopRes.ok) {
    throw new Error(`El servidor rechazó la solicitud de cierre limpio (HTTP ${stopRes.status}); no se forzará SIGTERM.`);
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    let stillAnswering = false;
    try {
      const check = await fetch(`${runtime.url}/api/health`, { signal: AbortSignal.timeout(350), redirect: 'error' });
      stillAnswering = check.ok;
    } catch {
      stillAnswering = false;
    }
    if (!stillAnswering && !livePid(runtime.pid)) {
      return {
        status: 'stopped',
        pid: runtime.pid,
        message:
          `Chronos (PID ${runtime.pid}) cerrado tras confirmar SQLite y su copia de cierre. ` +
          'Nota: cerrar el servidor no guarda cambios aún pendientes únicamente en una pestaña del navegador.',
      };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(`El servidor PID ${runtime.pid} tardó más de 8 s en completar el cierre.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const idx = process.argv.indexOf('--runtime-file');
  const runtimeFile = idx >= 0 ? process.argv[idx + 1] : undefined;
  stopChronosInstance({ runtimeFile })
    .then((outcome) => {
      console.log(`[Chronos] ${outcome.message}`);
    })
    .catch((err) => {
      console.error('[Chronos] ERROR:', err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
