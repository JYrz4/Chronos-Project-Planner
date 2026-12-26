import { CommonModule } from '@angular/common';
import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { getDayUnitLabel } from '../../../engine/calendar.js';
import { isDemoProject, PROJECT_TEMPLATES } from '../../../engine/demoData.js';
import { localToday } from '../../../engine/editing.js';
import { scheduleProject } from '../../../engine/scheduler.js';
import type { ChronosProject, WorkCalendar } from '../../../engine/types.js';
import { WorkspaceStore } from '../services/workspace.store';

interface CardSummary { start: string; end: string; days: number; unit: string; error: string | null }
// Dates only (no PERT simulation), memoised per stored project object: opening Espacios stays cheap (A-49).
const summaryCache = new WeakMap<ChronosProject, CardSummary>();
function summarize(project: ChronosProject): CardSummary {
  let cached = summaryCache.get(project);
  if (!cached) {
    try {
      const s = scheduleProject(project, { skipPert: true });
      cached = { start: s.projectStartDate, end: s.projectEndDate, days: s.totalWorkingDays, unit: getDayUnitLabel(project.calendar, true), error: null };
    } catch (error) {
      cached = { start: '', end: '', days: 0, unit: '', error: error instanceof Error ? error.message : 'no calculable' };
    }
    summaryCache.set(project, cached);
  }
  return cached;
}

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  template: `
    <div class="container page-shell">
      <header class="card chronos-home">
        <div>
          <h1 class="page-title">Tus proyectos</h1>
          <p>Organiza tareas, responsabilidades y fechas en un espacio de trabajo local.</p>
        </div>
        <div class="home-actions">
          <a class="btn btn-primary" routerLink="/plan" [queryParams]="{ nuevo: 1 }">Nuevo plan por horas</a>
          <button type="button" class="btn" (click)="goToNewTable('professional')">Nuevo proyecto</button>
          <a class="btn" routerLink="/importar">Importar documentos</a>
          <a class="btn" routerLink="/cartera">Cartera</a>
          <button type="button" class="btn" (click)="focusProjects(projectList)">Abrir mis proyectos</button>
          <button type="button" class="btn" (click)="goToNewTable('simulation')">Simular proyecto</button>
        </div>
        <details class="home-more">
          <summary>Más formas de empezar</summary>
          <div class="home-actions">
            <a class="btn btn-sm" routerLink="/gestion" [queryParams]="{ nuevoEscenario: 1 }">Nuevo escenario laboral</a>
            @if (store.projects().length) {
              <button type="button" class="btn btn-sm" (click)="goToNewTable('academic')">Nuevo ejercicio académico</button>
            }
            <button type="button" class="btn btn-sm" (click)="showQuickGantt.set(!showQuickGantt())">Gantt rápido</button>
            <button type="button" class="btn btn-sm" (click)="scrollToTemplatesFn()">Plantillas</button>
            <button id="workspaces-load-demos-btn" type="button" class="btn btn-sm" (click)="store.loadOptionalDemos()">Cargar ejemplos</button>
          @if (store.hasDemoProjects()) {
            <button id="workspaces-remove-demos-btn" type="button" class="btn btn-burgundy" (click)="confirmRemoveDemosOpen.set(true)">
              Retirar ejemplos ({{ store.demoProjects().length }})
            </button>
          }
          </div>
        </details>
        @if (!store.loading() && !store.projects().length) {
          <button type="button" class="btn btn-sm home-class" (click)="goToNewTable('academic')">Abrir tabla vacía →</button>
        }
      </header>

      @if (recent().length || upcoming().length) {
        <div class="home-overview">
          @if (recent().length) {
            <section aria-labelledby="recent-heading">
              <h2 id="recent-heading">Proyectos recientes</h2>
              <ul>
                @for (project of recent(); track project.id) {
                  <li><button type="button" class="btn btn-sm" (click)="openProject(project.id, '/gantt')">{{ project.name }}</button></li>
                }
              </ul>
            </section>
          }
          @if (upcoming().length) {
            <section aria-labelledby="upcoming-heading">
              <h2 id="upcoming-heading">Próximas tareas</h2>
              <p>Proyecto activo · próximos 14 días</p>
              <ul>
                @for (task of upcoming(); track task.id) {
                  <li><time [attr.datetime]="task.date">{{ task.date }}</time> · {{ task.title }}</li>
                }
              </ul>
            </section>
          }
        </div>
      }

      <!-- 3-Step Quick Simple Gantt Creator -->
      @if (showQuickGantt()) {
        <section class="card" style="margin-bottom:1.5rem; border-left:4px solid var(--accent-copper);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem;">
            <div>
              <span class="eyebrow">Sin configuración compleja</span>
              <h2 class="serif" style="margin:0; font-size:1.35rem;">Crear diagrama de Gantt sencillo en 3 pasos</h2>
            </div>
            <button type="button" class="btn btn-sm" (click)="showQuickGantt.set(false)">Cerrar</button>
          </div>
          <div class="grid-3" style="margin-bottom:0.85rem;">
            <div class="field">
              <label for="quick-name">1. Nombre del proyecto o entrega</label>
              <input id="quick-name" class="input" [ngModel]="quickName()" (ngModelChange)="quickName.set($event)" placeholder="Ej. Memoria Práctica Redes" />
            </div>
            <div class="field">
              <label for="quick-start">2. Fecha de inicio</label>
              <input id="quick-start" class="input mono" type="date" min="1900-01-01" max="2399-12-31" [ngModel]="quickStart()" (ngModelChange)="quickStart.set($event)" />
            </div>
            <div class="field">
              <label for="quick-mode">Tipo de días</label>
              <select id="quick-mode" class="select" [ngModel]="quickDayMode()" (ngModelChange)="quickDayMode.set($event)">
                <option value="working">Días laborables (L–V)</option>
                <option value="calendar">Días naturales (L–D)</option>
              </select>
            </div>
          </div>
          <span class="eyebrow">3. Lista de tareas y duración ({{ quickDayMode() === 'calendar' ? 'días naturales' : 'días laborables' }})</span>
          <div style="display:grid; gap:0.45rem; margin:0.5rem 0 0.85rem;">
            @for (row of quickRows(); track $index) {
              <div style="display:grid; grid-template-columns:1fr 90px 140px 120px auto; gap:0.45rem; align-items:center;">
                <input class="input" [(ngModel)]="row.title" placeholder="Nombre de tarea" [attr.aria-label]="'Tarea ' + ($index + 1)" />
                <input class="input mono" type="number" min="1" [(ngModel)]="row.durationDays" [attr.aria-label]="'Días de la tarea ' + ($index + 1)" />
                <input class="input" [(ngModel)]="row.ownerName" placeholder="Responsable" [attr.aria-label]="'Responsable de la tarea ' + ($index + 1)" />
                <label style="font-size:0.76rem; display:flex; align-items:center; gap:0.3rem;">
                  <input type="checkbox" [(ngModel)]="row.sequential" /> Encadenada
                </label>
                <button type="button" class="btn btn-sm btn-danger" (click)="removeQuickRow($index)" [attr.aria-label]="'Quitar la tarea ' + ($index + 1)">×</button>
              </div>
            }
          </div>
          <div style="display:flex; gap:0.6rem; flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" (click)="addQuickRow()">+ Añadir fila</button>
            <button type="button" class="btn btn-primary" (click)="submitQuickGantt()">Generar Gantt ahora</button>
          </div>
        </section>
      }

      <!-- Active & Archived Projects -->
      <h2 id="mis-proyectos" #projectList tabindex="-1" class="workspace-list-heading">Mis proyectos</h2>
      @if (!store.projects().length && !store.loading()) { <p>Aún no hay proyectos guardados.</p> }
      @if (store.projects().length > 0) {
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem; flex-wrap:wrap; gap:0.5rem;">
          <span>{{ filteredProjects().length }} proyectos</span>
          <label style="font-size:0.82rem; display:flex; align-items:center; gap:0.4rem;">
            <input type="checkbox" [ngModel]="showArchived()" (ngModelChange)="showArchived.set($event)" />
            Mostrar proyectos archivados
          </label>
        </div>

        <div class="grid-3" style="margin-bottom:2rem;">
          @for (p of filteredProjects(); track p.id) {
            @let s = scheduleSummary(p.id);
            <article class="card" [style.border-color]="p.id === store.activeProjectId() ? 'var(--accent-copper)' : ''">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem; flex-wrap:wrap;">
                <span class="eyebrow">{{ p.code }} · {{ categoryLabels[p.category] }}</span>
                <div style="display:flex; gap:0.3rem;">
                  @if (isDemo(p)) {
                    <span class="badge" style="border-color:var(--accent-copper); color:var(--accent-copper);">Ejemplo</span>
                  }
                  <span class="badge">{{ p.status }}</span>
                </div>
              </div>
              <h3 class="serif" style="margin:0.35rem 0; font-size:1.25rem;">{{ p.name }}</h3>
              <p style="font-size:0.83rem; color:var(--ink-secondary); margin:0 0 0.65rem;">{{ p.objective }}</p>
              <div class="mono" style="font-size:0.75rem; color:var(--ink-muted); margin-bottom:0.8rem;">
                @if (p.professionalPlan; as plan) {
                  {{ plan.tasks.length }} tareas · {{ plan.timeZone }} · Plan por minutos
                } @else if (s.error) {
                  {{ p.tasks.length }} tareas · cronograma no calculable: {{ s.error }}
                } @else {
                  {{ p.tasks.length }} tareas · {{ s.start }} → {{ s.end }} ({{ s.days }} {{ s.unit }})
                }
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:0.4rem;">
                @if (p.professionalPlan) {
                  <button type="button" class="btn btn-primary btn-sm" (click)="openProject(p.id, '/plan')">Abrir plan por horas</button>
                } @else {
                <button type="button" class="btn btn-primary btn-sm" (click)="openProject(p.id, '/gantt')">Abrir Gantt</button>
                <button type="button" class="btn btn-sm" (click)="openProject(p.id, '/table')">Tabla</button>
                <button type="button" class="btn btn-sm" (click)="openProject(p.id, '/network')">PERT/EDT</button>
                <button type="button" class="btn btn-sm" (click)="openProject(p.id, '/plan')">Previsualizar conversión</button>
                }
                <button type="button" class="btn btn-sm" (click)="toggleArchive(p.id)">
                  {{ p.status === 'archived' ? 'Desarchivar' : 'Archivar' }}
                </button>
                <button type="button" class="btn btn-sm btn-danger" (click)="moveToTrash(p.id, p.name)">Papelera</button>
              </div>
            </article>
          }
        </div>
      }

      <!-- Trash Bin with Recovery -->
      <section class="card" style="margin-bottom:2rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.65rem;">
          <div>
            <span class="eyebrow">Protección frente a borrados accidentales</span>
            <h2 class="serif" style="margin:0.15rem 0 0; font-size:1.3rem;">Papelera de proyectos eliminados ({{ store.trashItems().length }})</h2>
          </div>
          <div style="display:flex; gap:0.45rem;">
            <button type="button" class="btn btn-sm" (click)="goToBackups()">Copias de seguridad →</button>
            @if (store.trashItems().length > 0) {
              <button type="button" class="btn btn-sm btn-danger" (click)="confirmEmptyTrash()">Vaciar papelera</button>
            }
          </div>
        </div>

        @if (store.trashItems().length === 0) {
          <p style="font-size:0.84rem; color:var(--ink-muted); margin:0;">
            La papelera está vacía. Si envías un proyecto aquí o retiras ejemplos, podrás recuperarlos en cualquier momento.
          </p>
        } @else {
          <div style="overflow-x:auto;">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Código</th>
                  <th>Proyecto</th>
                  <th>Tareas</th>
                  <th>Eliminado</th>
                  <th>Motivo</th>
                  <th>Acciones</th>
                </tr>
              </thead>
              <tbody>
                @for (item of store.trashItems(); track item.trashId) {
                  <tr>
                    <td class="mono">{{ item.code }}</td>
                    <td><strong>{{ item.name }}</strong>@if (item.damaged) { <span class="badge badge-warning">dañado</span> }</td>
                    <td class="mono">{{ item.taskCount }}</td>
                    <td class="mono" style="font-size:0.76rem;">{{ item.deletedAt.slice(0, 16).replace('T', ' ') }}</td>
                    <td><span class="badge">{{ item.reason === 'demo-removed' ? 'Ejemplo retirado' : 'Eliminado' }}</span></td>
                    <td>
                      <div style="display:flex; gap:0.35rem;">
                        <button type="button" class="btn btn-sm btn-primary" (click)="restore(item.trashId)">Recuperar</button>
                        <button type="button" class="btn btn-sm btn-danger" (click)="purge(item)" [attr.aria-label]="'Eliminar definitivamente ' + item.name">Eliminar def.</button>
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </section>

      <!-- Reusable Academic & Professional Templates -->
      <div id="plantillas">
        <span class="eyebrow">Punto de partida reutilizable</span>
        <h2 class="serif" style="margin:0.15rem 0 0.85rem; font-size:1.45rem;">Plantillas académicas y profesionales</h2>
        <div class="grid-3">
          @for (tpl of templates; track tpl.id) {
            <article class="card">
              <span class="eyebrow">{{ tpl.category === 'academic' ? 'Uso académico' : 'Uso profesional' }}</span>
              <h3 class="serif" style="margin:0.3rem 0 0.25rem; font-size:1.2rem;">{{ tpl.name }}</h3>
              <p style="font-size:0.78rem; color:var(--accent-copper); margin:0 0 0.45rem; font-weight:500;">{{ tpl.subtitle }}</p>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.85rem;">{{ tpl.description }}</p>
              <button type="button" class="btn btn-sm btn-primary" (click)="createFromTemplate(tpl.id)">Usar plantilla</button>
            </article>
          }
        </div>
      </div>
    </div>

    <!-- Safe Confirmation Modal for Removing Demos -->
    @if (confirmRemoveDemosOpen()) {
      <div class="modal-backdrop" (click)="confirmRemoveDemosOpen.set(false)">
        <div class="modal-card" (click)="$event.stopPropagation()" (keydown.escape)="confirmRemoveDemosOpen.set(false)" role="dialog" aria-modal="true" aria-label="Confirmar retirada de ejemplos">
          <h2 class="serif" style="margin:0 0 0.5rem; font-size:1.3rem;">¿Retirar los proyectos de ejemplo?</h2>
          <p style="font-size:0.86rem; color:var(--ink-secondary); margin:0 0 0.65rem;">
            Se retirarán <strong>{{ store.demoProjects().length }}</strong> proyectos de ejemplo (con respaldo previo automático y copia en la papelera):
          </p>
          <ul style="font-size:0.82rem; margin:0 0 0.85rem; padding-left:1.2rem;">
            @for (d of store.demoProjects(); track d.id) {
              <li>{{ d.code }} — {{ d.name }}</li>
            }
          </ul>
          <p style="font-size:0.83rem; color:var(--success); margin:0 0 1rem;">
            <strong>Tus proyectos reales no se tocarán ni se eliminarán</strong>, y los ejemplos no volverán a cargarse solos al reiniciar.
          </p>
          <div style="display:flex; justify-content:flex-end; gap:0.5rem;">
            <button type="button" class="btn btn-sm" autofocus (click)="confirmRemoveDemosOpen.set(false)">Cancelar</button>
            <button id="confirm-remove-demos-btn" type="button" class="btn btn-sm btn-burgundy" (click)="confirmRemoveDemos()">Sí, retirar ejemplos</button>
          </div>
        </div>
      </div>
    }
  `,
  styles: `
    .chronos-home { padding: clamp(1.2rem, 3vw, 2.4rem); display: grid; gap: 1rem; border-inline-start: 4px solid var(--accent-copper); }
    .chronos-home p { margin: .45rem 0 0; color: var(--ink-secondary); }
    .home-actions { display: flex; flex-wrap: wrap; gap: .55rem; }
    .home-more summary { cursor: pointer; margin-bottom: .45rem; }
    .home-class { justify-self: start; }
    .home-overview { display: flex; flex-wrap: wrap; gap: 1rem 2rem; margin-block: 1.4rem; }
    .home-overview section { flex: 1 1 19rem; }
    .home-overview h2, .workspace-list-heading { font-size: 1.25rem; }
    .home-overview ul { display: grid; gap: .4rem; padding-inline-start: 1.3rem; }
    .workspace-list-heading { scroll-margin-block-start: 8rem; }
  `,
})
export class WorkspacesPage implements OnInit {
  readonly store = inject(WorkspaceStore);
  private router = inject(Router);
  private route = inject(ActivatedRoute);

