import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  PROJECT_TEMPLATES,
  createQuickGanttProject,
} from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { managementTransition, taskTransition } from '../engine/management-validation.js';
import type { ExternalDependencyStatus } from '../engine/portfolio-types.js';
import type { ChronosProject } from '../engine/types.js';
import { LIMITS, validateProjectPayload } from '../engine/validation.js';
import { BackupManager, MAX_BACKUP_BYTES, type ConflictStrategy } from './backups.js';
import { ChronosDatabase } from './db.js';
import { LevelingJobManager } from './leveling-jobs.js';
import { applySecurityHeaders, isAllowedLocalRequest, validateApiMutationRequest } from './security.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

export interface ChronosServerOptions {
  dbPath: string;
  backupDir?: string | null;
  staticDir?: string;
  profile?: string;
  version?: string;
  instance?: string;
  devOrigin?: string;
  shutdownToken?: string;
  onShutdown?: () => void;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// A project body may carry a small envelope around the project JSON itself.
const PROJECT_BODY_BYTES = LIMITS.projectBytes + 64 * 1024;

async function readJsonBody(req: http.IncomingMessage, limit = PROJECT_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  if (Number(req.headers['content-length'] ?? 0) > limit) {
    req.resume();
    throw new Error('BODY_TOO_LARGE');
  }
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      req.resume();
      throw new Error('BODY_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

// The client computes schedules, resources and tracking itself (only for the open project and on demand).
// Sending them for every project in every listing was the cost of A-16/A-49, so responses carry the project only.
function envelope(project: ChronosProject) {
  return { project };
}

function operationIdOf(req: http.IncomingMessage): string | null {
  const value = req.headers['x-chronos-operation'];
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(value) ? value : null;
}

function conflictStrategy(value: unknown): ConflictStrategy {
  return value === 'skip' || value === 'replace' ? value : 'keep-both';
}

function isWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function pickFolderDialogWindows(): Promise<{ selectedPath: string | null; cancelled?: boolean; unsupported?: boolean }> {
  if (process.platform !== 'win32') {
    return { selectedPath: null, unsupported: true };
  }
  const script = `
    Add-Type -AssemblyName System.Windows.Forms
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = 'Selecciona la carpeta externa para copias de seguridad de Chronos'
    $dlg.ShowNewFolderButton = $true
    $result = $dlg.ShowDialog()
    if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
      Write-Output $dlg.SelectedPath
    }
  `;
  try {
    const out = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      encoding: 'utf-8',
      timeout: 60_000,
    });
    const selected = (out.stdout ?? '').trim();
    if (selected) {
      return { selectedPath: selected };
    }
    return { selectedPath: null, cancelled: true };
  } catch {
    return { selectedPath: null, unsupported: true };
  }
}

export function createChronosApp(options: ChronosServerOptions): {
  server: http.Server;
  db: ChronosDatabase;
  backups: BackupManager;
  levelingJobs: LevelingJobManager;
} {
  const db = new ChronosDatabase(options.dbPath);
  const resolvedBackupDir =
    options.backupDir !== undefined
      ? options.backupDir
      : options.dbPath === ':memory:'
        ? null
        : path.join(path.dirname(path.resolve(options.dbPath)), 'backups');
  const backups = new BackupManager(db, resolvedBackupDir, options.version);
  const levelingJobs = new LevelingJobManager();
  const changed = (reason = 'auto') => {
    try { backups.markDirty(); backups.createBackup(reason); }
    catch (error) { console.error('[Chronos] Copia pendiente:', error instanceof Error ? error.message : 'error de almacenamiento'); }
  };
  const staticDir = options.staticDir ?? path.resolve(process.cwd(), 'dist', 'chronos', 'browser');
  const token = randomBytes(32).toString('base64url');
  // Rows that do not satisfy the contract (historic or damaged) are listed as unavailable instead of
  // breaking the whole list. The check is memoised per stored version, so listing stays cheap (A-16, A-49).
  const verdicts = new Map<string, { key: string; ok: boolean }>();
  const safeProjectList = (includeArchived = true) => {
    const unavailable: string[] = [];
    const projects = db.listProjects(includeArchived, (id) => unavailable.push(id)).flatMap((project) => {
      const key = `${project.revision}:${project.lineage}`;
      let verdict = verdicts.get(project.id);
      if (verdict?.key !== key) {
        verdict = { key, ok: validateProjectPayload(project).ok };
        verdicts.set(project.id, verdict);
      }
      if (!verdict.ok) { unavailable.push(project.id); return []; }
      return [envelope(project)];
    });
    return { projects, unavailable };
  };
  const integrity = () => {
    const { projects, trash, damaged } = db.inspect();
    return {
      physical: db.physicalIntegrity(),
      healthyProjects: projects.length,
      healthyTrash: trash.length,
      damaged: damaged.map(({ payloadText, ...row }) => ({ ...row, bytes: Buffer.byteLength(payloadText) })),
      quarantine: db.listQuarantine(),
    };
  };

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    if (!isAllowedLocalRequest(req, options.devOrigin)) {
      sendJson(res, 403, { error: 'Origen o servidor local no autorizado.' });
      return;
    }
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      sendJson(res, 400, { error: 'Ruta no válida.' });
      return;
    }
    let parsedUrl: URL;
    try { parsedUrl = new URL(rawUrl, 'http://127.0.0.1'); }
    catch { sendJson(res, 400, { error: 'Ruta no válida.' }); return; }
    const pathname = parsedUrl.pathname;

