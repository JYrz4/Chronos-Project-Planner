import { Injectable, inject } from '@angular/core';
import type { DocumentResult } from '../../../engine/document-import.js';
import { validateProjectPayload } from '../../../engine/validation.js';
import { ApiError, ApiService, type ConflictStrategy, type PackageReport } from './api.service';
import { WorkspaceStore } from './workspace.store';

const MAX_XLSX_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const DOCUMENT_TIMEOUT_MS = 12_000;

export type ImportKind = 'project' | 'backup' | 'draft' | 'xlsx';
export interface ImportOutcome { kind: ImportKind; count: number; message: string }

/**
 * The single importer used by Welcome, Workspaces and Reports (A-07). It recognises a single project,
 * backups v1/v2, portable Table drafts and XLSX workbooks. XLSX is always parsed in a worker with a time
 * limit, so a hostile workbook cannot freeze the page (B-01). Backups are previewed first: incomplete
 * packages and collisions require an explicit decision.
 */
@Injectable({ providedIn: 'root' })
export class ImportService {
  private store = inject(WorkspaceStore);
  private api = inject(ApiService);

  async importFile(file: File): Promise<ImportOutcome> {
    return this.importPortable(await this.inspect(file));
  }

  async importPortable(result: DocumentResult): Promise<ImportOutcome> {
    if (result.kind === 'json') return this.importJson(result.payload);
    if (result.kind === 'chronos-xlsx') {
      await this.store.importValidatedProject(result.project);
      return { kind: 'xlsx', count: 1, message: `Libro importado como "${result.project.name}".` };
    }
    if (result.kind === 'mspdi') {
      throw new Error('Abra el Centro de importación para confirmar la zona horaria y revisar la matriz de compatibilidad del XML (ProjectLibre / MSPDI).');
    }
    throw new Error('Abra el Centro de importación para revisar las hojas y tareas de un documento convencional.');
  }

  async importJson(parsed: unknown): Promise<ImportOutcome> {
    const record = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    if (record?.schema === 'chronos-table-draft/v1') {
      await this.store.openPortableDraft(record);
      return { kind: 'draft', count: 1, message: 'Borrador de Tabla recuperado: revíselo y guárdelo.' };
    }
    if (record?.schema === 'chronos-backup/v1' || record?.schema === 'chronos-backup/v2') return this.importBackup(record);
    const validated = validateProjectPayload(parsed);
    if (!validated.ok) throw new Error(`El proyecto no es válido: ${validated.errors.slice(0, 6).join(' ')}`);
    await this.store.importValidatedProject(validated.project);
    return { kind: 'project', count: 1, message: `Proyecto "${validated.project.name}" importado.` };
  }

  private async importBackup(pkg: Record<string, unknown>): Promise<ImportOutcome> {
    const report = await this.api.previewBackup(pkg);
    const options = this.decide(report);
    if (!options) return { kind: 'backup', count: 0, message: 'Importación cancelada: no se ha cambiado nada.' };
    try {
      const result = await this.store.importValidatedProject(pkg, options);
      return { kind: 'backup', count: result.count, message: `Copia importada: ${result.count} proyectos incorporados.` };
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) throw new Error(error.message);
      throw error;
    }
  }

  /**
   * Asks only what the package requires: confirming a partial restore (with the list of what will be left
   * in quarantine) and the strategy for projects that already exist with different content.
   */
  decide(report: PackageReport): { partial?: boolean; conflict?: ConflictStrategy } | null {
    const options: { partial?: boolean; conflict?: ConflictStrategy } = {};
    if (report.invalidProjects.length) {
      const list = report.invalidProjects.slice(0, 8).map((entry) => `· ${entry.name}: ${entry.errors[0] ?? ''}`).join('\n');
      if (!window.confirm(`La copia contiene ${report.invalidProjects.length} proyecto(s) que no se pueden restaurar:\n${list}\n\n` +
        `Se recuperarían ${report.projects.length} proyecto(s) y los demás se guardarían en cuarentena sin perder su contenido.\n¿Restaurar solo lo recuperable?`)) {
        return null;
      }
      options.partial = true;
    }
    const conflicts = report.projects.filter((entry) => entry.status === 'conflict');
    if (conflicts.length) {
      const names = conflicts.slice(0, 8).map((entry) => `· ${entry.name}`).join('\n');
      options.conflict = window.confirm(`${conflicts.length} proyecto(s) ya existen con otro contenido:\n${names}\n\n` +
        'Aceptar: conservar ambos (la copia se añade como «(copia restaurada)»).\nCancelar: mantener solo la versión actual.')
        ? 'keep-both' : 'skip';
    }
    return options;
  }

  async inspect(file: File, signal?: AbortSignal): Promise<DocumentResult> {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    const max = !isZip && /\.json$/i.test(file.name) ? MAX_JSON_BYTES : MAX_XLSX_BYTES;
    if (file.size > max) throw new Error(`«${file.name}» supera el límite de ${max / 1024 / 1024} MiB.`);
    const buffer = await file.arrayBuffer();
    signal?.throwIfAborted();
    return new Promise<DocumentResult>((resolve, reject) => {
      const worker = new Worker(new URL('./xlsx-import.worker', import.meta.url), { type: 'module' });
      const timer = setTimeout(() => {
        finish();
        reject(new Error('El documento superó el tiempo de lectura. Revise si está dañado o seleccione una versión más pequeña.'));
      }, DOCUMENT_TIMEOUT_MS);
      const finish = () => { clearTimeout(timer); worker.terminate(); signal?.removeEventListener('abort', abort); };
      const abort = () => { finish(); reject(signal?.reason); };
      signal?.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<{ result: DocumentResult } | { error: string }>) => {
        finish();
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.onerror = () => { finish(); reject(new Error('No se pudo procesar el documento.')); };
      try { worker.postMessage({ buffer, name: file.name }, [buffer]); }
      catch (error) { finish(); reject(error); }
    });
  }
}
