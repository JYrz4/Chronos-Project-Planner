import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import {
  createQuickGanttProject,
  isDemoProject,
  PROJECT_TEMPLATES,
} from '../../../engine/demoData.js';
import {
  addDependency as addDependencyEdit,
  addSubtask,
  assignResource as assignResourceEdit,
  localToday,
  reconcileTaskUpdate,
  removeResource as removeResourceEdit,
  removeTasks,
  updateAssignment as updateAssignmentEdit,
  upsertResource as upsertResourceEdit,
  type EditResult,
} from '../../../engine/editing.js';
import { analyzeResources } from '../../../engine/resources.js';
import { isValidIsoDate } from '../../../engine/calendar.js';
import { rescheduleTask, scheduleProject } from '../../../engine/scheduler.js';
import { validateAndBuildProjectFromRows } from '../../../engine/tabular.js';
import { computeTrackingSummary } from '../../../engine/tracking.js';
import type {
  ChronosProject,
  DependencyType,
  KanbanColumnId,
  ResourceAnalysis,
  ResourceDef,
  ScheduleResult,
  TaskItem,
  TrackingSummary,
  WorkCalendar,
} from '../../../engine/types.js';
import { validateProjectPayload } from '../../../engine/validation.js';
import { ApiError, ApiService, type PackageReport, type StorageStatus, type TrashItem } from './api.service';
import { type EmergencyDraft, type TableDraft } from './drafts';
import { AsyncDraftJournal, IndexedDbDraftBackend } from './async-drafts';
import { triggerDownload } from './diagram-export';
import { ProfessionalHistoryService } from './professional-history.service';

const ACTIVE_ID_KEY = 'chronos-active-project-id';
const THEME_KEY = 'chronos-theme';
const LEVEL_KEY = 'chronos-interface-level';

export type PresentationDiagramKind = 'gantt' | 'pert' | 'wbs' | 'scurve';
/**
 * Save state of ONE project (A-24): 'idle' = no changes, 'dirty' = pending changes not yet protected,
 * 'protecting' = writing the local draft, 'local' = local draft confirmed but not in SQLite,
 * 'saving' = sending to SQLite, 'saved' = confirmed by SQLite, 'conflict', 'error'.
 */
export type SaveState = 'idle' | 'dirty' | 'protecting' | 'local' | 'saving' | 'saved' | 'conflict' | 'error';
type SaveReceipt = { ok: true; project: ChronosProject } | { ok: false; conflict: boolean };
export interface ProjectSaveInfo { state: SaveState; error: string | null; lastSavedAt: string | null }

/** An editor (e.g. the Table) with edits that are not yet in the project. */
export interface PendingEditor {
  projectId: string;
  hasPending(): boolean;
  /** Tries to save; returns false when it cannot (invalid rows, conflict, offline). */
  flush(): Promise<boolean>;
}

export interface GlobalSearchHit {
  kind: 'project' | 'task' | 'resource' | 'subject';
  projectId: string;
  projectName: string;
  label: string;
  sublabel: string;
  route: string;
  taskId?: string;
}