    // API Routes
    if (pathname.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (method !== 'GET' && method !== 'HEAD') {
        const sec = validateApiMutationRequest(req, token);
        if (!sec.ok) {
          sendJson(res, sec.status, { error: sec.message });
          return;
        }
      }

      try {
        if (pathname === '/api/session' && method === 'GET') {
          sendJson(res, 200, { token, profile: options.profile ?? null });
          return;
        }
        if (pathname === '/api/shutdown' && method === 'POST') {
          const expected = options.shutdownToken ? Buffer.from(options.shutdownToken) : Buffer.alloc(0);
          const rawHeader = req.headers['x-chronos-shutdown-token'];
          const actual = typeof rawHeader === 'string' ? Buffer.from(rawHeader) : Buffer.alloc(0);
          if (!expected.length || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
            sendJson(res, 403, { error: 'Token de cierre no válido.' });
            return;
          }
          sendJson(res, 200, { ok: true, shuttingDown: true });
          setTimeout(() => options.onShutdown?.(), 25);
          return;
        }
        if (pathname === '/api/health' && method === 'GET') {
          sendJson(res, 200, {
            status: 'ok',
            app: 'chronos',
            version: options.version ?? '1.3.0',
            engine: 'chronos-cpm-pert/v1',
            sqlite: true,
            pid: process.pid,
            profile: options.profile ?? null,
            instance: options.instance ?? null,
          });
          return;
        }

        // Storage, Backups & Trash Endpoints
        if (pathname === '/api/storage/status' && method === 'GET') {
          const listing = safeProjectList();
          sendJson(res, 200, {
            dbPath: options.dbPath,
            defaultBackupDir: backups.getLocalBackupDir(),
            settings: backups.getSettings(),
            projectCount: listing.projects.length,
            unavailableProjects: listing.unavailable,
            trashCount: db.listTrash().length,
            quarantineCount: db.listQuarantine().length,
            backups: backups.listBackups(),
            space: backups.spaceReport(),
          });
          return;
        }

        if (pathname === '/api/storage/integrity' && method === 'GET') {
          sendJson(res, 200, integrity());
          return;
        }

        if (pathname === '/api/storage/quarantine' && method === 'POST') {
          const body = (await readJsonBody(req)) as { table?: string; id?: string; confirm?: boolean };
          if (body.confirm !== true) { sendJson(res, 400, { error: 'Apartar una fila requiere confirmación expresa.' }); return; }
          const table = body.table === 'deleted_backups' ? 'deleted_backups' : body.table === 'projects' ? 'projects' : null;
          if (!table || typeof body.id !== 'string') { sendJson(res, 400, { error: 'Fila no válida.' }); return; }
          const result = db.quarantineRow(table, body.id);
          if (!result.ok) { sendJson(res, 409, { error: result.error }); return; }
          changed('quarantine');
          sendJson(res, 200, { quarantineId: result.quarantineId, integrity: integrity() });
          return;
        }

        const quarantineMatch = /^\/api\/storage\/quarantine\/([^/]+)\/download$/.exec(pathname);
        if (quarantineMatch && method === 'GET') {
          const id = decodeURIComponent(quarantineMatch[1]!);
          const text = db.getQuarantineText(id);
          if (text === null) { sendJson(res, 404, { error: 'Entrada de cuarentena no encontrada.' }); return; }
          // Served as an inert download: never rendered or interpreted by the application.
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="chronos-cuarentena-${id.replace(/[^A-Za-z0-9_-]/g, '')}.txt"`,
          });
          res.end(text);
          return;
        }

        if (pathname === '/api/storage/settings' && method === 'PUT') {
          const body = (await readJsonBody(req)) as Parameters<BackupManager['updateSettings']>[0];
          const updated = backups.updateSettings(body);
          if (!updated.ok) {
            sendJson(res, updated.wouldRemove ? 409 : 400, { error: updated.error, wouldRemove: updated.wouldRemove ?? 0 });
            return;
          }
          sendJson(res, 200, {
            settings: updated.settings,
            pruned: updated.pruned,
            backups: backups.listBackups(),
          });
          return;
        }

        if (pathname === '/api/storage/pick-backup-folder' && method === 'POST') {
          const result = await pickFolderDialogWindows();
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/api/backups' && method === 'GET') {
          sendJson(res, 200, {
            settings: backups.getSettings(),
            backups: backups.listBackups(),
          });
          return;
        }

        if (pathname === '/api/backups/now' && method === 'POST') {
          const resBak = backups.createBackup('manual', true);
          sendJson(res, resBak.created ? 201 : 503, {
            created: resBak.created,
            filename: resBak.filename ?? null,
            settings: resBak.settings,
            backups: backups.listBackups(),
          });
          return;
        }

        if (pathname === '/api/backups/download' && method === 'GET') {
          // Compact JSON within the import limit; a larger library is split in restorable parts.
          const { parts, omitted } = backups.buildDownloadParts();
          const index = Number(parsedUrl.searchParams.get('part') ?? 1);
          if (!Number.isInteger(index) || index < 1 || index > parts.length) {
            sendJson(res, 404, { error: 'Parte de copia inexistente.', parts: parts.length });
            return;
          }
          const dateTag = new Date().toISOString().slice(0, 10);
          const suffix = parts.length > 1 ? `-parte-${index}-de-${parts.length}` : '';
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="chronos-backup-${dateTag}${suffix}.json"`,
            'X-Chronos-Parts': String(parts.length),
            'X-Chronos-Omitted': String(omitted),
            'Access-Control-Expose-Headers': 'X-Chronos-Parts, X-Chronos-Omitted',
          });
          res.end(parts[index - 1]);
          return;
        }