  readonly templates = PROJECT_TEMPLATES;
  readonly showArchived = signal(false);
  readonly showQuickGantt = signal(false);
  readonly confirmRemoveDemosOpen = signal(false);
  readonly categoryLabels = { academic: 'Académico', professional: 'Profesional', 'quick-gantt': 'Gantt rápido', simulation: 'Simulación' };

  readonly quickName = signal('');
  readonly quickStart = signal(localToday());
  readonly quickDayMode = signal<'working' | 'calendar'>('working');
  readonly quickRows = signal([
    { title: '', durationDays: 1, ownerName: '', sequential: false },
  ]);

  readonly scrollToTemplatesFn = () => {
    document.getElementById('plantillas')?.scrollIntoView({ behavior: 'smooth' });
  };

  readonly filteredProjects = computed(() =>
    this.store
      .projects()
      .filter((p) => this.showArchived() || p.status !== 'archived'),
  );
  readonly recent = computed(() => this.store.projects().filter((project) => project.status !== 'archived')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4));

  readonly upcoming = computed(() => {
    const project = this.store.activeProject();
    if (!project || project.status === 'archived' || project.category === 'simulation') return [];
    const today = localToday();
    const cutoff = new Date(Date.parse(today) + 14 * 86_400_000).toISOString().slice(0, 10);
    const schedule = this.store.schedule();
    return project.tasks.filter((task) => task.progress < 100)
      .map((task) => ({ id: task.id, title: task.title, date: task.deadlineDate ?? schedule?.scheduledById[task.id]?.endDate }))
      .filter((task): task is { id: string; title: string; date: string } => Boolean(task.date && task.date >= today && task.date <= cutoff))
      .sort((a, b) => a.date.localeCompare(b.date)).slice(0, 5);
  });

  ngOnInit(): void {
    this.route.queryParamMap.subscribe((params) => {
      if (params.get('quick') === '1') {
        this.showQuickGantt.set(true);
      }
    });
  }

  isDemo(p: { id: string; isDemo?: boolean }): boolean {
    return isDemoProject(p);
  }

  scheduleSummary(projId: string): CardSummary {
    const p = this.store.projects().find((x) => x.id === projId);
    return p ? summarize(p) : { start: '', end: '', days: 0, unit: '', error: null };
  }

  async moveToTrash(id: string, name: string): Promise<void> {
    if (!window.confirm(`¿Enviar "${name}" a la papelera? Podrá recuperarlo desde la papelera.`)) return;
    await this.store.attempt('No se pudo enviar a la papelera', () => this.store.deleteProject(id));
  }

  async restore(trashId: string): Promise<void> {
    await this.store.attempt('No se pudo recuperar el proyecto', () => this.store.restoreFromTrash(trashId));
  }

  /** Permanent deletion always asks first and says what is lost (A-29). */
  async purge(item: { trashId: string; name: string; taskCount: number }): Promise<void> {
    if (!window.confirm(`¿Eliminar definitivamente "${item.name}" (${item.taskCount} tareas) de la papelera?

` +
      'Esta acción no se puede deshacer desde la aplicación; solo una copia de seguridad anterior lo conservaría.')) return;
    await this.store.attempt('No se pudo eliminar', () => this.store.purgeTrashItem(item.trashId));
  }

  goToNewTable(category: 'professional' | 'simulation' | 'academic'): void {
    void this.router.navigate(['/table'], { queryParams: { new: '1', category } });
  }

  focusProjects(heading: HTMLElement): void {
    heading.focus({ preventScroll: true });
    heading.scrollIntoView();
  }

  goToBackups(): void {
    void this.router.navigate(['/reports'], { fragment: 'backups' });
  }

  async openProject(id: string, route: string): Promise<void> {
    if (await this.store.requestProjectSwitch(id)) {
      void this.router.navigateByUrl(this.store.activeProject()?.professionalPlan ? '/plan' : route);
    }
  }

  async createFromTemplate(templateId: string): Promise<void> {
    const start = window.prompt('Fecha de inicio de la plantilla (AAAA-MM-DD):', localToday());
    if (start === null) return;
    await this.store.attempt('No se pudo crear desde la plantilla', () => this.store.createFromTemplate(templateId, undefined, start.trim() || undefined));
    void this.router.navigateByUrl('/gantt');
  }

  addQuickRow(): void {
    this.quickRows.update((rows) => [
      ...rows,
      { title: `Nueva actividad ${rows.length + 1}`, durationDays: 3, ownerName: 'Equipo', sequential: true },
    ]);
  }

  removeQuickRow(idx: number): void {
    this.quickRows.update((rows) => (rows.length > 1 ? rows.filter((_, i) => i !== idx) : rows));
  }

  async submitQuickGantt(): Promise<void> {
    const cal: WorkCalendar =
      this.quickDayMode() === 'calendar'
        ? { dayMode: 'calendar', workingDays: [0, 1, 2, 3, 4, 5, 6], holidays: [], hoursPerDay: 8 }
        : { dayMode: 'working', workingDays: [1, 2, 3, 4, 5], holidays: [], hoursPerDay: 8 };
    const created = await this.store.attempt('No se pudo crear el Gantt rápido',
      () => this.store.createQuickGantt(this.quickName(), this.quickStart(), this.quickRows(), cal));
    if (!created) return;
    this.showQuickGantt.set(false);
    void this.router.navigateByUrl('/gantt');
  }

  async toggleArchive(id: string): Promise<void> {
    const p = this.store.projects().find((x) => x.id === id);
    if (!p) return;
    const next = structuredClone(p);
    next.status = next.status === 'archived' ? 'active' : 'archived';
    await this.store.commitProjectUpdate(next, false);
  }

  async confirmRemoveDemos(): Promise<void> {
    this.confirmRemoveDemosOpen.set(false);
    await this.store.removeDemoProjects();
  }

  confirmEmptyTrash(): void {
    if (confirm(`¿Vaciar definitivamente la papelera (${this.store.trashItems().length} proyectos)? No se puede deshacer desde la aplicación.`)) {
      void this.store.attempt('No se pudo vaciar la papelera', () => this.store.emptyTrash());
    }
  }

}
