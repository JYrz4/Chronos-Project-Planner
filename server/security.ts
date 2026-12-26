import type http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none';",
  );
}

export function isAllowedLocalRequest(req: http.IncomingMessage, devOrigin?: string): boolean {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  try {
    const url = new URL(`http://${host}`);
    const localPort = req.socket.localPort;
    if (!LOOPBACK_HOSTS.has(url.hostname)) return false;
    if (localPort && Number(url.port || 80) !== localPort && url.origin !== devOrigin) return false;
    const origin = req.headers.origin;
    return !origin || origin === url.origin;
  } catch {
    return false;
  }
}

export function validateApiMutationRequest(
  req: http.IncomingMessage,
  sessionToken: string,
): { ok: true } | { ok: false; status: number; message: string } {
  const token = req.headers['x-chronos-session'];
  const actual = typeof token === 'string' ? Buffer.from(token) : Buffer.alloc(0);
  const expected = Buffer.from(sessionToken);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return {
      ok: false,
      status: 403,
      message: 'La sesión local de Chronos ha caducado o no es válida.',
    };
  }
  return { ok: true };
}
