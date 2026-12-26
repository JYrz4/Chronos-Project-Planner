import { Injectable } from '@angular/core';
import type { ChronosProject, WorkCalendar } from '../../../engine/types.js';
import type {
  CoordinatedTransactionRequest,
  CoordinatedTransactionResult,
  CoordinatedUndoResult,
  ExternalDependencyRecord,
  ExternalDependencyStatus,
  MultiProjectProposal,
  MultiProjectScheduleResult,
  PortfolioExportPackage,
  PortfolioHistoryEntry,
  PortfolioMembershipRecord,
  PortfolioProjectSummary,
  PortfolioRecord,
  PortfolioTreeSnapshot,
  ProgramRecord,
} from '../../../engine/portfolio-types.js';
import type {
  PoolResourceGroupRecord,
  ResourceLinkRecord,
  ResourceLinkStatus,
  ResourcePoolRecord,
  ResourcePoolTree,
  SharedResourceRecord,
  SharedResourceStatus,
} from '../../../engine/pool-types.js';
import type { SharedPoolAnalyticsResult } from '../../../engine/pool-capacity.js';
import type { GlobalLevelingPolicy, GlobalLevelingResult } from '../../../engine/pool-leveling.js';
import type { MinuteCalendar } from '../../../engine/professional-types.js';

export interface LevelingRevisionSnapshot {
  structureRevision: number;
  externalLinksRevision: number;
  poolsRevision: number;
  resourceLinksRevision: number;
}

export interface GlobalLevelingJobView {
  id: string;
  runId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  phase: string;
  pct: number;
  detail: Record<string, unknown> | null;
  createdAt: string;
  startedAt: string;
  finishedAt: string | null;
  revisions: LevelingRevisionSnapshot;
  result: GlobalLevelingResult | null;
  error: string | null;
  cancelRequested: boolean;
  stale: boolean;
  staleReason: string | null;
}

/** The server answers with the project only; schedules are computed in the browser (A-49). */
export interface EnrichedProjectResponse {
  project: ChronosProject;
}

export interface CompactSaveAck {
  ack: true;
  id: string;
  revision: number;
  lineage: string;
  updatedAt: string;
}

export interface PackageReport {
  schema: string;
  createdAt: string | null;
  complete: boolean;
  projects: Array<{ index: number; id: string; name: string; tasks: number; status: 'new' | 'identical' | 'conflict' }>;
  invalidProjects: Array<{ index: number; id: string; name: string; errors: string[] }>;
  trash: { valid: number; invalid: number };
  quarantine: number;
  settings: Record<string, unknown> | null;
  part: { index: number; count: number } | null;
}

export type ConflictStrategy = 'keep-both' | 'skip' | 'replace';

export interface IntegrityReport {
  physical: string[];
  healthyProjects: number;
  healthyTrash: number;
  damaged: Array<{ table: 'projects' | 'deleted_backups'; id: string; projectId: string; level: 'logical' | 'restorability'; reason: string; bytes: number }>;
  quarantine: Array<{ id: string; sourceTable: string; sourceId: string; projectId: string; reason: string; quarantinedAt: string; bytes: number }>;
}

export interface TrashItem {
  trashId: string;
  projectId: string;
  name: string;
  code: string;
  deletedAt: string;
  reason: string;
  taskCount: number;
  damaged?: boolean;
}

export interface RetentionPolicy { recent: number; hourly: number; daily: number; weekly: number }

export interface BackupSettings {
  autoBackupEnabled: boolean;
  retention: RetentionPolicy;
  retentionCount: number;
  externalBackupDir: string | null;
  lastBackupAt: string | null;
  lastBackupStatus: 'ok' | 'error' | null;
  lastBackupError: string | null;
  lastBackupWarning: string | null;
  destinations?: Partial<Record<'local' | 'external', { status: 'ok' | 'error'; filename?: string; error?: string; verification?: 'complete' | 'partial' }>>;
}