        if (pathname === '/api/backups/preview' && method === 'POST') {
          const body = (await readJsonBody(req, MAX_BACKUP_BYTES)) as Record<string, unknown>;
          let raw: unknown = body;
          if (typeof body.filename === 'string') {
            try { raw = backups.readStoredBackup(body.filename.trim(), body.location === 'external' ? 'external' : 'local'); }
            catch (error) { sendJson(res, 400, { error: error instanceof Error ? error.message : 'No se pudo leer la copia.' }); return; }
          }
          const preview = backups.previewPackage(raw);
          if (!preview.ok) { sendJson(res, 400, { error: preview.error }); return; }
          sendJson(res, 200, preview.report);
          return;
        }

        const backupItemMatch = /^\/api\/backups\/(local|external)\/([^/]+)$/.exec(pathname);
        if (backupItemMatch && method === 'DELETE') {
          const deleted = backups.deleteBackup(decodeURIComponent(backupItemMatch[2]!), backupItemMatch[1] as 'local' | 'external');
          if (!deleted.ok) { sendJson(res, 400, { error: deleted.error }); return; }
          sendJson(res, 200, { deleted: true, backups: backups.listBackups() });
          return;
        }

        if (pathname === '/api/backups/restore' && method === 'POST') {
          const body = (await readJsonBody(req)) as {
            filename?: string;
            location?: 'local' | 'external';
            partial?: boolean;
            conflict?: string;
          };
          const filename = String(body.filename ?? '').trim();
          const location = body.location === 'external' ? 'external' : 'local';
          const restored = backups.restoreBackup(filename, location, { partial: body.partial === true, conflict: conflictStrategy(body.conflict) });
          if (!restored.ok) {
            sendJson(res, restored.needsConfirmation ? 409 : 400, { error: restored.error, report: restored.report ?? null });
            return;
          }
          sendJson(res, 200, {
            restoredCount: restored.restoredCount,
            skipped: restored.skipped,
            conflicts: restored.conflicts,
            quarantined: restored.quarantined,
            report: restored.report,
            projects: safeProjectList().projects,
            backups: backups.listBackups(),
          });
          return;
        }

        if (pathname === '/api/trash' && method === 'GET') {
          sendJson(res, 200, db.listTrash());
          return;
        }

        if (pathname === '/api/trash' && method === 'DELETE') {
          const purged = db.emptyTrash();
          if (purged) changed('purge-trash');
          sendJson(res, 200, { purged });
          return;
        }

        const trashRestoreMatch = /^\/api\/trash\/([^/]+)\/restore$/.exec(pathname);
        if (trashRestoreMatch && method === 'POST') {
          const trashId = decodeURIComponent(trashRestoreMatch[1]!);
          const restored = db.transaction(() => {
            const project = db.restoreFromTrash(trashId);
            return project ? envelope(project) : null;
          });
          if (!restored) {
            sendJson(res, 404, { error: 'Elemento no encontrado en la papelera.' });
            return;
          }
          changed('restore-trash');
          sendJson(res, 200, restored);
          return;
        }

        const trashItemMatch = /^\/api\/trash\/([^/]+)$/.exec(pathname);
        if (trashItemMatch && method === 'DELETE') {
          const trashId = decodeURIComponent(trashItemMatch[1]!);
          const deleted = db.purgeTrashItem(trashId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Elemento no encontrado en la papelera.' });
            return;
          }
          changed('purge-trash');
          sendJson(res, 200, { deleted: true, trashId });
          return;
        }

        // Projects API
        if (pathname === '/api/projects' && method === 'GET') {
          const includeArchived = parsedUrl.searchParams.get('includeArchived') !== 'false';
          const q = (parsedUrl.searchParams.get('q') ?? '').trim().toLowerCase();
          let list = safeProjectList(includeArchived).projects;
          if (q) {
            list = list.filter(
              ({ project: p }) =>
                p.name.toLowerCase().includes(q) ||
                p.code.toLowerCase().includes(q) ||
                p.objective.toLowerCase().includes(q) ||
                p.tasks.some((t) => t.title.toLowerCase().includes(q)) ||
                p.resources.some((r) => r.name.toLowerCase().includes(q)),
            );
          }
          sendJson(
            res,
            200,
            list,
          );
          return;
        }

        if ((pathname === '/api/projects/load-demos' || pathname === '/api/projects/reset-demos') && method === 'POST') {
          db.loadDemos();
          changed('load-demos');
          sendJson(
            res,
            200,
            safeProjectList().projects,
          );
          return;
        }

        if (pathname === '/api/projects/remove-demos' && method === 'POST') {
          if (db.listProjects(true, () => undefined).length > 0) {
            backups.createBackup('pre-remove-demos', true);
          }
          const result = db.removeDemos();
          if (result.removedIds.length) changed('remove-demos');
          sendJson(res, 200, {
            removedIds: result.removedIds,
            projects: safeProjectList().projects,
          });
          return;
        }