function formatTimeHHMMSS(isoOrDate: Date | string = new Date()): string {
  const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  return d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

@Injectable({ providedIn: 'root' })
export class WorkspaceStore {
  private api = inject(ApiService);
  private router = inject(Router);
  private proHistory = inject(ProfessionalHistoryService);
  private journal = new AsyncDraftJournal(new IndexedDbDraftBackend(), localStorage);
  private latestDraftTokens = new Map<string, string>();
  private offlineCacheTimer: ReturnType<typeof setTimeout> | null = null;
  private writes = new Map<string, Promise<SaveReceipt>>();
  private documentWrites = new Set<string>();
  private alerts = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('chronos-project-revisions');

  readonly projects = signal<ChronosProject[]>([]);
  readonly activeProjectId = signal<string>('');
  readonly selectedTaskId = signal<string | null>(null);
  readonly theme = signal<'light' | 'dark'>(
    localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light',
  );
  readonly loading = signal<boolean>(true);
  readonly interfaceLevel = signal<'simple' | 'professional'>(localStorage.getItem(LEVEL_KEY) === 'professional' ? 'professional' : 'simple');
  readonly offlineMode = signal<boolean>(false);
  readonly toastMessage = signal<string | null>(null);
  readonly toastKind = signal<'info' | 'error'>('info');
  readonly presentationMode = signal<PresentationDiagramKind | null>(null);

  // Visible persistence & safety state, per project.
  readonly saveStates = signal<Record<string, ProjectSaveInfo>>({});
  readonly saveState = computed<SaveState>(() => {
    const current = this.saveStates()[this.activeProjectId()]?.state ?? 'idle';
    if (current === 'saving') return 'saving';
    if (this.unsavedFallback()) return 'error';
    return current;
  });
  readonly saveError = computed<string | null>(() => {
    const fb = this.unsavedFallback();
    if (fb) return `${fb.reason} Descargue una copia JSON antes de cerrar esta pestaña.`;
    return this.saveStates()[this.activeProjectId()]?.error ?? null;
  });
  readonly lastSavedAt = computed<string | null>(() => this.saveStates()[this.activeProjectId()]?.lastSavedAt ?? null);
  /** Projects other than the active one that still have unprotected or unsaved work. */
  readonly otherPending = computed(() => Object.entries(this.saveStates())
    .filter(([id, info]) => id !== this.activeProjectId() && ['dirty', 'protecting', 'local', 'saving', 'conflict', 'error'].includes(info.state))
    .map(([id]) => id));
  readonly trashItems = signal<TrashItem[]>([]);
  readonly storageStatus = signal<StorageStatus | null>(null);
  readonly recoveryDraft = signal<EmergencyDraft | null>(null);
  readonly tableRecovery = signal<EmergencyDraft | null>(null);
  readonly unsavedFallback = signal<{ project: ChronosProject; table?: TableDraft; reason: string } | null>(null);
  readonly remoteRevisionNotice = signal('');
  readonly comparison = signal<{ server: string; local: string } | null>(null);

  private activeSaver: (() => Promise<void>) | null = null;
  private historyHandler: {
    canUndo(): boolean;
    canRedo(): boolean;
    undo(): Promise<void>;
    redo(): Promise<void>;
    clear(): void;
  } | null = null;
  private pendingEditors = new Set<PendingEditor>();
  private pastStack: ChronosProject[] = [];
  private futureStack: ChronosProject[] = [];
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);

  readonly demoProjects = computed<ChronosProject[]>(() =>
    this.projects().filter((p) => isDemoProject(p)),
  );
  readonly hasDemoProjects = computed<boolean>(() => this.demoProjects().length > 0);

  readonly activeProject = computed<ChronosProject | null>(() => {
    const list = this.projects();
    if (list.length === 0) return null;
    const id = this.activeProjectId();
    return list.find((p) => p.id === id) ?? list[0] ?? null;
  });

  // A schedule that cannot be computed is reported instead of breaking every view (A-26).
  private readonly scheduleOutcome = computed<{ schedule: ScheduleResult | null; error: string | null }>(() => {
    const proj = this.activeProject();
    if (!proj || proj.professionalPlan) return { schedule: null, error: null };
    try { return { schedule: scheduleProject(proj), error: null }; }
    catch (error) { return { schedule: null, error: error instanceof Error ? error.message : 'Error de cálculo.' }; }
  });
  readonly schedule = computed<ScheduleResult | null>(() => this.scheduleOutcome().schedule);
  readonly scheduleError = computed<string | null>(() => this.scheduleOutcome().error);

  readonly resourceAnalysis = computed<ResourceAnalysis | null>(() => {
    const proj = this.activeProject();
    const sched = this.schedule();
    return proj && sched ? analyzeResources(proj, sched) : null;
  });

  /** The examples are dated in late 2026; they keep that reference day on purpose (it is labelled). */
  readonly trackingReferenceDate = computed(() => {
    const proj = this.activeProject();
    return proj && isDemoProject(proj) ? '2026-12-01' : localToday();
  });

  readonly tracking = computed<TrackingSummary | null>(() => {
    const proj = this.activeProject();
    const sched = this.schedule();
    if (!proj || !sched) return null;
    return computeTrackingSummary(proj, sched, this.trackingReferenceDate());
  });

  readonly selectedTask = computed<TaskItem | null>(() => {
    const proj = this.activeProject();
    const tid = this.selectedTaskId();
    if (!proj || !tid) return null;
    return proj.tasks.find((t) => t.id === tid) ?? null;
  });

  constructor() {
    this.applyTheme(this.theme());
    this.alerts?.addEventListener('message', ({ data }) => {
      if (data?.id === this.activeProjectId() && data.revision > (this.activeProject()?.revision ?? 0)) {
        this.remoteRevisionNotice.set('Otra pestaña guardó cambios en este proyecto. Revise las versiones antes de guardar.');
      }
    });
    void this.loadInitial();
  }

  // ---------------------------------------------------------------- per-project save state

  setSaveState(projectId: string, state: SaveState, error: string | null = null): void {
    if (!projectId) return;
    this.saveStates.update((all) => ({
      ...all,
      [projectId]: { state, error, lastSavedAt: state === 'saved' ? formatTimeHHMMSS() : all[projectId]?.lastSavedAt ?? null },
    }));
  }

  /** True while any project, editor or async draft write still has unconfirmed work. */
  hasUnsavedWork(): boolean {
    if (this.journal.pendingWritesCount() > 0) return true;
    if ([...this.pendingEditors].some((editor) => editor.hasPending())) return true;
    return Object.values(this.saveStates()).some((info) => ['dirty', 'protecting', 'saving', 'local', 'conflict', 'error'].includes(info.state));
  }

  registerPendingEditor(editor: PendingEditor): () => void {
    this.pendingEditors.add(editor);
    return () => this.pendingEditors.delete(editor);
  }

  async loadInitial(): Promise<void> {
    this.loading.set(true);
    try {
      const items = await this.api.listProjects(true);
      const list = items.map((i) => i.project);
      this.projects.set(list);
      void this.saveOfflineCache(list);
      this.offlineMode.set(false);
      this.saveStates.set(Object.fromEntries(list.map((project) => [project.id, { state: 'saved' as SaveState, error: null, lastSavedAt: formatTimeHHMMSS() }])));
      await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    } catch {
      const cached = await this.loadOfflineCache();
      this.projects.set(cached ?? []);
      this.offlineMode.set(true);
      for (const project of cached ?? []) this.setSaveState(project.id, 'local', 'Sin conexión con el servidor local: datos de la caché del navegador.');
    } finally {
      const storedActive = localStorage.getItem(ACTIVE_ID_KEY);
      const list = this.projects();
      if (storedActive && list.some((p) => p.id === storedActive)) {
        this.activeProjectId.set(storedActive);
      } else if (list[0]) {
        this.activeProjectId.set(list[0].id);
      } else {
        this.activeProjectId.set('');
      }
      await this.checkEmergencyDraft();
      this.loading.set(false);
    }
  }

  stageDraft(project: ChronosProject, table?: TableDraft): EmergencyDraft | null {
    this.setSaveState(project.id, 'protecting');
    const { entry, persisted } = this.journal.stage(project, table);
    this.latestDraftTokens.set(project.id, entry.token);
    void persisted.then((outcome) => {
      if (outcome.cancelled) return;
      if (this.latestDraftTokens.get(project.id) !== entry.token) return;
      const currentState = this.saveStates()[project.id]?.state;
      if (outcome.ok) {
        if (this.unsavedFallback()?.project.id === project.id) {
          this.unsavedFallback.set(null);
        }
        // Only transition protecting -> local after durable commit is confirmed.
        if (currentState === 'protecting') {
          this.setSaveState(project.id, 'local');
        }
      } else if (currentState !== 'saved') {
        const reason = outcome.quotaExceeded
          ? 'El almacenamiento local del navegador está lleno (QuotaExceededError). Sus cambios permanecen en memoria sin confirmar en SQLite.'
          : 'El navegador no pudo guardar el borrador local. Mantenga esta pestaña abierta y descargue o guarde los cambios.';
        this.unsavedFallback.set({ project, ...(table ? { table } : {}), reason });
        this.setSaveState(
          project.id,
          currentState === 'conflict' ? 'conflict' : 'error',
          `${reason} Descargue una copia JSON antes de cerrar esta pestaña.`,
        );
      }
    });
    return entry;
  }

  downloadUnsavedFallback(): void {
    const fb = this.unsavedFallback();
    if (!fb) return;
    const payload = fb.table
      ? { schema: 'chronos-table-draft/v1', project: fb.project, table: fb.table }
      : { schema: 'chronos-project/v1', exportedAt: new Date().toISOString(), project: fb.project };
    triggerDownload(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
      `chronos-respaldo-pendiente-${(fb.project.code || 'proyecto').toLowerCase()}.json`,
    );
  }

  private async checkEmergencyDraft(): Promise<void> {
    try {
      const drafts = await this.journal.list();
      this.recoveryDraft.set(drafts[0] ?? null);
    } catch {
      this.notify('No se pudieron leer los borradores locales del navegador.', 'error');
    }
  }

  async recoverEmergencyDraft(): Promise<void> {
    const draft = this.recoveryDraft();
    if (!draft) return;
    if (draft.table) {
      if (this.projects().some((project) => project.id === draft.project.id)) this.selectProject(draft.project.id);
      this.tableRecovery.set(draft);
      await this.router.navigateByUrl('/table');
      return;
    }
    const exists = this.projects().some((p) => p.id === draft.project.id);
    if (exists) {
      this.selectProject(draft.project.id);
      await this.commitProjectUpdate(draft.project, false, draft);
    } else {
      await this.createProject(draft.project, draft);
    }
  }

  async dismissEmergencyDraft(): Promise<void> {
    const draft = this.recoveryDraft();
    if (draft && window.confirm(`¿Descartar el borrador de "${draft.project.name}"? No se podrá recuperar.`)) {
      await this.journal.clear(draft);
      await this.checkEmergencyDraft();
    }
  }

  downloadEmergencyDraft(): void {
    const draft = this.recoveryDraft();
    if (!draft) return;
    const proposed = draft.table ? { schema: 'chronos-table-draft/v1', project: draft.project, table: draft.table } : draft.project;
    triggerDownload(new Blob([JSON.stringify(proposed, null, 2)], { type: 'application/json' }), 'chronos-borrador.json');
  }

  /** Shows the newest local draft (of any project) right away, not only after a reload (A-08, B-03). */
  offerDraftRecovery(): void {
    void this.checkEmergencyDraft();
  }

  async compareEmergencyDraft(): Promise<void> {
    const draft = this.recoveryDraft();
    if (!draft) return;
    try {
      const saved = (await this.api.listProjects()).find(({ project }) => project.id === draft.project.id)?.project;
      this.comparison.set({
        server: saved ? JSON.stringify(saved, null, 2) : 'Sin proyecto guardado en SQLite.',
        local: JSON.stringify(draft.table ?? draft.project, null, 2),
      });
    } catch { this.notify('No se pudo consultar la versión en SQLite. El borrador sigue disponible.', 'error'); }
  }

  async saveEmergencyDraftAsCopy(): Promise<void> {
    const draft = this.recoveryDraft();
    if (!draft) return;
    let project = draft.project;
    if (draft.table) {
      const { name, startDate, calendar, rows, removedTaskIds } = draft.table;
      if (!isValidIsoDate(startDate)) {
        this.notify('Corrija primero la fecha de inicio guardada en el borrador.', 'error');
        return;
      }
      const result = validateAndBuildProjectFromRows({ ...project, name, startDate, calendar }, rows, removedTaskIds);
      if (!result.ok || !validateProjectPayload(result.project).ok) {
        this.notify('Corrija primero las entradas de la Tabla en el borrador.', 'error');
        return;
      }
      project = result.project;
    }
    const copy = { ...project, id: `proj-${crypto.randomUUID()}`, name: `${project.name} (borrador)`.slice(0, 200), revision: undefined, lineage: undefined };
    const saved = await this.createProject(copy);
    if (saved.revision) {
      await this.journal.clear(draft);
      this.comparison.set(null);
      this.remoteRevisionNotice.set('');
      await this.checkEmergencyDraft();
    }
  }

  async openPortableDraft(raw: Record<string, unknown>): Promise<void> {
    const project = validateProjectPayload(raw.project);
    const table = raw.table as Partial<TableDraft> | undefined;
    const rowFields = ['rowId', 'code', 'title', 'durationText', 'predecessorsText', 'depType', 'lagText', 'ownerName', 'pertO', 'pertM', 'pertP'] as const;
    if (!project.ok || !table || !Array.isArray(table.rows) || table.rows.length > 10_000 ||
      table.rows.some((row) => !row || rowFields.some((field) => typeof row[field] !== 'string')) ||
      typeof table.name !== 'string' || typeof table.startDate !== 'string' ||
      !Array.isArray(table.removedTaskIds) || table.removedTaskIds.some((id) => typeof id !== 'string') ||
      !table.calendar || !Array.isArray(table.calendar.workingDays) || !Array.isArray(table.calendar.holidays) ||
      typeof table.creating !== 'boolean') {
      throw new Error('El archivo de borrador de Tabla no es válido.');
    }
    const draft = this.stageDraft(project.project, table as TableDraft);
    if (!draft) throw new Error('El navegador no pudo conservar el borrador importado.');
    const outcome = await this.journal.waitForWrite(draft.token);
    if (outcome && !outcome.ok) throw new Error('El navegador no pudo conservar el borrador importado.');
    this.recoveryDraft.set(draft);
    await this.recoverEmergencyDraft();
  }

  registerActiveSaver(fn: (() => Promise<void>) | null): void {
    this.activeSaver = fn;
  }

  async manualSave(): Promise<void> {
    if (this.activeSaver) {
      await this.activeSaver();
      return;
    }
    const proj = this.activeProject();
    if (!proj) {
      this.notify('No hay ningún proyecto activo para guardar.');
      return;
    }
    if (proj.professionalPlan && ['saved', 'saving'].includes(this.saveState())) return;
    const ok = proj.revision === undefined
      ? Boolean((await this.createProject(proj)).revision)
      : await this.commitProjectUpdate(proj, false);
    if (ok && this.saveState() === 'saved') {
      await this.refreshStorageStatus();
      this.notify('Proyecto guardado correctamente en SQLite.');
    }
  }

  async refreshTrash(): Promise<void> {
    try {
      const items = await this.api.listTrash();
      this.trashItems.set(items);
    } catch {
      // offline fallback
    }
  }

  async refreshStorageStatus(): Promise<void> {
    try {
      const status = await this.api.getStorageStatus();
      this.storageStatus.set(status);
    } catch {
      // offline fallback
    }
  }

  /** Low-level switch. Views use requestProjectSwitch, which first protects pending edits. */
  selectProject(id: string): void {
    if (id !== this.activeProjectId()) this.remoteRevisionNotice.set('');
    this.activeProjectId.set(id);
    localStorage.setItem(ACTIVE_ID_KEY, id);
    this.selectedTaskId.set(null);
    this.pastStack = [];
    this.futureStack = [];
    this.syncUndoFlags();
  }

  /**
   * Switching project first saves pending edits of the current one. If they cannot be saved, the user
   * decides; the exact draft is kept and offered for recovery (A-08).
   */
  async requestProjectSwitch(id: string): Promise<boolean> {
    if (id === this.activeProjectId()) return true;
    for (const editor of [...this.pendingEditors]) {
      if (editor.projectId !== this.activeProjectId() || !editor.hasPending()) continue;
      const saved = await editor.flush();
      if (!saved && !window.confirm('Hay cambios de este proyecto que no se han podido guardar en SQLite (revise los errores marcados). ' +
          'Se conservan como borrador local y podrá recuperarlos. ¿Cambiar de proyecto igualmente?')) {
        return false;
      }
      if (!saved) this.offerDraftRecovery();
    }
    this.selectProject(id);
    return true;
  }

  toggleTheme(): void {
    const next = this.theme() === 'dark' ? 'light' : 'dark';
    this.theme.set(next);
    this.applyTheme(next);
  }

  setInterfaceLevel(level: 'simple' | 'professional'): void {
    this.interfaceLevel.set(level);
    try { localStorage.setItem(LEVEL_KEY, level); } catch { /* The preference still applies in this session. */ }
  }

  private applyTheme(t: 'light' | 'dark'): void {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem(THEME_KEY, t);
  }

  notify(msg: string, kind: 'info' | 'error' = 'info'): void {
    this.toastMessage.set(msg);
    this.toastKind.set(kind);
    setTimeout(() => {
      if (this.toastMessage() === msg) this.toastMessage.set(null);
    }, kind === 'error' ? 8000 : 3200);
  }

  /** Runs a user action and turns any rejection into a visible message (A-30). */
  async attempt<T>(label: string, action: () => Promise<T>): Promise<T | undefined> {
    try { return await action(); }
    catch (error) {
      this.notify(`${label}: ${error instanceof Error ? error.message : 'error inesperado'}`, 'error');
      return undefined;
    }
  }

  private saveOfflineCache(list: ChronosProject[], immediate = true): void {
    if (this.offlineCacheTimer) {
      clearTimeout(this.offlineCacheTimer);
      this.offlineCacheTimer = null;
    }
    if (immediate) {
      void this.journal.saveOfflineCache(list);
      return;
    }
    this.offlineCacheTimer = setTimeout(() => {
      this.offlineCacheTimer = null;
      void this.journal.saveOfflineCache(this.projects());
    }, 250);
  }

  private async loadOfflineCache(): Promise<ChronosProject[] | null> {
    return this.journal.loadOfflineCache();
  }

  registerHistoryHandler(handler: typeof this.historyHandler): () => void {
    this.historyHandler = handler;
    this.syncUndoFlags();
    return () => {
      if (this.historyHandler === handler) {
        this.historyHandler = null;
        this.syncUndoFlags();
      }
    };
  }

  refreshHistoryFlags(): void {
    this.syncUndoFlags();
  }

  private syncUndoFlags(): void {
    if (this.historyHandler) {
      this.canUndo.set(this.historyHandler.canUndo());
      this.canRedo.set(this.historyHandler.canRedo());
      return;
    }
    this.canUndo.set(this.pastStack.length > 0);
    this.canRedo.set(this.futureStack.length > 0);
  }

  /**
   * Validates the complete result before applying it locally (A-26, A-31). An invalid change is shown
   * as an error and never replaces the valid project, the draft or the undo history.
   */
  async commitProjectUpdate(
    nextProject: ChronosProject,
    recordUndo = true,
    staged?: EmergencyDraft | null,
    options?: { trustedPlan?: ChronosProject['professionalPlan'] },
  ): Promise<boolean> {
    if (this.documentWrites.has(nextProject.id)) {
      this.notify('Espere a que finalice la importación antes de guardar más cambios.', 'error');
      return false;
    }
    const checked = validateProjectPayload(nextProject, options?.trustedPlan ? { trustedPlan: options.trustedPlan } : undefined);
    if (!checked.ok) {
      this.notify(`No se aplicó el cambio: ${checked.errors.slice(0, 2).join(' ')}`, 'error');
      return false;
    }
    const prev = this.projects().find((p) => p.id === nextProject.id) ?? null;
    if (recordUndo && prev && !this.historyHandler) {
      // The minute editor delegates delta undo/redo to PlanHistoryStack; daily plans clone safely.
      this.pastStack.push(prev.professionalPlan ? prev : structuredClone(prev));
      if (this.pastStack.length > 40) this.pastStack.shift();
      this.futureStack = [];
      this.syncUndoFlags();
    }

    const updatedLocal: ChronosProject = {
      ...checked.project,
      revision: nextProject.revision,
      lineage: nextProject.lineage,
      updatedAt: new Date().toISOString(),
    };

    const draft = staged ?? this.stageDraft(updatedLocal);
    this.setSaveState(updatedLocal.id, 'saving');

    const nextList = this.projects().map((p) => (p.id === updatedLocal.id ? updatedLocal : p));
    this.projects.set(nextList);

    return (await this.persistProject(updatedLocal, draft, false)).ok;
  }

  private async persistProject(project: ChronosProject, draft: EmergencyDraft | null, create: boolean): Promise<SaveReceipt> {
    const previous = this.writes.get(project.id);
    const request = (async (): Promise<SaveReceipt> => {
      try {
        const earlier = await previous;
        if (earlier && !earlier.ok) return earlier;
        const base = earlier?.ok ? { revision: earlier.project.revision, lineage: earlier.project.lineage } : {};
        const saved = earlier?.ok || !create
          ? await this.api.saveProject({ ...project, ...base }, undefined, { compactAck: Boolean(project.professionalPlan) })
          : await this.api.createProject(project);
        return { ok: true, project: saved.project };
      } catch (error) {
        const conflict = error instanceof ApiError && error.status === 409;
        this.offlineMode.set(!(error instanceof ApiError));
        this.setSaveState(project.id, conflict ? 'conflict' : draft ? 'protecting' : 'error',
          error instanceof Error ? error.message : 'No se pudo confirmar el guardado en SQLite.');
        return { ok: false, conflict };
      }
    })();
    this.writes.set(project.id, request);
    const result = await request;
    const latest = this.writes.get(project.id) === request;
    if (latest) this.writes.delete(project.id);
    if (result.ok) {
      let exact = !draft;
      try {
        if (draft) {
          exact = await this.journal.clear(draft);
          if (!exact && result.project.revision) await this.journal.advance(draft, result.project.revision, result.project.lineage);
          if (this.recoveryDraft()?.token === draft.token) await this.checkEmergencyDraft();
        }
      } catch {
        this.setSaveState(project.id, 'saved', 'SQLite guardó el proyecto. El navegador no pudo actualizar la copia del borrador.');
      }
      if (latest) {
        const list = this.projects();
        const saved = exact
          ? project.professionalPlan ? { ...result.project, professionalPlan: project.professionalPlan, management: project.management } : result.project
          : { ...project, revision: result.project.revision, lineage: result.project.lineage };
        const synced = list.some((item) => item.id === saved.id)
          ? list.map((item) => item.id === saved.id ? saved : item)
          : [saved, ...list];
        this.projects.set(synced);
        this.saveOfflineCache(synced, !project.professionalPlan);
        this.offlineMode.set(false);
        if (this.unsavedFallback() && (this.unsavedFallback()!.project.id === project.id || this.unsavedFallback()!.table?.creating)) {
          this.unsavedFallback.set(null);
        }
        this.setSaveState(project.id, exact ? 'saved' : 'dirty');
        void this.refreshStorageStatus();
      }
      this.alerts?.postMessage({ id: project.id, revision: result.project.revision });
    } else if (latest) {
      if (draft) {
        const outcome = await this.journal.waitForWrite(draft.token);
        const currentErr = this.saveStates()[project.id]?.error ?? null;
        if (outcome && !outcome.ok && !outcome.cancelled) {
          const reason = outcome.quotaExceeded
            ? 'El almacenamiento local del navegador está lleno (QuotaExceededError). Sus cambios permanecen en memoria sin confirmar en SQLite.'
            : 'El navegador no pudo guardar el borrador local. Mantenga esta pestaña abierta y descargue o guarde los cambios.';
          this.unsavedFallback.set({ project, ...(draft.table ? { table: draft.table } : {}), reason });
          this.setSaveState(project.id, result.conflict ? 'conflict' : 'error', `${reason} Descargue una copia JSON antes de cerrar esta pestaña.`);
        } else if ((outcome === null || (outcome.ok && !outcome.cancelled)) && !result.conflict &&
            (outcome === null || this.latestDraftTokens.get(project.id) === draft.token)) {
          this.setSaveState(project.id, 'local', currentErr);
        }
        this.recoveryDraft.set((await this.journal.read(draft.storageKey)) ?? draft);
      }
      if (result.conflict) {
        this.proHistory.invalidate(project.id, 'El historial se reinició por un conflicto de revisión (409).');
        this.remoteRevisionNotice.set('El borrador se conservó. Puede compararlo con la versión guardada o guardarlo como copia.');
      }
    }
    return result;
  }

  /** Undo/redo restore the content but keep the current storage identity, so the tab never conflicts with itself (A-10). */
  async undo(): Promise<void> {
    if (this.historyHandler) {
      await this.historyHandler.undo();
      this.syncUndoFlags();
      return;
    }
    const prev = this.pastStack.pop();
    const cur = this.activeProject();
    if (!prev) return;
    if (cur) this.futureStack.push(cur.professionalPlan ? cur : structuredClone(cur));
    this.syncUndoFlags();
    const management = cur?.management ? { management: cur.management, modelVersion: 4 as const } : {};
    const ok = await this.commitProjectUpdate({ ...prev, ...management, revision: cur?.revision, lineage: cur?.lineage }, false);
    if (ok) this.notify('Cambio deshecho.');
    else {
      this.futureStack.pop();
      this.pastStack.push(prev);
      this.syncUndoFlags();
    }
  }

  async redo(): Promise<void> {
    if (this.historyHandler) {
      await this.historyHandler.redo();
      this.syncUndoFlags();
      return;
    }
    const next = this.futureStack.pop();
    const cur = this.activeProject();
    if (!next) return;
    if (cur) this.pastStack.push(cur.professionalPlan ? cur : structuredClone(cur));
    this.syncUndoFlags();
    const management = cur?.management ? { management: cur.management, modelVersion: 4 as const } : {};
    const ok = await this.commitProjectUpdate({ ...next, ...management, revision: cur?.revision, lineage: cur?.lineage }, false);
    if (ok) this.notify('Cambio rehecho.');
    else {
      this.pastStack.pop();
      this.futureStack.push(next);
      this.syncUndoFlags();
    }
  }

  clearPlanningHistory(): void {
    this.historyHandler?.clear();
    const id = this.activeProjectId();
    if (id) this.proHistory.invalidate(id);
    this.pastStack = [];
    this.futureStack = [];
    this.syncUndoFlags();
  }

  private async applyEdit(result: EditResult, success?: string): Promise<boolean> {
    if (!result.ok) {
      this.notify(result.error, 'error');
      return false;
    }
    const ok = await this.commitProjectUpdate(result.project);
    if (ok && (result.note || success)) this.notify(result.note ?? success!);
    return ok;
  }

  /**
   * Edits a task keeping progress, status and Kanban column coherent. Returns 'progress-100' or
   * 'progress-below-100' when the user must choose the progress explicitly (A-28).
   */
  async updateTask(
    taskId: string,
    patch: Partial<TaskItem>,
    actionNote = 'Edición de tarea',
  ): Promise<true | 'progress-100' | 'progress-below-100' | false> {
    const proj = this.activeProject();
    if (!proj) return false;
    const next = structuredClone(proj);
    const index = next.tasks.findIndex((t) => t.id === taskId);
    if (index < 0) return false;
    const reconciled = reconcileTaskUpdate(next.tasks[index]!, patch);
    if (!reconciled.ok) {
      this.notify(reconciled.error, 'error');
      return reconciled.needs;
    }
    next.tasks[index] = reconciled.task;
    next.changeLog.unshift({
      id: `chg-${Date.now().toString(36)}`,
      timestamp: new Date().toISOString(),
      action: actionNote,
      summary: `Actualizada "${reconciled.task.title}".`,
    });
    next.changeLog = next.changeLog.slice(0, 60);
    return (await this.commitProjectUpdate(next)) ? true : false;
  }

  async rescheduleTaskDates(
    taskId: string,
    changes: { newStartDate?: string | null; newDurationDays?: number },
  ): Promise<void> {
    const proj = this.activeProject();
    if (!proj) return;
    try {
      const outcome = rescheduleTask(proj, taskId, changes);
      await this.commitProjectUpdate(outcome.project);
    } catch (error) {
      this.notify(`No se pudo replanificar: ${error instanceof Error ? error.message : 'error'}`, 'error');
    }
  }

  async addTask(partial: {
    title: string;
    phaseId?: string;
    parentId?: string | null;
    durationDays?: number;
    isMilestone?: boolean;
    ownerName?: string;
    academicType?: TaskItem['academicType'];
    subjectId?: string | null;
    kanbanColumn?: KanbanColumnId;
    constraintStartDate?: string | null;
  }): Promise<void> {
    const proj = this.activeProject();
    if (!proj) return;
    const result = addSubtask(proj, partial.parentId ?? null, partial);
    if (!result.ok) { this.notify(result.error, 'error'); return; }
    result.project.changeLog.unshift({
      id: `chg-${Date.now().toString(36)}`,
      timestamp: new Date().toISOString(),
      action: 'Nueva tarea',
      summary: `Añadida "${partial.title}".`,
    });
    result.project.changeLog = result.project.changeLog.slice(0, 60);
    if (await this.applyEdit(result)) this.selectedTaskId.set(result.taskId ?? null);
  }

  async deleteTask(taskId: string): Promise<void> {
    const proj = this.activeProject();
    if (!proj) return;
    if (this.selectedTaskId() === taskId) this.selectedTaskId.set(null);
    await this.applyEdit(removeTasks(proj, [taskId]), 'Tarea eliminada.');
  }

  async addDependency(
    predecessorId: string,
    successorId: string,
    type: DependencyType,
    lagDays: number,
  ): Promise<boolean> {
    const proj = this.activeProject();
    if (!proj) return false;
    return this.applyEdit(addDependencyEdit(proj, predecessorId, successorId, type, lagDays));
  }

  async removeDependency(depId: string): Promise<void> {
    const proj = this.activeProject();
    if (!proj) return;
    const next = structuredClone(proj);
    next.dependencies = next.dependencies.filter((d) => d.id !== depId);
    await this.commitProjectUpdate(next);
  }

  // ---------------------------------------------------------------- resources (A-36)

  async saveResource(resource: ResourceDef): Promise<boolean> {
    const proj = this.activeProject();
    return proj ? this.applyEdit(upsertResourceEdit(proj, resource), 'Recurso guardado.') : false;
  }

  async removeResource(resourceId: string): Promise<boolean> {
    const proj = this.activeProject();
    return proj ? this.applyEdit(removeResourceEdit(proj, resourceId), 'Recurso retirado.') : false;
  }

  async assignResource(taskId: string, resourceId: string, allocationPct: number): Promise<boolean> {
    const proj = this.activeProject();
    return proj ? this.applyEdit(assignResourceEdit(proj, taskId, resourceId, allocationPct), 'Asignación añadida.') : false;
  }

  async updateAssignment(assignmentId: string, allocationPct: number | null): Promise<boolean> {
    const proj = this.activeProject();
    return proj ? this.applyEdit(updateAssignmentEdit(proj, assignmentId, allocationPct), allocationPct === null ? 'Asignación retirada.' : 'Dedicación actualizada.') : false;
  }

  async createFromTemplate(templateId: string, name?: string, startDate?: string): Promise<void> {
    const template = PROJECT_TEMPLATES.find((item) => item.id === templateId) ?? PROJECT_TEMPLATES[0]!;
    await this.createProject(template.build(name, startDate));
  }

  async createProject(project: ChronosProject, staged?: EmergencyDraft | null): Promise<ChronosProject> {
    const checked = validateProjectPayload({ ...project, isDemo: false });
    if (!checked.ok) {
      this.notify(`No se pudo crear el proyecto: ${checked.errors.slice(0, 2).join(' ')}`, 'error');
      return project;
    }
    const clean: ChronosProject = { ...checked.project, revision: undefined, lineage: undefined };
    const draft = staged ?? this.stageDraft(clean);
    this.setSaveState(clean.id, 'saving');
    const result = await this.persistProject(clean, draft, true);
    if (!result.ok) return clean;
    this.selectProject(result.project.id);
    if (this.saveState() === 'saved') this.notify(`Proyecto "${result.project.name}" guardado en SQLite.`);
    return result.project;
  }

  async updateActiveCalendar(calendar: WorkCalendar): Promise<void> {
    const proj = this.activeProject();
    if (!proj) return;
    const next = structuredClone(proj);
    next.calendar = structuredClone(calendar);
    const label = calendar.dayMode === 'calendar' ? 'días naturales (L–D)' : 'días laborables';
    next.changeLog.unshift({
      id: `chg-cal-${Date.now().toString(36)}`,
      timestamp: new Date().toISOString(),
      action: 'Calendario',
      summary: `Modo de calendario actualizado a ${label}.`,
    });
    next.changeLog = next.changeLog.slice(0, 60);
    if (await this.commitProjectUpdate(next)) this.notify(`Calendario actualizado a ${label}.`);
  }

  async createQuickGantt(
    name: string,
    startDate: string,
    rows: Array<{ title: string; durationDays: number; ownerName?: string; sequential?: boolean }>,
    calendar?: WorkCalendar,
  ): Promise<boolean> {
    if (!isValidIsoDate(startDate)) {
      this.notify('Indique una fecha de inicio válida para el cronograma rápido.', 'error');
      return false;
    }
    const saved = await this.createProject(createQuickGanttProject(name, startDate, rows, calendar));
    return Boolean(saved.revision);
  }

  async captureBaseline(name: string): Promise<void> {
    const proj = this.activeProject();
    const sched = this.schedule();
    if (!proj || !sched) return;
    if (name.trim().length > 200) {
      this.notify('El nombre de la línea base admite como máximo 200 caracteres.', 'error');
      return;
    }
    const next = structuredClone(proj);
    const id = `base-${crypto.randomUUID()}`;
    next.baselines.push({
      id,
      name: name.trim() || `Línea base ${next.baselines.length + 1}`,
      createdAt: new Date().toISOString(),
      entries: next.tasks.map((task) => {
        const scheduled = sched.scheduledById[task.id]!;
        return { taskId: task.id, startDate: scheduled.startDate, endDate: scheduled.endDate,
          durationDays: scheduled.durationDays, progress: task.progress };
      }),
    });
    next.activeBaselineId = id;
    if (await this.commitProjectUpdate(next)) this.notify('Línea base capturada.');
  }

  /**
   * Imports an already validated project or a backup package (the common importer decides which).
   * A package with unrestorable projects throws an ApiError 409 with its report, for an explicit decision.
   */
  async importValidatedProject(payload: unknown, options: { partial?: boolean; conflict?: 'keep-both' | 'skip' | 'replace' } = {}): Promise<{ count: number; report?: PackageReport }> {
    const res = await this.api.importProject(payload, options);
    if ('imported' in res) {
      const importedList = res.imported.map((i) => i.project);
      const ids = new Set(importedList.map((project) => project.id));
      this.projects.set([...importedList, ...this.projects().filter((project) => !ids.has(project.id))]);
      for (const project of importedList) {
        this.setSaveState(project.id, 'saved');
        this.proHistory.invalidate(project.id, 'El proyecto se actualizó desde una importación.');
      }
      if (importedList[0]) this.selectProject(importedList[0].id);
      this.saveOfflineCache(this.projects());
      await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
      this.notify(res.count ? `Importados ${res.count} proyectos desde la copia.` : 'La copia no contenía proyectos nuevos o distintos.');
      return { count: res.count, report: res.report };
    }
    this.projects.set([res.project, ...this.projects()]);
    this.setSaveState(res.project.id, 'saved');
    this.selectProject(res.project.id);
    this.saveOfflineCache(this.projects());
    void this.refreshStorageStatus();
    this.notify(`Proyecto "${res.project.name}" importado en SQLite.`);
    return { count: 1 };
  }

  async confirmReviewedProject(project: ChronosProject, operation: string, base?: ChronosProject, options?: { skipHistoryInvalidation?: boolean }): Promise<void> {
    const current = this.projects().find((item) => item.id === project.id);
    if (this.documentWrites.has(project.id) || this.writes.has(project.id) || (base && (current !== base ||
      !base.revision || !base.lineage || this.saveStates()[project.id]?.state !== 'saved' ||
      this.recoveryDraft()?.project.id === project.id ||
      [...this.pendingEditors].some((editor) => editor.projectId === project.id && editor.hasPending())))) {
      throw new Error('El proyecto cambió o tiene ediciones pendientes. Guárdelas, vuelva a abrir el proyecto y revise la propuesta.');
    }
    this.documentWrites.add(project.id);
    try {
      const { project: saved } = base ? await this.api.saveProject(project, operation) : await this.api.createProject(project, operation);
      this.projects.update((projects) => base
        ? projects.map((item) => item.id === saved.id ? saved : item)
        : [saved, ...projects.filter((item) => item.id !== saved.id)]);
      if (base && !options?.skipHistoryInvalidation) this.proHistory.invalidate(saved.id, 'El proyecto se actualizó desde una revisión externa.');
      this.saveOfflineCache(this.projects());
      this.offlineMode.set(false);
      this.setSaveState(saved.id, 'saved');
      if (this.activeProjectId() !== saved.id) this.selectProject(saved.id);
      if (base) {
        this.pastStack.push(base);
        if (this.pastStack.length > 40) this.pastStack.shift();
        this.futureStack = [];
        this.syncUndoFlags();
      }
      this.alerts?.postMessage({ id: saved.id, revision: saved.revision });
      void this.refreshStorageStatus();
    } finally { this.documentWrites.delete(project.id); }
  }

  async refreshDocumentBase(base: ChronosProject): Promise<ChronosProject> {
    const current = await this.api.readProject(base.id);
    if (current.lineage !== base.lineage) {
      throw new Error('El proyecto se restauró o sustituyó. Abre de nuevo el espacio de trabajo para elegir la versión actual.');
    }
    if (this.projects().find((item) => item.id === base.id) !== base || this.writes.has(base.id) ||
      this.saveStates()[base.id]?.state !== 'saved') {
      throw new Error('El proyecto tiene cambios en este navegador. Protégelos antes de volver a revisar la importación.');
    }
    this.projects.update((projects) => projects.map((item) => item.id === current.id ? current : item));
    this.saveOfflineCache(this.projects());
    if (this.activeProjectId() === current.id) this.remoteRevisionNotice.set('');
    return current;
  }

  async deleteProject(id: string): Promise<void> {
    try {
      await this.api.deleteProject(id);
      await this.refreshTrash();
      await this.refreshStorageStatus();
    } catch {
      this.notify('No se pudo mover el proyecto a la papelera. Se conserva en la lista.', 'error');
      return;
    }
    const remaining = this.projects().filter((p) => p.id !== id);
    this.proHistory.invalidate(id);
    this.projects.set(remaining);
    this.saveOfflineCache(remaining);
    this.saveStates.update((all) => { const copy = { ...all }; delete copy[id]; return copy; });
    if (this.activeProjectId() === id) {
      if (remaining[0]) {
        this.selectProject(remaining[0].id);
      } else {
        this.activeProjectId.set('');
        localStorage.removeItem(ACTIVE_ID_KEY);
      }
    }
    this.notify('Proyecto enviado a la papelera (puedes recuperarlo si lo necesitas).');
  }

  async restoreFromTrash(trashId: string): Promise<void> {
    const res = await this.api.restoreTrashItem(trashId);
    this.projects.set([res.project, ...this.projects()]);
    this.setSaveState(res.project.id, 'saved');
    this.selectProject(res.project.id);
    this.saveOfflineCache(this.projects());
    await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    this.notify(`Proyecto "${res.project.name}" recuperado de la papelera.`);
  }

  async purgeTrashItem(trashId: string): Promise<void> {
    await this.api.purgeTrashItem(trashId);
    await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    this.notify('Elemento eliminado definitivamente de la papelera.');
  }

  async emptyTrash(): Promise<void> {
    await this.api.emptyTrash();
    await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    this.notify('Papelera vaciada.');
  }

  /** Saves backup settings; a smaller retention that would delete copies asks first (409 + count). */
  async saveBackupSettings(patch: Parameters<ApiService['updateStorageSettings']>[0]): Promise<void> {
    try {
      await this.api.updateStorageSettings(patch);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && !patch.confirmPrune &&
          window.confirm(`${error.message}\n\n¿Aplicar la nueva retención y eliminar esas copias automáticas?`)) {
        await this.api.updateStorageSettings({ ...patch, confirmPrune: true });
      } else throw error;
    }
    await this.refreshStorageStatus();
    this.notify('Configuración de copias de seguridad guardada.');
  }

  async runManualBackup(): Promise<void> {
    const res = await this.api.createBackupNow();
    await this.refreshStorageStatus();
    if (res.created && res.settings.lastBackupWarning) this.notify(res.settings.lastBackupWarning, 'error');
    else if (res.created && res.settings.lastBackupStatus === 'ok') this.notify(`Copia de seguridad verificada: ${res.filename}`);
    else if (res.created) this.notify('Copia parcial. Revise el estado de cada destino en Informes.', 'error');
    else this.notify('No se pudo crear la copia. Revise el estado de los destinos.', 'error');
  }

  async restoreFromBackup(filename: string, location: 'local' | 'external', options: { partial?: boolean; conflict?: 'keep-both' | 'skip' | 'replace' } = {}): Promise<number> {
    const res = await this.api.restoreBackup(filename, location, options);
    this.proHistory.invalidateAll('El historial se reinició tras restaurar una copia de seguridad.');
    const list = res.projects.map((p) => p.project);
    this.projects.set(list);
    this.saveStates.set(Object.fromEntries(list.map((project) => [project.id, { state: 'saved' as SaveState, error: null, lastSavedAt: formatTimeHHMMSS() }])));
    this.saveOfflineCache(list);
    if (list[0] && !list.some((project) => project.id === this.activeProjectId())) this.selectProject(list[0].id);
    await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    this.notify(`Copia restaurada: ${res.restoredCount} proyectos incorporados, ${res.skipped ?? 0} ya presentes${res.quarantined ? `, ${res.quarantined} apartados en cuarentena` : ''}.`);
    return res.restoredCount;
  }

  async loadOptionalDemos(): Promise<void> {
    const prevActive = this.activeProjectId();
    try {
      const list = await this.api.loadDemos();
      this.projects.set(list.map((i) => i.project));
      for (const item of list) if (!this.saveStates()[item.project.id]) this.setSaveState(item.project.id, 'saved');
      this.offlineMode.set(false);
    } catch {
      this.notify('No se pudieron cargar los ejemplos. Los proyectos locales se conservaron.', 'error');
      return;
    }
    const updated = this.projects();
    this.saveOfflineCache(updated);
    if (prevActive && updated.some((p) => p.id === prevActive)) {
      this.activeProjectId.set(prevActive);
    } else if (updated[0]) {
      this.selectProject(updated[0].id);
    }
    await this.refreshStorageStatus();
    this.notify('Proyectos de ejemplo cargados (tus proyectos se conservan intactos).');
  }

  async resetDemos(): Promise<void> {
    await this.loadOptionalDemos();
  }

  async removeDemoProjects(): Promise<number> {
    const prevActive = this.activeProjectId();
    let removedCount = 0;
    try {
      const res = await this.api.removeDemos();
      removedCount = res.removedIds.length;
      this.projects.set(res.projects.map((i) => i.project));
      this.offlineMode.set(false);
    } catch {
      this.notify('No se pudieron retirar los ejemplos. Se conservan en la lista.', 'error');
      return 0;
    }

    const remaining = this.projects();
    this.saveOfflineCache(remaining);
    if (remaining.some((p) => p.id === prevActive)) {
      this.activeProjectId.set(prevActive);
    } else if (remaining[0]) {
      this.selectProject(remaining[0].id);
    } else {
      this.activeProjectId.set('');
      localStorage.removeItem(ACTIVE_ID_KEY);
    }

    await Promise.all([this.refreshTrash(), this.refreshStorageStatus()]);
    this.notify(
      removedCount > 0
        ? `Retirados ${removedCount} proyectos de ejemplo. Tus proyectos reales permanecen intactos.`
        : 'No había proyectos de ejemplo que retirar.',
    );
    return removedCount;
  }

  searchGlobal(query: string): GlobalSearchHit[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: GlobalSearchHit[] = [];

    for (const proj of this.projects()) {
      const plan = proj.professionalPlan;
      if (proj.name.toLowerCase().includes(q) || proj.code.toLowerCase().includes(q)) {
        hits.push({
          kind: 'project',
          projectId: proj.id,
          projectName: proj.name,
          label: proj.name,
          sublabel: `${proj.code} · ${(plan?.tasks ?? proj.tasks).length} tareas`,
          route: plan ? '/plan' : '/gantt',
        });
      }
      if (plan) {
        for (const task of plan.tasks) {
          if (!`${task.code ?? ''} ${task.title} ${task.owner}`.toLowerCase().includes(q)) continue;
          hits.push({ kind: 'task', projectId: proj.id, projectName: proj.name, label: task.title,
            sublabel: `${proj.name} · ${task.owner}`, route: '/plan', taskId: task.id });
        }
        continue;
      }
      for (const t of proj.tasks) {
        if (
          t.title.toLowerCase().includes(q) ||
          t.code.toLowerCase().includes(q) ||
          t.ownerName.toLowerCase().includes(q)
        ) {
          hits.push({
            kind: 'task',
            projectId: proj.id,
            projectName: proj.name,
            label: `${t.code} · ${t.title}`,
            sublabel: `${proj.name} · ${t.ownerName}`,
            route: '/gantt',
            taskId: t.id,
          });
        }
      }
      for (const r of proj.resources) {
        if (r.name.toLowerCase().includes(q) || r.role.toLowerCase().includes(q)) {
          hits.push({
            kind: 'resource',
            projectId: proj.id,
            projectName: proj.name,
            label: r.name,
            sublabel: `${r.role} · ${proj.name}`,
            route: '/resources',
          });
        }
      }
      for (const s of proj.subjects) {
        if (s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q)) {
          hits.push({
            kind: 'subject',
            projectId: proj.id,
            projectName: proj.name,
            label: `${s.code} · ${s.name}`,
            sublabel: `Asignatura · ${proj.name}`,
            route: '/academic',
          });
        }
      }
    }

    return hits.slice(0, 20);
  }
}
