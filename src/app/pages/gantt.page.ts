import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { getCalendarDayMode, getDayUnitLabel } from '../../../engine/calendar.js';
import { renderGanttSvg } from '../../../engine/exporters.js';
import type { DependencyType, TaskItem, WorkCalendar } from '../../../engine/types.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { GanttChartComponent, type GroupByMode, type TimeScale } from '../components/gantt-chart.component';
import { exportDiagram, type DiagramExportFormat } from '../services/diagram-export';
import { WorkspaceStore, type SaveState } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, GanttChartComponent, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.schedule(); as sched) {
        <div class="gantt-workspace">
          <!-- Precision Gantt Toolbar -->
          <div class="gantt-toolbar" role="toolbar" aria-label="Controles del cronograma">
            <div style="display:flex; align-items:center; gap:0.4rem; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm" (click)="leftCollapsed.set(!leftCollapsed())">
                {{ leftCollapsed() ? 'Mostrar EDT' : 'Ocultar EDT' }}
              </button>
              <select class="select" style="width:auto;" [ngModel]="scale()" (ngModelChange)="scale.set($event)" aria-label="Escala temporal">
                <option value="day">Escala diaria</option>
                <option value="week">Escala semanal</option>
                <option value="month">Escala mensual</option>
                <option value="quarter">Escala trimestral</option>
              </select>
              <select class="select" style="width:auto;" [ngModel]="groupBy()" (ngModelChange)="groupBy.set($event)" aria-label="Agrupación">
                <option value="phase">Agrupar por fase</option>
                <option value="owner">Agrupar por responsable</option>
                <option value="none">Sin agrupar</option>
              </select>
              <button type="button" class="btn btn-sm" (click)="zoom.set(Math.max(0.6, zoom() - 0.2))">−</button>
              <span class="mono" style="font-size:0.78rem;">{{ Math.round(zoom() * 100) }}%</span>
              <button type="button" class="btn btn-sm" (click)="zoom.set(Math.min(2, zoom() + 0.2))">+</button>
            </div>

            <div style="display:flex; align-items:center; gap:0.4rem; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm" [class.btn-burgundy]="showCritical()" (click)="showCritical.set(!showCritical())">
                Ruta crítica ({{ sched.criticalTaskIds.length }})
              </button>
              <button type="button" class="btn btn-sm" [class.btn-primary]="showBaseline()" (click)="showBaseline.set(!showBaseline())">
                Línea base
              </button>
              <button type="button" class="btn btn-sm" [disabled]="!store.canUndo()" (click)="store.undo()">Deshacer</button>
              <button type="button" class="btn btn-sm" [disabled]="!store.canRedo()" (click)="store.redo()">Rehacer</button>
              <a routerLink="/table" class="btn btn-sm">Editar en Tabla</a>
              <button type="button" class="btn btn-sm" (click)="exportGantt('svg')">SVG</button>
              <button type="button" class="btn btn-sm" (click)="exportGantt('png')">PNG</button>
              <button type="button" class="btn btn-sm" (click)="exportGantt('pdf')">PDF</button>
              <button type="button" class="btn btn-sm" (click)="rightCollapsed.set(!rightCollapsed())">
                {{ rightCollapsed() ? 'Inspector' : 'Ocultar Insp.' }}
              </button>
            </div>
          </div>

          <!-- Split Workspace: Collapsible WBS Left + Protagonist Gantt + Collapsible Inspector Right -->
          <div class="gantt-split" [class.left-collapsed]="leftCollapsed()" [class.right-collapsed]="rightCollapsed()">
            <!-- Left Panel: Quick Task / Milestone Creator & Conflicts -->
            <aside class="side-panel side-panel--left" [attr.data-collapsed]="leftCollapsed()">
              <div>
                <span class="eyebrow">Añadir al proyecto</span>
                <div style="display:grid; gap:0.45rem; margin-top:0.45rem;">
                  <input class="input" placeholder="Título de nueva tarea..." aria-label="Título de la nueva tarea" [ngModel]="newTitle()" (ngModelChange)="newTitle.set($event)" />
                  <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.4rem;">
                    <input class="input mono" type="number" min="1" [ngModel]="newDur()" (ngModelChange)="newDur.set($event)" aria-label="Duración en días" />
                    <select class="select" [ngModel]="newPhaseId() || proj.phases[0]?.id" (ngModelChange)="newPhaseId.set($event)" aria-label="Fase">
                      @for (ph of proj.phases; track ph.id) {
                        <option [value]="ph.id">{{ ph.name }}</option>
                      }
                    </select>
                  </div>
                  <div style="display:flex; gap:0.4rem;">
                    <button type="button" class="btn btn-primary btn-sm" style="flex:1;" (click)="createTask(false)">+ Tarea</button>
                    <button type="button" class="btn btn-sm" (click)="createTask(true)">+ Hito</button>
                  </div>
                </div>
              </div>

              <div>
                <span class="eyebrow">Resumen temporal CPM</span>
                <div style="font-size:0.8rem; display:grid; gap:0.25rem; margin-top:0.35rem;">
                  <div>Inicio: <strong class="mono">{{ sched.projectStartDate }}</strong></div>
                  <div>Fin calculado: <strong class="mono">{{ sched.projectEndDate }}</strong></div>
                  @if (sched.lastOccupiedDate && sched.lastOccupiedDate !== sched.projectEndDate) {
                    <div>Último día ocupado: <strong class="mono">{{ sched.lastOccupiedDate }}</strong></div>
                  }
                  <div>Duración total: <strong class="mono">{{ sched.totalWorkingDays }} {{ unitLabel(proj.calendar) }}</strong></div>
                  <div>Modo calendario:
                    <select
                      class="select"
                      style="margin-top:0.2rem; font-size:0.78rem;"
                      [ngModel]="calendarMode(proj.calendar)"
                      (ngModelChange)="switchCalendarMode($event)"
                      aria-label="Modo de calendario"
                    >
                      <option value="working">Días laborables</option>
                      <option value="calendar">Días naturales (L–D)</option>
                    </select>
                  </div>
                  @if (sched.pertSummary.hasPertTasks) {
                    <div>Duración con medias PERT: <strong class="mono">{{ sched.pertSummary.criticalMeanDays | number:'1.0-2' }} d</strong></div>
                  }
                </div>
              </div>

              @if (sched.conflicts.length > 0) {
                <div>
                  <span class="eyebrow" style="color:var(--accent-burgundy);">Conflictos ({{ sched.conflicts.length }})</span>
                  <div style="display:grid; gap:0.35rem; margin-top:0.4rem;">
                    @for (c of sched.conflicts; track c.id) {
                      <div class="card" style="padding:0.5rem; border-left:3px solid var(--accent-burgundy); font-size:0.76rem;">
                        {{ c.message }}
                      </div>
                    }
                  </div>
                </div>
              }
            </aside>

            <!-- Central Protagonist Gantt Chart -->
            <app-gantt-chart
              [project]="proj"
              [schedule]="sched"
              [scale]="scale()"
              [zoom]="zoom()"
              [groupBy]="groupBy()"
              [showCritical]="showCritical()"
              [showBaseline]="showBaseline()"
              [showDependencies]="true"
              [selectedTaskId]="store.selectedTaskId()"
              (taskSelected)="store.selectedTaskId.set($event)"
              (taskRescheduled)="onReschedule($event)"
            />

            <!-- Right Panel: Contextual Task / CPM / PERT / Dependencies Inspector -->
            <aside class="side-panel side-panel--right" [attr.data-collapsed]="rightCollapsed()">
              @if (store.selectedTask(); as task) {
                @let ts = sched.scheduledById[task.id];
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <strong class="serif" style="font-size:1.1rem;">{{ task.code }} · Inspector</strong>
                  <button type="button" class="btn btn-sm btn-danger" (click)="deleteTask(task.id, task.title)">Eliminar</button>
                </div>

                @if (ts) {
                  <div class="card" style="padding:0.65rem; background:var(--bg-elevated); font-size:0.78rem; display:grid; gap:0.25rem;">
                    <div>Ventana CPM: <strong class="mono">{{ ts.startDate }} → {{ ts.endDate }}</strong></div>
                    <div>ES/EF: <span class="mono">{{ ts.earlyStartWork }}/{{ ts.earlyFinishWork }}</span> · LS/LF: <span class="mono">{{ ts.lateStartWork }}/{{ ts.lateFinishWork }}</span></div>
                    <div>Holgura total: <strong class="mono">{{ ts.totalFloatDays }} d</strong> · Libre: <strong class="mono">{{ ts.freeFloatDays }} d</strong></div>
                    @if (ts.isCritical) {
                      <span class="badge badge-critical">En ruta crítica</span>
                    }
                  </div>
                }

                <div class="field">
                  <label for="insp-title">Título</label>
                  <input id="insp-title" class="input" maxlength="200" [value]="draftValue(task, 'title')" (input)="stage(task.id, 'title', $event)" (change)="commit(task.id, 'title', $event)" />
                </div>

                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.45rem;">
                  <div class="field">
                    <label for="insp-duration">Duración (d)</label>
                    <input id="insp-duration" class="input mono" type="number" min="1" max="1825" step="1" [disabled]="task.isMilestone || task.pert !== null" [value]="task.durationDays" (change)="commit(task.id, 'durationDays', $event)" />
                  </div>
                  <div class="field">
                    <label for="insp-progress">Avance (%)</label>
                    <input id="insp-progress" class="input mono" type="number" min="0" max="100" [value]="task.progress" (change)="commit(task.id, 'progress', $event)" />
                  </div>
                </div>

                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.45rem;">
                  <div class="field">
                    <label for="insp-owner">Responsable</label>
                    <input id="insp-owner" class="input" maxlength="120" [value]="draftValue(task, 'ownerName')" (input)="stage(task.id, 'ownerName', $event)" (change)="commit(task.id, 'ownerName', $event)" />
                  </div>
                  <div class="field">
                    <label for="insp-status">Estado</label>
                    <select id="insp-status" class="select" [value]="task.status" (change)="commit(task.id, 'status', $event)">
                      <option value="not-started" [selected]="task.status === 'not-started'">Sin iniciar</option>
                      <option value="in-progress" [selected]="task.status === 'in-progress'">En curso</option>
                      <option value="completed" [selected]="task.status === 'completed'">Completada</option>
                      <option value="blocked" [selected]="task.status === 'blocked'">Bloqueada</option>
                    </select>
                  </div>
                </div>

                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.45rem;">
                  <div class="field">
                    <label for="insp-constraint">Inicio mínimo</label>
                    <input id="insp-constraint" class="input mono" type="date" min="1900-01-01" max="2399-12-31" [value]="task.constraintStartDate || ''" (change)="commit(task.id, 'constraintStartDate', $event)" />
                  </div>
                  <div class="field">
                    <label for="insp-deadline">Fecha límite</label>
                    <input id="insp-deadline" class="input mono" type="date" min="1900-01-01" max="2399-12-31" [value]="task.deadlineDate || ''" (change)="commit(task.id, 'deadlineDate', $event)" />
                  </div>
                </div>

                <!-- PERT 3-point editor: decimals allowed, O ≤ M ≤ P checked on apply, nothing dragged (A-27) -->
                @if (!task.isMilestone) {
                  <div class="card" style="padding:0.65rem;">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                      <strong style="font-size:0.78rem;">Estimación PERT (O / M / P)</strong>
                      <button type="button" class="btn btn-sm" (click)="togglePert(task.id, task.pert !== null, task.durationDays)">
                        {{ task.pert ? 'Quitar PERT' : 'Activar PERT' }}
                      </button>
                    </div>
                    @if (task.pert; as p) {
                      <form (submit)="$event.preventDefault(); applyPert(task.id, pertO.value, pertM.value, pertP.value)"
                            style="display:grid; grid-template-columns:repeat(3,1fr) auto; gap:0.35rem; margin-top:0.45rem;">
                        <input #pertO class="input mono" type="number" min="0.01" step="0.01" [value]="p.optimisticDays" aria-label="PERT optimista (O)" />
                        <input #pertM class="input mono" type="number" min="0.01" step="0.01" [value]="p.likelyDays" aria-label="PERT más probable (M)" />
                        <input #pertP class="input mono" type="number" min="0.01" step="0.01" [value]="p.pessimisticDays" aria-label="PERT pesimista (P)" />
                        <button type="submit" class="btn btn-sm">Aplicar</button>
                      </form>
                    }
                  </div>
                }

                <!-- Dependencies editor -->
                <div class="card" style="padding:0.65rem;">
                  <strong style="font-size:0.78rem;">Dependencias entrantes</strong>
                  <div style="display:grid; gap:0.3rem; margin:0.4rem 0;">
                    @for (dep of incomingDeps(); track dep.id) {
                      <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.76rem;">
                        <span>{{ codeOf(dep.predecessorId) }} ({{ dep.type }}{{ dep.lagDays ? (dep.lagDays > 0 ? '+' + dep.lagDays : dep.lagDays) : '' }})</span>
                        <button type="button" class="btn btn-sm btn-danger" [attr.aria-label]="'Quitar vínculo con ' + codeOf(dep.predecessorId)" (click)="store.removeDependency(dep.id)">×</button>
                      </div>
                    }
                  </div>
                  <div style="display:grid; grid-template-columns:1fr 70px 58px; gap:0.3rem;">
                    <select class="select" [ngModel]="depPredId()" (ngModelChange)="depPredId.set($event)" aria-label="Predecesora">
                      <option value="">Predecesora...</option>
                      @for (cand of proj.tasks; track cand.id) {
                        @if (cand.id !== task.id) {
                          <option [value]="cand.id">{{ cand.code }} · {{ cand.title }}</option>
                        }
                      }
                    </select>
                    <select class="select" [ngModel]="depType()" (ngModelChange)="depType.set($event)" aria-label="Tipo">
                      <option value="FS">FS</option>
                      <option value="SS">SS</option>
                      <option value="FF">FF</option>
                      <option value="SF">SF</option>
                    </select>
                    <input class="input mono" type="number" step="1" min="-3650" max="3650" [ngModel]="depLag()" (ngModelChange)="depLag.set(+$event)" aria-label="Adelanto o retraso en días" />
                  </div>
                  <button type="button" class="btn btn-sm" style="margin-top:0.4rem; width:100%;" (click)="addDep(task.id)">+ Añadir enlace</button>
                </div>
              } @else {
                <p style="font-size:0.84rem; color:var(--ink-secondary); margin:0;">
                  Haz clic en cualquier barra del cronograma para editar fechas, dependencias, estimaciones PERT o progreso. También puedes arrastrar las barras horizontalmente para replanificar.
                </p>
              }
            </aside>
          </div>
        </div>
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class GanttPage implements OnInit, OnDestroy {
  readonly store = inject(WorkspaceStore);

  /**
   * Text typed in the inspector but not yet confirmed (title, responsible). While it exists the save pill
   * says "Cambios pendientes", it is saved after a short pause, before switching project and before
   * closing; the field keeps showing what was typed even if a slower save of an older value finishes.
   */
  private textDrafts = new Map<string, { projectId: string; taskId: string; field: 'title' | 'ownerName'; input: HTMLInputElement }>();
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  private unregisterEditor: (() => void) | null = null;
  private stateBeforeDraft: SaveState | null = null;

  ngOnInit(): void {
    const page = this;
    this.unregisterEditor = this.store.registerPendingEditor({
      get projectId() { return [...page.textDrafts.values()][0]?.projectId ?? ''; },
      hasPending: () => this.textDrafts.size > 0,
      flush: () => this.flushTextDrafts(),
    });
  }

  ngOnDestroy(): void {
    if (this.draftTimer) clearTimeout(this.draftTimer);
    void this.flushTextDrafts();
    this.unregisterEditor?.();
  }

  draftValue(task: TaskItem, field: 'title' | 'ownerName'): string {
    return this.textDrafts.get(`${task.id}:${field}`)?.input.value ?? task[field];
  }

  stage(taskId: string, field: 'title' | 'ownerName', event: Event): void {
    const projectId = this.store.activeProjectId();
    if (!this.textDrafts.size) this.stateBeforeDraft = this.store.saveState();
    this.textDrafts.set(`${taskId}:${field}`, { projectId, taskId, field, input: event.target as HTMLInputElement });
    this.store.setSaveState(projectId, 'dirty');
    if (this.draftTimer) clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => void this.flushTextDrafts(), 900);
  }

  /** Saves every staged text; an empty title stays pending (it is refused only when the field is confirmed). */
  async flushTextDrafts(): Promise<boolean> {
    if (this.draftTimer) { clearTimeout(this.draftTimer); this.draftTimer = null; }
    let ok = true;
    for (const [key, draft] of [...this.textDrafts]) {
      if (draft.projectId !== this.store.activeProjectId()) { ok = false; continue; }
      const value = draft.input.value;
      if (draft.field === 'title' && value.trim() === '') { ok = false; continue; }
      const outcome = await this.store.updateTask(draft.taskId, { [draft.field]: value });
      if (this.textDrafts.get(key) === draft && draft.input.value === value) this.textDrafts.delete(key);
      if (outcome !== true) ok = false;
    }
    if (this.textDrafts.size && !this.draftTimer) this.draftTimer = setTimeout(() => void this.flushTextDrafts(), 900);
    return ok;
  }

  readonly Math = Math;

  readonly scale = signal<TimeScale>('day');
  readonly zoom = signal(1);
  readonly groupBy = signal<GroupByMode>('phase');
  readonly showCritical = signal(true);
  readonly showBaseline = signal(true);
  readonly leftCollapsed = signal(typeof window !== 'undefined' && window.innerWidth < 1120);
  readonly rightCollapsed = signal(typeof window !== 'undefined' && window.innerWidth < 1120);

  readonly newTitle = signal('');
  readonly newDur = signal(4);
  readonly newPhaseId = signal('');
  readonly depPredId = signal('');
  readonly depType = signal<DependencyType>('FS');
  readonly depLag = signal(0);

  readonly incomingDeps = computed(() => {
    const proj = this.store.activeProject();
    const tid = this.store.selectedTaskId();
    if (!proj || !tid) return [];
    return proj.dependencies.filter((d) => d.successorId === tid);
  });

  async createTask(isMilestone: boolean): Promise<void> {
    const title = this.newTitle().trim() || (isMilestone ? 'Nuevo hito' : 'Nueva tarea');
    await this.store.addTask({
      title,
      durationDays: isMilestone ? 0 : Math.max(1, this.newDur()),
      phaseId: this.newPhaseId() || this.store.activeProject()?.phases[0]?.id,
      isMilestone,
    });
    this.newTitle.set('');
  }

  onReschedule(ev: { taskId: string; newStartDate?: string; newDurationDays?: number }): void {
    void this.store.rescheduleTaskDates(ev.taskId, ev);
  }

  togglePert(taskId: string, active: boolean, currentDur: number): void {
    const d = Math.max(1, currentDur);
    void this.store.updateTask(
      taskId,
      {
        pert: active
          ? null
          : { optimisticDays: Math.max(1, d - 1), likelyDays: d, pessimisticDays: d + 3 },
      },
      'Configuración PERT',
    );
  }

  /** Applies the three estimates together; invalid values are reported and nothing is adjusted. */
  applyPert(taskId: string, oText: string, mText: string, pText: string): void {
    const [o, m, p] = [oText, mText, pText].map((value) => Number(String(value).replace(',', '.')));
    if (![o, m, p].every(Number.isFinite) || !(o! > 0) || o! > m! || m! > p! || p! > 1825) {
      this.store.notify('La estimación PERT debe cumplir 0 < O ≤ M ≤ P ≤ 1825. No se ha cambiado nada.', 'error');
      return;
    }
    void this.store.updateTask(taskId, { pert: { optimisticDays: o!, likelyDays: m!, pessimisticDays: p! } }, 'Ajuste PERT');
  }

  codeOf(taskId: string): string {
    return this.store.activeProject()?.tasks.find((task) => task.id === taskId)?.code ?? taskId;
  }

  /**
   * Inspector fields are applied when confirmed (change/Enter). An invalid value (5-digit year, out of
   * range…) is refused by the store before touching the project, and the field shows the stored value again.
   */
  async commit(taskId: string, field: 'title' | 'durationDays' | 'progress' | 'ownerName' | 'status' | 'constraintStartDate' | 'deadlineDate', event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | HTMLSelectElement;
    const task = this.store.activeProject()?.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const raw = input.value;
    if (field === 'title' || field === 'ownerName') {
      this.textDrafts.delete(`${taskId}:${field}`);
      if (raw === task[field]) return; // already saved by the pause-triggered save
    }
    let patch: Partial<TaskItem>;
    if (field === 'durationDays' || field === 'progress') {
      const value = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(value)) { input.value = String(task[field]); return; }
      patch = { [field]: value };
    } else if (field === 'constraintStartDate' || field === 'deadlineDate') {
      patch = { [field]: raw || null };
    } else patch = { [field]: raw } as Partial<TaskItem>;
    if (field === 'status' && raw === 'completed' && task.progress < 100) {
      if (!window.confirm('Marcar como completada fija el avance en 100 %. ¿Confirmar?')) { input.value = task.status; return; }
      patch = { status: 'completed', progress: 100 };
    }
    let outcome = await this.store.updateTask(taskId, patch);
    if (outcome === 'progress-below-100') {
      const answer = window.prompt('La tarea estaba completada. Indique su avance actual (0–99 %):', '');
      const progress = answer === null ? NaN : Number(answer.replace(',', '.'));
      outcome = Number.isFinite(progress) && progress >= 0 && progress < 100 ? await this.store.updateTask(taskId, { ...patch, progress }) : false;
    }
    if (outcome !== true) {
      const current = this.store.activeProject()?.tasks.find((t) => t.id === taskId) ?? task;
      const stored = current[field];
      input.value = stored === null || stored === undefined ? '' : String(stored);
      // A refused text leaves nothing pending: the pill goes back to what it said before typing.
      if (!this.textDrafts.size && this.store.saveState() === 'dirty' && this.stateBeforeDraft) {
        this.store.setSaveState(this.store.activeProjectId(), this.stateBeforeDraft);
      }
    }
  }

  async deleteTask(taskId: string, title: string): Promise<void> {
    if (!window.confirm(`¿Eliminar "${title}" y sus subtareas? Puede deshacerlo con Ctrl+Z.`)) return;
    await this.store.deleteTask(taskId);
  }

  async addDep(succId: string): Promise<void> {
    const pred = this.depPredId();
    if (!pred) return;
    if (await this.store.addDependency(pred, succId, this.depType(), this.depLag())) this.depPredId.set('');
  }

  unitLabel(cal: WorkCalendar): string {
    return getDayUnitLabel(cal);
  }

  calendarMode(cal: WorkCalendar): 'working' | 'calendar' {
    return getCalendarDayMode(cal);
  }

  switchCalendarMode(mode: 'working' | 'calendar'): void {
    const proj = this.store.activeProject();
    if (!proj) return;
    const nextCal: WorkCalendar =
      mode === 'calendar'
        ? { ...proj.calendar, dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6] }
        : {
            ...proj.calendar,
            dayMode: 'working',
            workingDays:
              proj.calendar.workingDays.length === 7 ? [1, 2, 3, 4, 5] : proj.calendar.workingDays,
          };
    void this.store.updateActiveCalendar(nextCal);
  }

  async exportGantt(format: DiagramExportFormat): Promise<void> {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return;
    const svg = renderGanttSvg(proj, sched, {
      showBaseline: this.showBaseline(),
      showCritical: this.showCritical(),
      scale: this.scale(),
    });
    const result = await this.store.attempt('No se pudo exportar el Gantt', () => exportDiagram(svg, format, `chronos-gantt-${proj.code.toLowerCase()}`, {
      projectName: proj.name,
      diagramTitle: 'Cronograma Gantt y Ruta Crítica (CPM)',
      subtitle: `${sched.projectStartDate} -> ${sched.projectEndDate} (${sched.totalWorkingDays} ${getDayUnitLabel(proj.calendar)})`,
      footerNote: 'Generado localmente con Chronos. Estimaciones conceptuales no garantizadas.',
    }));
    if (result) this.store.notify(result.kind === 'zip'
      ? `El diagrama ocupa ${result.pages} imágenes: se ha descargado un ZIP (${result.filename}).`
      : `Gantt exportado: ${result.filename}${result.pages > 1 ? ` (${result.pages} páginas)` : ''}.`);
  }
}