        if (pathname === '/api/projects/import' && method === 'POST') {
          const body = await readJsonBody(req, MAX_BACKUP_BYTES);

          // Multi-project backup package support (chronos-backup/v1)
          if (
            typeof body === 'object' &&
            body !== null &&
            ['chronos-backup/v1', 'chronos-backup/v2'].includes(String((body as Record<string, unknown>).schema))
          ) {
            const restored = backups.restorePackage(body, {
              partial: parsedUrl.searchParams.get('partial') === '1',
              conflict: conflictStrategy(parsedUrl.searchParams.get('conflict')),
            });
            if (!restored.ok) {
              sendJson(res, restored.needsConfirmation ? 409 : 400, { error: restored.error, report: restored.report ?? null });
              return;
            }
            const imported = restored.imported.map(envelope);
            sendJson(res, 201, { imported, count: imported.length, skipped: restored.skipped, conflicts: restored.conflicts,
              quarantined: restored.quarantined, report: restored.report });
            return;
          }

          const validated = validateProjectPayload(body);
          if (!validated.ok) {
            sendJson(res, 400, { error: 'Validación fallida', details: validated.errors });
            return;
          }
          const saved = db.transaction(() => envelope(db.importProject({ ...validated.project, lineage: undefined })));
          changed('import');
          sendJson(res, 201, saved);
          return;
        }

        if (pathname === '/api/projects' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          let project: ChronosProject;
          if (body.mode === 'quick-gantt' && Array.isArray(body.rows)) {
            project = createQuickGanttProject(
              String(body.name ?? 'Cronograma rápido'),
              String(body.startDate ?? new Date().toISOString().slice(0, 10)),
              body.rows as Array<{ title: string; durationDays: number; ownerName?: string; sequential?: boolean }>,
              body.calendar as ChronosProject['calendar'] | undefined,
            );
          } else if (typeof body.templateId === 'string') {
            const tpl = PROJECT_TEMPLATES.find((t) => t.id === body.templateId) ?? PROJECT_TEMPLATES[0]!;
            project = tpl.build(
              typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
              typeof body.startDate === 'string' && body.startDate.trim() ? body.startDate.trim() : undefined,
            );
          } else {
            project = body as unknown as ChronosProject;
          }
          const validated = validateProjectPayload(project);
          if (!validated.ok) {
            sendJson(res, 400, { error: 'Proyecto inválido', details: validated.errors });
            return;
          }
          const saved = db.insertProject({ ...validated.project, revision: undefined, lineage: undefined }, operationIdOf(req));
          if (!saved) {
            sendJson(res, 409, { error: 'Ya existe un proyecto con ese identificador.' });
            return;
          }
          changed();
          sendJson(res, 201, envelope(saved));
          return;
        }