export interface BackupFileEntry {
  filename: string;
  location: 'local' | 'external';
  fullPath: string;
  createdAt: string;
  sizeBytes: number;
  projectCount: number;
  managed: boolean;
  kind: 'auto' | 'manual' | 'pre-restore';
  reason: string;
  complete: boolean;
}

export interface StorageStatus {
  dbPath: string;
  defaultBackupDir: string | null;
  settings: BackupSettings;
  projectCount: number;
  trashCount: number;
  unavailableProjects?: string[];
  quarantineCount?: number;
  backups: BackupFileEntry[];
  space?: Array<{ location: 'local' | 'external'; usedBytes: number; freeBytes: number | null; warning: string | null }>;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> = {}) { super(message); }
}

async function failure(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; details?: string[] } & Record<string, unknown>;
  return new ApiError(res.status, body.details?.join(' ') || body.error || `HTTP ${res.status}`, body);
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  private session: Promise<string> | undefined;

  private getSession(): Promise<string> {
    this.session ??= fetch('/api/session').then(async (response) => {
      if (!response.ok) throw new ApiError(response.status, 'No se pudo abrir la sesión local.');
      const { token } = await response.json() as { token: string };
      return token;
    }).catch((error: unknown) => {
      this.session = undefined;
      throw error;
    });
    return this.session;
  }

  private async mutate(
    endpoint: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
    operationId?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const request = async () => fetch(endpoint, {
      method,
      headers: {
        'X-Chronos-Session': await this.getSession(),
        ...(operationId ? { 'X-Chronos-Operation': operationId } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const first = await request();
    if (first.status !== 403) return first;
    this.session = undefined;
    return request();
  }

  async listProjects(includeArchived = true): Promise<EnrichedProjectResponse[]> {
    const res = await fetch(`/api/projects?includeArchived=${includeArchived}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse[];
  }

  async readProject(id: string): Promise<ChronosProject> {
    const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
    if (!res.ok) throw await failure(res);
    return ((await res.json()) as EnrichedProjectResponse).project;
  }

  /** Raw backup download (one part of a possibly split library). */
  async downloadBackupPart(part: number): Promise<{ blob: Blob; filename: string; parts: number; omitted: number }> {
    const res = await fetch(`/api/backups/download?part=${part}`);
    if (!res.ok) throw await failure(res);
    const disposition = res.headers.get('Content-Disposition') ?? '';
    return {
      blob: await res.blob(),
      filename: /filename="([^"]+)"/.exec(disposition)?.[1] ?? `chronos-backup-parte-${part}.json`,
      parts: Number(res.headers.get('X-Chronos-Parts') ?? 1),
      omitted: Number(res.headers.get('X-Chronos-Omitted') ?? 0),
    };
  }

  async previewBackup(source: { filename: string; location: 'local' | 'external' } | Record<string, unknown>): Promise<PackageReport> {
    const res = await this.mutate('/api/backups/preview', 'POST', source);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as PackageReport;
  }

  async deleteBackup(filename: string, location: 'local' | 'external'): Promise<void> {
    const res = await this.mutate(`/api/backups/${location}/${encodeURIComponent(filename)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
  }

  async getIntegrity(): Promise<IntegrityReport> {
    const res = await fetch('/api/storage/integrity');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as IntegrityReport;
  }

  async quarantineRow(table: 'projects' | 'deleted_backups', id: string): Promise<IntegrityReport> {
    const res = await this.mutate('/api/storage/quarantine', 'POST', { table, id, confirm: true });
    if (!res.ok) throw await failure(res);
    return ((await res.json()) as { integrity: IntegrityReport }).integrity;
  }

  quarantineDownloadUrl(id: string): string {
    return `/api/storage/quarantine/${encodeURIComponent(id)}/download`;
  }

  async createFromTemplate(
    templateId: string,
    name?: string,
    startDate?: string,
  ): Promise<EnrichedProjectResponse> {
    const res = await this.mutate('/api/projects', 'POST', { templateId, name, startDate });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse;
  }

  async createProject(project: ChronosProject, operation?: string): Promise<EnrichedProjectResponse> {
    let res: Response;
    try { res = await this.mutate('/api/projects', 'POST', project, operation); }
    catch (error) {
      if (!operation) throw error;
      res = await this.mutate('/api/projects', 'POST', project, operation);
    }
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse;
  }

  async createQuickGantt(
    name: string,
    startDate: string,
    rows: Array<{ title: string; durationDays: number; ownerName?: string; sequential?: boolean }>,
    calendar?: WorkCalendar,
  ): Promise<EnrichedProjectResponse> {
    const res = await this.mutate('/api/projects', 'POST', { mode: 'quick-gantt', name, startDate, rows, calendar });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse;
  }

  /**
   * Saves with an idempotent operation id. If the response is lost after SQLite committed, the retry with
   * the same id is recognised by the server as this tab's own write instead of a conflict (A-25).
   */
  async saveProject(
    project: ChronosProject,
    operation = `op-${crypto.randomUUID()}`,
    options?: { compactAck?: boolean },
  ): Promise<EnrichedProjectResponse> {
    const route = `/api/projects/${encodeURIComponent(project.id)}`;
    const extra = options?.compactAck ? { 'X-Chronos-Ack': 'compact' } : undefined;
    let res: Response;
    try {
      res = await this.mutate(route, 'PUT', project, operation, extra);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 400));
      res = await this.mutate(route, 'PUT', project, operation, extra);
    }
    if (!res.ok) throw await failure(res);
    const body = (await res.json()) as EnrichedProjectResponse | CompactSaveAck;
    if ('ack' in body && body.ack === true) {
      const expectedRev = project.revision !== undefined ? project.revision + 1 : null;
      if (
        body.id !== project.id ||
        !Number.isSafeInteger(body.revision) ||
        body.revision < 1 ||
        (expectedRev !== null && body.revision !== expectedRev) ||
        typeof body.lineage !== 'string' ||
        !body.lineage ||
        body.lineage !== project.lineage ||
        typeof body.updatedAt !== 'string' ||
        !body.updatedAt
      ) {
        return { project: await this.readProject(project.id) };
      }
      return { project: { ...project, revision: body.revision, lineage: body.lineage, updatedAt: body.updatedAt } };
    }
    return body as EnrichedProjectResponse;
  }

  async captureBaseline(projectId: string, name: string): Promise<EnrichedProjectResponse> {
    const res = await this.mutate(`/api/projects/${encodeURIComponent(projectId)}/baselines`, 'POST', { name });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse;
  }

  async importProject(
    payload: unknown,
    options: { partial?: boolean; conflict?: ConflictStrategy } = {},
  ): Promise<EnrichedProjectResponse | { imported: EnrichedProjectResponse[]; count: number; report?: PackageReport }> {
    const query = new URLSearchParams({ ...(options.partial ? { partial: '1' } : {}), ...(options.conflict ? { conflict: options.conflict } : {}) });
    const res = await this.mutate(`/api/projects/import${query.size ? `?${query}` : ''}`, 'POST', payload);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as
      | EnrichedProjectResponse
      | { imported: EnrichedProjectResponse[]; count: number; report?: PackageReport };
  }

  async deleteProject(id: string): Promise<void> {
    const res = await this.mutate(`/api/projects/${encodeURIComponent(id)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
  }

  async loadDemos(): Promise<EnrichedProjectResponse[]> {
    const res = await this.mutate('/api/projects/load-demos', 'POST');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse[];
  }

  async resetDemos(): Promise<EnrichedProjectResponse[]> {
    return this.loadDemos();
  }

  async removeDemos(): Promise<{ removedIds: string[]; projects: EnrichedProjectResponse[] }> {
    const res = await this.mutate('/api/projects/remove-demos', 'POST');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { removedIds: string[]; projects: EnrichedProjectResponse[] };
  }

  async getStorageStatus(): Promise<StorageStatus> {
    const res = await fetch('/api/storage/status');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as StorageStatus;
  }

  async updateStorageSettings(patch: {
    autoBackupEnabled?: boolean;
    retentionCount?: number;
    retention?: Partial<RetentionPolicy>;
    externalBackupDir?: string | null;
    confirmPrune?: boolean;
  }): Promise<{ settings: BackupSettings; backups: BackupFileEntry[] }> {
    const res = await this.mutate('/api/storage/settings', 'PUT', patch);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { settings: BackupSettings; backups: BackupFileEntry[] };
  }

  async pickBackupFolder(): Promise<{
    selectedPath: string | null;
    cancelled?: boolean;
    unsupported?: boolean;
  }> {
    const res = await this.mutate('/api/storage/pick-backup-folder', 'POST');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      selectedPath: string | null;
      cancelled?: boolean;
      unsupported?: boolean;
    };
  }

  async createBackupNow(): Promise<{
    created: boolean;
    filename: string | null;
    settings: BackupSettings;
    backups: BackupFileEntry[];
  }> {
    const res = await this.mutate('/api/backups/now', 'POST');
    if (!res.ok && res.status !== 503) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as {
      created: boolean;
      filename: string | null;
      settings: BackupSettings;
      backups: BackupFileEntry[];
    };
  }

  async restoreBackup(
    filename: string,
    location: 'local' | 'external',
    options: { partial?: boolean; conflict?: ConflictStrategy } = {},
  ): Promise<{
    restoredCount: number;
    skipped: number;
    conflicts: number;
    quarantined: number;
    report: PackageReport;
    projects: EnrichedProjectResponse[];
    backups: BackupFileEntry[];
  }> {
    const res = await this.mutate('/api/backups/restore', 'POST', { filename, location, ...options });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      restoredCount: number;
      skipped: number;
      conflicts: number;
      quarantined: number;
      report: PackageReport;
      projects: EnrichedProjectResponse[];
      backups: BackupFileEntry[];
    };
  }

  downloadFullBackupUrl(): string {
    return '/api/backups/download';
  }

  async listTrash(): Promise<TrashItem[]> {
    const res = await fetch('/api/trash');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as TrashItem[];
  }

  async restoreTrashItem(trashId: string): Promise<EnrichedProjectResponse> {
    const res = await this.mutate(`/api/trash/${encodeURIComponent(trashId)}/restore`, 'POST');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as EnrichedProjectResponse;
  }

  async purgeTrashItem(trashId: string): Promise<void> {
    const res = await this.mutate(`/api/trash/${encodeURIComponent(trashId)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
  }

  async emptyTrash(): Promise<void> {
    const res = await this.mutate('/api/trash', 'DELETE');
    if (!res.ok) throw await failure(res);
  }

  // Portfolio Architecture API (CHR-206-A)
  async getPortfolioTree(): Promise<PortfolioTreeSnapshot> {
    const res = await fetch('/api/portfolio/tree');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as PortfolioTreeSnapshot;
  }

  async getPortfolioSummaries(): Promise<{
    structureRevision: number;
    generatedAt: string;
    summaries: PortfolioProjectSummary[];
  }> {
    const res = await fetch('/api/portfolio/summaries');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      structureRevision: number;
      generatedAt: string;
      summaries: PortfolioProjectSummary[];
    };
  }

  async getPortfolioHistory(limit = 30): Promise<PortfolioHistoryEntry[]> {
    const res = await fetch(`/api/portfolio/history?limit=${limit}`);
    if (!res.ok) throw await failure(res);
    return ((await res.json()) as { history: PortfolioHistoryEntry[] }).history;
  }

  async undoPortfolioChange(): Promise<{ undone: PortfolioHistoryEntry; structureRevision: number }> {
    const res = await this.mutate('/api/portfolio/undo', 'POST', {});
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { undone: PortfolioHistoryEntry; structureRevision: number };
  }

  async createPortfolio(input: {
    id?: string;
    name: string;
    code?: string;
    description?: string;
    owner?: string;
    status?: string;
  }): Promise<{ portfolio: PortfolioRecord; structureRevision: number }> {
    const res = await this.mutate('/api/portfolio/portfolios', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { portfolio: PortfolioRecord; structureRevision: number };
  }

  async updatePortfolio(
    id: string,
    input: Record<string, unknown>,
  ): Promise<{ portfolio: PortfolioRecord; structureRevision: number }> {
    const res = await this.mutate(`/api/portfolio/portfolios/${encodeURIComponent(id)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { portfolio: PortfolioRecord; structureRevision: number };
  }

  async deletePortfolio(
    id: string,
    confirm = true,
  ): Promise<{ deletedId: string; unlinkedProjects: number; deletedPrograms: number; structureRevision: number }> {
    const res = await this.mutate(
      `/api/portfolio/portfolios/${encodeURIComponent(id)}?confirm=${confirm ? 'true' : 'false'}`,
      'DELETE',
    );
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      deletedId: string;
      unlinkedProjects: number;
      deletedPrograms: number;
      structureRevision: number;
    };
  }

  async createProgram(input: {
    id?: string;
    portfolioId: string;
    parentProgramId?: string | null;
    name: string;
    code?: string;
    description?: string;
    owner?: string;
    status?: string;
  }): Promise<{ program: ProgramRecord; structureRevision: number }> {
    const res = await this.mutate('/api/portfolio/programs', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { program: ProgramRecord; structureRevision: number };
  }

  async updateProgram(
    id: string,
    input: Record<string, unknown>,
  ): Promise<{ program: ProgramRecord; structureRevision: number }> {
    const res = await this.mutate(`/api/portfolio/programs/${encodeURIComponent(id)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { program: ProgramRecord; structureRevision: number };
  }

  async deleteProgram(
    id: string,
    strategy: 'reparent' | 'unlink' = 'reparent',
    confirm = true,
  ): Promise<{ deletedId: string; affectedProjects: number; structureRevision: number }> {
    const res = await this.mutate(
      `/api/portfolio/programs/${encodeURIComponent(id)}?strategy=${strategy}&confirm=${confirm ? 'true' : 'false'}`,
      'DELETE',
    );
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; affectedProjects: number; structureRevision: number };
  }

  async upsertPortfolioMembership(input: {
    projectId: string;
    portfolioId: string;
    programId?: string | null;
    organizationalPriority?: number;
    levelingPriority?: number;
    operationalStatus?: string | null;
    planningStatus?: string;
    economicStatus?: string;
    deadline?: string | null;
    notes?: string;
  }): Promise<{ membership: PortfolioMembershipRecord; structureRevision: number }> {
    const res = await this.mutate('/api/portfolio/memberships', 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { membership: PortfolioMembershipRecord; structureRevision: number };
  }

  async unlinkPortfolioProject(projectId: string): Promise<{ unlinked: boolean; structureRevision: number }> {
    const res = await this.mutate(`/api/portfolio/memberships/${encodeURIComponent(projectId)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { unlinked: boolean; structureRevision: number };
  }

  async applyCoordinatedTransaction(req: CoordinatedTransactionRequest): Promise<CoordinatedTransactionResult> {
    const res = await this.mutate('/api/portfolio/coordinated-transaction', 'POST', req);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as CoordinatedTransactionResult;
  }

  async exportPortfolioPackage(
    mode: 'full' | 'structure-only' = 'full',
    portfolioIds?: string[],
  ): Promise<PortfolioExportPackage> {
    const params = new URLSearchParams({ mode });
    if (portfolioIds?.length) params.set('portfolioIds', portfolioIds.join(','));
    const res = await fetch(`/api/portfolio/export?${params.toString()}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as PortfolioExportPackage;
  }

  async importPortfolioPackage(
    pkg: unknown,
    options: { conflict?: 'skip' | 'replace'; confirm: boolean },
  ): Promise<{
    importedPortfolios: number;
    importedPrograms: number;
    importedMemberships: number;
    importedProjects: number;
    structureRevision: number;
  }> {
    const res = await this.mutate('/api/portfolio/import', 'POST', {
      package: pkg,
      conflict: options.conflict ?? 'skip',
      confirm: options.confirm,
    });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      importedPortfolios: number;
      importedPrograms: number;
      importedMemberships: number;
      importedProjects: number;
      importedExternalDependencies: number;
      structureRevision: number;
      externalLinksRevision: number;
    };
  }

  // CHR-206-B: Persistent external dependencies & multi-project scheduling
  async listExternalDependencies(filters: { projectId?: string; status?: ExternalDependencyStatus } = {}): Promise<{
    dependencies: ExternalDependencyRecord[];
    externalLinksRevision: number;
  }> {
    const params = new URLSearchParams();
    if (filters.projectId) params.set('projectId', filters.projectId);
    if (filters.status) params.set('status', filters.status);
    const qs = params.toString();
    const res = await fetch(`/api/portfolio/dependencies${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { dependencies: ExternalDependencyRecord[]; externalLinksRevision: number };
  }

  async createExternalDependency(input: {
    id?: string;
    sourceProjectId: string;
    sourceTaskId: string;
    targetProjectId: string;
    targetTaskId: string;
    type?: 'FS' | 'SS' | 'FF' | 'SF';
    lagMinutes?: number;
    lagBasis?: 'working' | 'elapsed';
    lagCalendar?: 'source' | 'target';
    status?: 'valid' | 'suspended';
    notes?: string;
  }): Promise<{ dependency: ExternalDependencyRecord; externalLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/dependencies', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { dependency: ExternalDependencyRecord; externalLinksRevision: number };
  }

  async updateExternalDependency(
    id: string,
    input: Record<string, unknown>,
  ): Promise<{ dependency: ExternalDependencyRecord; externalLinksRevision: number }> {
    const res = await this.mutate(`/api/portfolio/dependencies/${encodeURIComponent(id)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { dependency: ExternalDependencyRecord; externalLinksRevision: number };
  }

  async deleteExternalDependency(id: string): Promise<{ deletedId: string; externalLinksRevision: number }> {
    const res = await this.mutate(`/api/portfolio/dependencies/${encodeURIComponent(id)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; externalLinksRevision: number };
  }

  async reconcileExternalDependencies(): Promise<{ updated: number; externalLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/dependencies/reconcile', 'POST', {});
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { updated: number; externalLinksRevision: number };
  }

  async getMultiProjectSchedule(
    projectIds?: string[],
    options: { budgetLimit?: number; strictLinks?: boolean } = {},
  ): Promise<{ schedule: MultiProjectScheduleResult; structureRevision: number; externalLinksRevision: number }> {
    const params = new URLSearchParams();
    if (projectIds?.length) params.set('projectIds', projectIds.join(','));
    if (options.budgetLimit) params.set('budgetLimit', String(options.budgetLimit));
    if (options.strictLinks) params.set('strictLinks', 'true');
    const qs = params.toString();
    const res = await fetch(`/api/portfolio/multi-project/schedule${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      schedule: MultiProjectScheduleResult;
      structureRevision: number;
      externalLinksRevision: number;
    };
  }

  async createMultiProjectProposal(
    projectIds?: string[],
    options: { budgetLimit?: number; strictLinks?: boolean } = {},
  ): Promise<MultiProjectProposal> {
    const res = await this.mutate('/api/portfolio/multi-project/proposal', 'POST', {
      projectIds,
      budgetLimit: options.budgetLimit,
      strictLinks: options.strictLinks,
    });
    if (!res.ok) throw await failure(res);
    return (await res.json()) as MultiProjectProposal;
  }

  async getPendingCoordinatedUndo(): Promise<{ pending: { operationId: string; label: string; committedAt: string } | null }> {
    const res = await fetch('/api/portfolio/coordinated-undo/pending');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { pending: { operationId: string; label: string; committedAt: string } | null };
  }

  async undoLastCoordinatedOperation(): Promise<CoordinatedUndoResult> {
    const res = await this.mutate('/api/portfolio/coordinated-undo', 'POST', {});
    if (!res.ok) throw await failure(res);
    return (await res.json()) as CoordinatedUndoResult;
  }

  // CHR-206-C: Shared resource pools, RBS groups, links, global analytics & leveling jobs
  async getPoolTree(): Promise<ResourcePoolTree> {
    const res = await fetch('/api/portfolio/pool-tree');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as ResourcePoolTree;
  }

  async createPool(input: {
    id?: string;
    portfolioId: string;
    name: string;
    description?: string;
    timeZone?: string;
    calendarId?: string;
    calendars?: MinuteCalendar[];
  }): Promise<{ pool: ResourcePoolRecord; poolsRevision: number }> {
    const res = await this.mutate('/api/portfolio/pools', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { pool: ResourcePoolRecord; poolsRevision: number };
  }

  async updatePool(
    poolId: string,
    input: { expectedRevision: number; name?: string; description?: string; archived?: boolean },
  ): Promise<{ pool: ResourcePoolRecord; poolsRevision: number }> {
    const res = await this.mutate(`/api/portfolio/pools/${encodeURIComponent(poolId)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { pool: ResourcePoolRecord; poolsRevision: number };
  }

  async deletePool(poolId: string, confirm = true): Promise<{ deletedId: string; poolsRevision: number }> {
    const res = await this.mutate(`/api/portfolio/pools/${encodeURIComponent(poolId)}?confirm=${confirm ? 'true' : 'false'}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; poolsRevision: number };
  }

  async createPoolGroup(input: {
    poolId: string;
    name: string;
    parentGroupId?: string | null;
    code?: string;
  }): Promise<{ group: PoolResourceGroupRecord; poolsRevision: number }> {
    const res = await this.mutate('/api/portfolio/pool-groups', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { group: PoolResourceGroupRecord; poolsRevision: number };
  }

  async deletePoolGroup(
    groupId: string,
    strategy: 'reparent' | 'ungroup' = 'reparent',
  ): Promise<{ deletedId: string; poolsRevision: number }> {
    const res = await this.mutate(`/api/portfolio/pool-groups/${encodeURIComponent(groupId)}?strategy=${strategy}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; poolsRevision: number };
  }

  async createSharedResource(input: {
    poolId: string;
    groupId?: string | null;
    name: string;
    kind: string;
    capacityPct?: number | null;
    rate?: number | null;
    currency?: string | null;
    unit?: string;
    status?: SharedResourceStatus;
    notes?: string;
  }): Promise<{ resource: SharedResourceRecord; poolsRevision: number }> {
    const res = await this.mutate('/api/portfolio/shared-resources', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { resource: SharedResourceRecord; poolsRevision: number };
  }

  async updateSharedResource(
    resourceId: string,
    input: {
      expectedRevision: number;
      name?: string;
      capacityPct?: number | null;
      rate?: number | null;
      status?: SharedResourceStatus;
      groupId?: string | null;
      notes?: string;
    },
  ): Promise<{ resource: SharedResourceRecord; poolsRevision: number }> {
    const res = await this.mutate(`/api/portfolio/shared-resources/${encodeURIComponent(resourceId)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { resource: SharedResourceRecord; poolsRevision: number };
  }

  async deleteSharedResource(resourceId: string, confirm = true): Promise<{ deletedId: string; poolsRevision: number }> {
    const res = await this.mutate(`/api/portfolio/shared-resources/${encodeURIComponent(resourceId)}?confirm=${confirm ? 'true' : 'false'}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; poolsRevision: number };
  }

  async linkLocalResource(input: {
    projectId: string;
    localResourceId: string;
    poolId: string;
    sharedResourceId: string;
    notes?: string;
  }): Promise<{ link: ResourceLinkRecord; resourceLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/resource-links', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { link: ResourceLinkRecord; resourceLinksRevision: number };
  }

  async updateResourceLink(
    linkId: string,
    input: { expectedRevision?: number; status?: ResourceLinkStatus; reconfirmLineage?: boolean; notes?: string },
  ): Promise<{ link: ResourceLinkRecord; resourceLinksRevision: number }> {
    const res = await this.mutate(`/api/portfolio/resource-links/${encodeURIComponent(linkId)}`, 'PUT', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { link: ResourceLinkRecord; resourceLinksRevision: number };
  }

  async unlinkResource(linkId: string): Promise<{ deletedId: string; resourceLinksRevision: number }> {
    const res = await this.mutate(`/api/portfolio/resource-links/${encodeURIComponent(linkId)}`, 'DELETE');
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { deletedId: string; resourceLinksRevision: number };
  }

  async reconcileResourceLinks(): Promise<{ updated: number; resourceLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/resource-links/reconcile', 'POST', {});
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { updated: number; resourceLinksRevision: number };
  }

  async promoteLocalResource(input: {
    projectId: string;
    localResourceId: string;
    poolId: string;
    groupId?: string | null;
    name?: string;
  }): Promise<{ resource: SharedResourceRecord; link: ResourceLinkRecord; poolsRevision: number; resourceLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/promote-resource', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      resource: SharedResourceRecord;
      link: ResourceLinkRecord;
      poolsRevision: number;
      resourceLinksRevision: number;
    };
  }

  async createSharedResourceReference(input: {
    projectId: string;
    sharedResourceId: string;
    localResourceId?: string;
    localLabel?: string;
  }): Promise<{ project: ChronosProject; link: ResourceLinkRecord; revision: number; resourceLinksRevision: number }> {
    const res = await this.mutate('/api/portfolio/shared-resource-references', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as {
      project: ChronosProject;
      link: ResourceLinkRecord;
      revision: number;
      resourceLinksRevision: number;
    };
  }

  async getPoolAnalytics(options: {
    projectIds?: string[];
    poolIds?: string[];
    scale?: 'hour' | 'day' | 'week' | 'month';
  } = {}): Promise<{ analytics: SharedPoolAnalyticsResult; revisions: LevelingRevisionSnapshot }> {
    const params = new URLSearchParams();
    if (options.projectIds?.length) params.set('projectIds', options.projectIds.join(','));
    if (options.poolIds?.length) params.set('poolIds', options.poolIds.join(','));
    if (options.scale) params.set('scale', options.scale);
    const qs = params.toString();
    const res = await fetch(`/api/portfolio/pool-analytics${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { analytics: SharedPoolAnalyticsResult; revisions: LevelingRevisionSnapshot };
  }

  async startGlobalLevelingJob(input: {
    projectIds?: string[];
    policy?: Partial<GlobalLevelingPolicy>;
  }): Promise<{ job: GlobalLevelingJobView; revisions: LevelingRevisionSnapshot }> {
    const res = await this.mutate('/api/portfolio/leveling/jobs', 'POST', input);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { job: GlobalLevelingJobView; revisions: LevelingRevisionSnapshot };
  }

  async getGlobalLevelingJob(jobId: string): Promise<{ job: GlobalLevelingJobView; revisions: LevelingRevisionSnapshot }> {
    const res = await fetch(`/api/portfolio/leveling/jobs/${encodeURIComponent(jobId)}`);
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { job: GlobalLevelingJobView; revisions: LevelingRevisionSnapshot };
  }

  async cancelGlobalLevelingJob(jobId: string): Promise<{ job: GlobalLevelingJobView }> {
    const res = await this.mutate(`/api/portfolio/leveling/jobs/${encodeURIComponent(jobId)}/cancel`, 'POST', {});
    if (!res.ok) throw await failure(res);
    return (await res.json()) as { job: GlobalLevelingJobView };
  }
}