        const baselineMatch = /^\/api\/projects\/([^/]+)\/baselines$/.exec(pathname);
        if (baselineMatch && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const stored = db.getProject(decodeURIComponent(baselineMatch[1]!));
          if (!stored) {
            sendJson(res, 404, { error: 'Proyecto no encontrado.' });
            return;
          }
          const current = validateProjectPayload(stored);
          if (!current.ok) { sendJson(res, 400, { error: 'El proyecto guardado no es válido.', details: current.errors }); return; }
          const proj = current.project;
          if (proj.professionalPlan) {
            sendJson(res, 400, { error: 'Capture la línea base desde el planificador por minutos.' });
            return;
          }
          if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length > 200)) {
            sendJson(res, 400, { error: 'El nombre de la línea base debe tener como máximo 200 caracteres.' });
            return;
          }
          const sched = scheduleProject(proj);
          const snapId = `base-${randomUUID()}`;
          const now = new Date().toISOString();
          proj.baselines.push({
            id: snapId,
            name:
              typeof body.name === 'string' && body.name.trim()
                ? body.name.trim()
                : `Línea base ${proj.baselines.length + 1}`,
            createdAt: now,
            entries: proj.tasks.map((t) => {
              const s = sched.scheduledById[t.id]!;
              return {
                taskId: t.id,
                startDate: s.startDate,
                endDate: s.endDate,
                durationDays: s.durationDays,
                progress: t.progress,
              };
            }),
          });
          proj.activeBaselineId = snapId;
          proj.changeLog.unshift({
            id: `chg-${Date.now().toString(36)}`,
            timestamp: now,
            action: 'Línea base',
            summary: `Capturada nueva línea base (${proj.baselines.length}).`,
          });
          proj.changeLog = proj.changeLog.slice(0, 60);
          // The complete result is validated before it is written (A-37).
          const next = validateProjectPayload(proj);
          if (!next.ok) { sendJson(res, 400, { error: 'La línea base dejaría el proyecto inválido.', details: next.errors }); return; }
          const saved = db.updateProject(next.project, stored.revision!, stored.lineage);
          if (!saved) {
            sendJson(res, 409, { error: 'El proyecto cambió durante la captura.' });
            return;
          }
          changed();
          sendJson(res, 201, envelope(saved));
          return;
        }

        const itemMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
        if (itemMatch) {
          const id = decodeURIComponent(itemMatch[1]!);
          if (method === 'GET') {
            const proj = db.getProject(id);
            if (!proj) {
              sendJson(res, 404, { error: 'Proyecto no encontrado.' });
              return;
            }
            sendJson(res, 200, envelope(proj));
            return;
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req);
            const validated = validateProjectPayload(body);
            if (!validated.ok) {
              sendJson(res, 400, { error: 'Validación fallida', details: validated.errors });
              return;
            }
            const next = { ...validated.project, id };
            const stored = db.getProject(id);
            if (stored && Boolean(stored.professionalPlan) !== Boolean(next.professionalPlan)) {
              sendJson(res, 409, { error: 'El motor de un proyecto guardado se conserva. Cree una copia para convertirlo.' });
              return;
            }
            const operation = operationIdOf(req);
            if (stored?.professionalPlan && stored.revision === next.revision && stored.lineage === next.lineage && next.professionalPlan) {
              const invalid = managementTransition(stored?.management, next.management, next.professionalPlan)
                ?? taskTransition(stored.professionalPlan, next.professionalPlan, next.management);
              if (invalid) {
                sendJson(res, 400, { error: invalid });
                return;
              }
            }
            const saved = next.revision === undefined ? null : db.updateProject(next, next.revision, next.lineage, operation);
            if (!saved) {
              const state = db.getProjectState(id);
              // A retry of a write that SQLite already committed (its response was lost) is not a conflict.
              if (state && operation && state.lastOperation === operation) {
                sendJson(res, 200, { ...envelope(db.getProject(id)!), replayed: true });
                return;
              }
              sendJson(res, 409, { error: 'El proyecto ha cambiado. Compare la revisión guardada con su borrador local.',
                current: state ? { revision: state.revision, lineage: state.lineage } : null });
              return;
            }
            changed();
            const wantsCompact = req.headers['x-chronos-ack'] === 'compact';
            const rawObj = body as Record<string, unknown>;
            const hasExactOuterMatch =
              rawObj && typeof rawObj === 'object' && !('schema' in rawObj) &&
              ['code', 'calendar', 'phases', 'tasks', 'dependencies', 'resources', 'assignments', 'baselines', 'changeLog', 'category', 'objective', 'description', 'status']
                .every((k) => k in rawObj) &&
              saved.id === rawObj.id &&
              saved.name === rawObj.name &&
              saved.code === rawObj.code &&
              saved.description === rawObj.description &&
              saved.objective === rawObj.objective &&
              saved.status === rawObj.status &&
              saved.category === rawObj.category &&
              saved.startDate === rawObj.startDate &&
              saved.modelVersion === rawObj.modelVersion &&
              saved.isDemo === rawObj.isDemo &&
              saved.professionalPlan === next.professionalPlan &&
              saved.management === next.management &&
              typeof saved.lineage === 'string' && saved.lineage.length > 0 &&
              saved.lineage === next.lineage &&
              typeof saved.updatedAt === 'string' && saved.updatedAt.length > 0;
            if (wantsCompact && hasExactOuterMatch) {
              sendJson(res, 200, {
                ack: true,
                id: saved.id,
                revision: saved.revision,
                lineage: saved.lineage,
                updatedAt: saved.updatedAt,
              });
              return;
            }
            sendJson(res, 200, envelope(saved));
            return;
          }
          if (method === 'DELETE') {
            const deleted = db.deleteProject(id, 'user-delete');
            if (!deleted) {
              sendJson(res, 404, { error: 'Proyecto no encontrado.' });
              return;
            }
            changed();
            sendJson(res, 200, { deleted: true, id });
            return;
          }
        }

        // Portfolio Architecture Routes (CHR-206-A)
        if (pathname === '/api/portfolio/tree' && method === 'GET') {
          sendJson(res, 200, db.portfolio.getTree());
          return;
        }
        if (pathname === '/api/portfolio/summaries' && method === 'GET') {
          sendJson(res, 200, db.portfolio.getSummaries());
          return;
        }
        if (pathname === '/api/portfolio/history' && method === 'GET') {
          const limitParam = Number(parsedUrl.searchParams.get('limit') ?? 30);
          const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.trunc(limitParam), 1), 200) : 30;
          sendJson(res, 200, { history: db.portfolio.listHistory(limit) });
          return;
        }
        if (pathname === '/api/portfolio/undo' && method === 'POST') {
          const result = db.portfolio.undoLastOrganizationalChange();
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('portfolio-undo');
          sendJson(res, 200, result.data);
          return;
        }
        if (pathname === '/api/portfolio/portfolios' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createPortfolio(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('portfolio-create');
          sendJson(res, 201, result.data);
          return;
        }
        const portfolioMatch = pathname.match(/^\/api\/portfolio\/portfolios\/([^/]+)$/);
        if (portfolioMatch) {
          const portfolioId = decodeURIComponent(portfolioMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updatePortfolio(portfolioId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('portfolio-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const confirm = parsedUrl.searchParams.get('confirm') === 'true';
            const result = db.portfolio.deletePortfolio(portfolioId, confirm);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('portfolio-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/programs' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createProgram(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('program-create');
          sendJson(res, 201, result.data);
          return;
        }
        const programMatch = pathname.match(/^\/api\/portfolio\/programs\/([^/]+)$/);
        if (programMatch) {
          const programId = decodeURIComponent(programMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updateProgram(programId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('program-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const confirm = parsedUrl.searchParams.get('confirm') === 'true';
            const strategy = parsedUrl.searchParams.get('strategy') === 'unlink' ? 'unlink' : 'reparent';
            const result = db.portfolio.deleteProgram(programId, strategy, confirm);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('program-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/memberships' && method === 'PUT') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.upsertMembership(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('membership-upsert');
          sendJson(res, 200, result.data);
          return;
        }
        const membershipMatch = pathname.match(/^\/api\/portfolio\/memberships\/([^/]+)$/);
        if (membershipMatch && method === 'DELETE') {
          const projectId = decodeURIComponent(membershipMatch[1]);
          const result = db.portfolio.unlinkProject(projectId);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('membership-delete');
          sendJson(res, 200, result.data);
          return;
        }
        if (pathname === '/api/portfolio/coordinated-transaction' && method === 'POST') {
          const body = (await readJsonBody(req, Math.max(PROJECT_BODY_BYTES, 16 * 1024 * 1024))) as Parameters<typeof db.portfolio.applyCoordinatedTransaction>[0];
          const result = db.portfolio.applyCoordinatedTransaction(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          if (!result.data.replayed) changed('coordinated-transaction');
          sendJson(res, 200, result.data);
          return;
        }
        if (pathname === '/api/portfolio/export' && method === 'GET') {
          const mode = parsedUrl.searchParams.get('mode') === 'structure-only' ? 'structure-only' : 'full';
          const idsParam = parsedUrl.searchParams.get('portfolioIds');
          const portfolioIds = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
          const pkg = db.portfolio.exportPackage({ mode, portfolioIds });
          sendJson(res, 200, pkg);
          return;
        }
        if (pathname === '/api/portfolio/import' && method === 'POST') {
          const body = (await readJsonBody(req, MAX_BACKUP_BYTES)) as { package?: unknown; conflict?: 'skip' | 'replace'; confirm?: boolean };
          const result = db.portfolio.importPackage(body.package ?? body, {
            conflict: body.conflict === 'replace' ? 'replace' : 'skip',
            confirm: body.confirm === true,
          });
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('portfolio-import');
          sendJson(res, 200, result.data);
          return;
        }

        // CHR-206-B: Persistent external dependencies & multi-project scheduling
        if (pathname === '/api/portfolio/dependencies' && method === 'GET') {
          const projectId = parsedUrl.searchParams.get('projectId') || undefined;
          const statusParam = parsedUrl.searchParams.get('status');
          const status = statusParam && ['valid', 'suspended', 'stale', 'broken'].includes(statusParam)
            ? (statusParam as ExternalDependencyStatus)
            : undefined;
          db.portfolio.reconcileExternalDependencies();
          sendJson(res, 200, {
            dependencies: db.portfolio.listExternalDependencies({ projectId, status }),
            externalLinksRevision: db.portfolio.getExternalLinksRevision(),
          });
          return;
        }
        if (pathname === '/api/portfolio/dependencies/reconcile' && method === 'POST') {
          const result = db.portfolio.reconcileExternalDependencies();
          if (result.updated > 0) changed('external-dependencies-reconcile');
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/portfolio/dependencies' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createExternalDependency(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('external-dependency-create');
          sendJson(res, 201, result.data);
          return;
        }
        const extDepMatch = pathname.match(/^\/api\/portfolio\/dependencies\/([^/]+)$/);
        if (extDepMatch) {
          const depId = decodeURIComponent(extDepMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updateExternalDependency(depId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('external-dependency-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const result = db.portfolio.deleteExternalDependency(depId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('external-dependency-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/multi-project/schedule' && method === 'GET') {
          const idsParam = parsedUrl.searchParams.get('projectIds');
          const projectIds = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
          const budgetParam = Number(parsedUrl.searchParams.get('budgetLimit'));
          const budgetLimit = Number.isFinite(budgetParam) && budgetParam > 0 ? Math.trunc(budgetParam) : undefined;
          const schedule = db.portfolio.computeMultiProjectSchedule(projectIds, {
            budgetLimit,
            strictLinks: parsedUrl.searchParams.get('strictLinks') === 'true',
          });
          sendJson(res, 200, {
            schedule,
            structureRevision: db.portfolio.getStructureRevision(),
            externalLinksRevision: db.portfolio.getExternalLinksRevision(),
          });
          return;
        }
        if ((pathname === '/api/portfolio/multi-project/proposal' && method === 'POST') || (pathname === '/api/portfolio/multi-project/proposal' && method === 'GET')) {
          let body: Record<string, unknown> = {};
          if (method === 'POST') {
            body = (await readJsonBody(req)) as Record<string, unknown>;
          }
          const idsSource = method === 'POST'
            ? (Array.isArray(body.projectIds) ? body.projectIds.map((x) => String(x)) : undefined)
            : (parsedUrl.searchParams.get('projectIds')?.split(',').map((s) => s.trim()).filter(Boolean));
          const budgetLimit = Number(body.budgetLimit);
          const proposal = db.portfolio.computeMultiProjectProposal(idsSource, {
            budgetLimit: Number.isFinite(budgetLimit) && budgetLimit > 0 ? Math.trunc(budgetLimit) : undefined,
            strictLinks: body.strictLinks === true,
          });
          sendJson(res, 200, proposal);
          return;
        }
        if (pathname === '/api/portfolio/coordinated-undo/pending' && method === 'GET') {
          sendJson(res, 200, { pending: db.portfolio.hasPendingCoordinatedUndo() });
          return;
        }
        if (pathname === '/api/portfolio/coordinated-undo' && method === 'POST') {
          const result = db.portfolio.undoLastCoordinatedOperation();
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('coordinated-undo');
          sendJson(res, 200, result.data);
          return;
        }

        // CHR-206-C: Shared resource pools, permanent shared resources, pool RBS and links
        if (pathname === '/api/portfolio/pool-tree' && method === 'GET') {
          const reconciled = db.portfolio.reconcileResourceLinks();
          if (reconciled.updated > 0) changed('resource-links-reconcile');
          sendJson(res, 200, db.portfolio.getPoolTree());
          return;
        }
        if (pathname === '/api/portfolio/pools' && method === 'GET') {
          const portfolioId = parsedUrl.searchParams.get('portfolioId') || undefined;
          sendJson(res, 200, {
            pools: db.portfolio.listPools({ portfolioId }),
            poolsRevision: db.portfolio.getPoolsRevision(),
          });
          return;
        }
        if (pathname === '/api/portfolio/pools' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createPool(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('pool-create');
          sendJson(res, 201, result.data);
          return;
        }
        const poolRbsMatch = pathname.match(/^\/api\/portfolio\/pools\/([^/]+)\/rbs$/);
        if (poolRbsMatch && method === 'GET') {
          const poolId = decodeURIComponent(poolRbsMatch[1]);
          const rbs = db.portfolio.getPoolRbs(poolId);
          if (!rbs) {
            sendJson(res, 404, { error: 'Pool de recursos no encontrado.' });
            return;
          }
          sendJson(res, 200, { poolId, rbs });
          return;
        }
        const poolMatch = pathname.match(/^\/api\/portfolio\/pools\/([^/]+)$/);
        if (poolMatch) {
          const poolId = decodeURIComponent(poolMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updatePool(poolId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('pool-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const confirm = parsedUrl.searchParams.get('confirm') === 'true';
            const result = db.portfolio.deletePool(poolId, confirm);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('pool-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/pool-groups' && method === 'GET') {
          const poolId = parsedUrl.searchParams.get('poolId') || undefined;
          sendJson(res, 200, { groups: db.portfolio.listPoolGroups(poolId) });
          return;
        }
        if (pathname === '/api/portfolio/pool-groups' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createPoolGroup(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('pool-group-create');
          sendJson(res, 201, result.data);
          return;
        }
        const poolGroupMatch = pathname.match(/^\/api\/portfolio\/pool-groups\/([^/]+)$/);
        if (poolGroupMatch) {
          const groupId = decodeURIComponent(poolGroupMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updatePoolGroup(groupId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('pool-group-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const strategy = parsedUrl.searchParams.get('strategy') === 'ungroup' ? 'ungroup' : 'reparent';
            const result = db.portfolio.deletePoolGroup(groupId, strategy);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('pool-group-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/shared-resources' && method === 'GET') {
          const poolId = parsedUrl.searchParams.get('poolId') || undefined;
          const statusParam = parsedUrl.searchParams.get('status');
          const status = statusParam && ['active', 'suspended', 'archived'].includes(statusParam)
            ? (statusParam as 'active' | 'suspended' | 'archived')
            : undefined;
          sendJson(res, 200, {
            resources: db.portfolio.listSharedResources({ poolId, status }),
            poolsRevision: db.portfolio.getPoolsRevision(),
          });
          return;
        }
        if (pathname === '/api/portfolio/shared-resources' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createSharedResource(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('shared-resource-create');
          sendJson(res, 201, result.data);
          return;
        }
        const sharedResourceMatch = pathname.match(/^\/api\/portfolio\/shared-resources\/([^/]+)$/);
        if (sharedResourceMatch) {
          const resourceId = decodeURIComponent(sharedResourceMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updateSharedResource(resourceId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('shared-resource-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const confirm = parsedUrl.searchParams.get('confirm') === 'true';
            const result = db.portfolio.deleteSharedResource(resourceId, confirm);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('shared-resource-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/resource-links/reconcile' && method === 'POST') {
          const result = db.portfolio.reconcileResourceLinks();
          if (result.updated > 0) changed('resource-links-reconcile');
          sendJson(res, 200, result);
          return;
        }
        if (pathname === '/api/portfolio/resource-links' && method === 'GET') {
          const projectId = parsedUrl.searchParams.get('projectId') || undefined;
          const poolId = parsedUrl.searchParams.get('poolId') || undefined;
          const sharedResourceId = parsedUrl.searchParams.get('sharedResourceId') || undefined;
          const statusParam = parsedUrl.searchParams.get('status');
          const status = statusParam && ['valid', 'suspended', 'stale', 'broken'].includes(statusParam)
            ? (statusParam as 'valid' | 'suspended' | 'stale' | 'broken')
            : undefined;
          if (parsedUrl.searchParams.get('reconcile') !== 'false') {
            const reconciled = db.portfolio.reconcileResourceLinks();
            if (reconciled.updated > 0) changed('resource-links-reconcile');
          }
          sendJson(res, 200, {
            links: db.portfolio.listResourceLinks({ projectId, poolId, sharedResourceId, status }),
            resourceLinksRevision: db.portfolio.getResourceLinksRevision(),
          });
          return;
        }
        if (pathname === '/api/portfolio/resource-links' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.linkLocalResource(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('resource-link-create');
          sendJson(res, 201, result.data);
          return;
        }
        const resourceLinkMatch = pathname.match(/^\/api\/portfolio\/resource-links\/([^/]+)$/);
        if (resourceLinkMatch) {
          const linkId = decodeURIComponent(resourceLinkMatch[1]);
          if (method === 'PUT' || method === 'PATCH') {
            const body = (await readJsonBody(req)) as Record<string, unknown>;
            const result = db.portfolio.updateResourceLink(linkId, body);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('resource-link-update');
            sendJson(res, 200, result.data);
            return;
          }
          if (method === 'DELETE') {
            const result = db.portfolio.unlinkResource(linkId);
            if (!result.ok) {
              sendJson(res, result.status, { error: result.error, code: result.code });
              return;
            }
            changed('resource-link-delete');
            sendJson(res, 200, result.data);
            return;
          }
        }
        if (pathname === '/api/portfolio/promote-resource' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.promoteLocalResource(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('resource-promote');
          sendJson(res, 201, result.data);
          return;
        }
        if (pathname === '/api/portfolio/shared-resource-references' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const result = db.portfolio.createLocalResourceReference(body);
          if (!result.ok) {
            sendJson(res, result.status, { error: result.error, code: result.code });
            return;
          }
          changed('shared-resource-reference-create');
          sendJson(res, 201, result.data);
          return;
        }

        if (pathname === '/api/portfolio/pool-analytics' && method === 'GET') {
          const projectIdsParam = parsedUrl.searchParams.get('projectIds');
          const poolIdsParam = parsedUrl.searchParams.get('poolIds');
          const scaleParam = parsedUrl.searchParams.get('scale');
          const scale = scaleParam && ['hour', 'day', 'week', 'month'].includes(scaleParam)
            ? (scaleParam as 'hour' | 'day' | 'week' | 'month')
            : 'day';
          const projectIds = projectIdsParam ? projectIdsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
          const poolIds = poolIdsParam ? poolIdsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
          const computed = db.portfolio.computePoolAnalytics({ projectIds, poolIds, scale });
          if (!computed.ok) {
            sendJson(res, computed.status, { error: computed.error, code: computed.code });
            return;
          }
          sendJson(res, 200, computed.data);
          return;
        }
        // CHR-206-C C4: Global leveling (background jobs + synchronous proposal)
        if (pathname === '/api/portfolio/leveling/jobs' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const projectIds = Array.isArray(body.projectIds) ? body.projectIds.map((x) => String(x)) : undefined;
          const prepared = db.portfolio.prepareGlobalLeveling(projectIds, {
            policy: body.policy,
            nowIso: typeof body.nowIso === 'string' ? body.nowIso : undefined,
          });
          if (!prepared.ok) {
            sendJson(res, prepared.status, { error: prepared.error, code: prepared.code });
            return;
          }
          const job = levelingJobs.start(prepared.data.input, prepared.data.revisions);
          sendJson(res, 202, { job, revisions: prepared.data.revisions });
          return;
        }
        if (pathname === '/api/portfolio/leveling/jobs' && method === 'GET') {
          const revisions = db.portfolio.getLevelingRevisions();
          sendJson(res, 200, { jobs: levelingJobs.list(revisions), revisions });
          return;
        }
        const levelingCancelMatch = pathname.match(/^\/api\/portfolio\/leveling\/jobs\/([^/]+)\/cancel$/);
        if (levelingCancelMatch && method === 'POST') {
          const jobId = decodeURIComponent(levelingCancelMatch[1]);
          const revisions = db.portfolio.getLevelingRevisions();
          const job = levelingJobs.cancel(jobId, revisions);
          if (!job) {
            sendJson(res, 404, { error: 'Trabajo de nivelación no encontrado.' });
            return;
          }
          sendJson(res, 200, { job });
          return;
        }
        const levelingJobMatch = pathname.match(/^\/api\/portfolio\/leveling\/jobs\/([^/]+)$/);
        if (levelingJobMatch && method === 'GET') {
          const jobId = decodeURIComponent(levelingJobMatch[1]);
          const revisions = db.portfolio.getLevelingRevisions();
          const job = levelingJobs.get(jobId, revisions);
          if (!job) {
            sendJson(res, 404, { error: 'Trabajo de nivelación no encontrado.' });
            return;
          }
          sendJson(res, 200, { job, revisions });
          return;
        }
        if (pathname === '/api/portfolio/leveling/proposal' && method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const projectIds = Array.isArray(body.projectIds) ? body.projectIds.map((x) => String(x)) : undefined;
          const computed = db.portfolio.computeGlobalLevelingProposal(projectIds, {
            policy: body.policy,
            nowIso: typeof body.nowIso === 'string' ? body.nowIso : undefined,
            runId: typeof body.runId === 'string' ? body.runId : undefined,
          });
          if (!computed.ok) {
            sendJson(res, computed.status, { error: computed.error, code: computed.code });
            return;
          }
          sendJson(res, 200, computed.data);
          return;
        }

        sendJson(res, 404, { error: 'Endpoint no encontrado.' });
      } catch (err) {
        if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
          sendJson(res, 413, { error: 'La carga JSON supera el límite de esta operación.' });
          return;
        }
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : 'Error procesando solicitud API.',
        });
      }
      return;
    }

    // Static SPA serving. Any file can disappear between the checks and the read (e.g. a rebuild):
    // every step is guarded and answers 404/500 instead of terminating the process (A-47).
    if (method !== 'GET' && method !== 'HEAD') { res.writeHead(405).end(); return; }
    try {
      let root: string;
      try { root = await fs.promises.realpath(staticDir); }
      catch {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Chronos API activa. Compila la interfaz Angular con "npm run build:web".');
        return;
      }
      let filePath = path.resolve(root, pathname.slice(1) || 'index.html');
      if (!isWithin(root, filePath)) { res.writeHead(404).end(); return; }
      const stat = await fs.promises.stat(filePath).catch(() => null);
      if (!stat || stat.isDirectory()) filePath = path.join(root, 'index.html');
      filePath = await fs.promises.realpath(filePath);
      const handle = await fs.promises.open(filePath, 'r');
      try {
        const opened = await handle.stat();
        if (!isWithin(root, filePath) || !opened.isFile()) { res.writeHead(404).end(); return; }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream', 'Content-Length': opened.size });
        if (method === 'HEAD') { res.end(); return; }
        res.end(await handle.readFile());
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      if (!res.headersSent) res.writeHead(404).end();
      else res.destroy();
    }
  });

  server.on('close', () => {
    backups.stop();
    void levelingJobs.dispose();
  });

  return { server, db, backups, levelingJobs };
}
