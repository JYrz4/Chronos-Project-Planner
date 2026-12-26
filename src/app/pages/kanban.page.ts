import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { KanbanColumnId, TaskItem } from '../../../engine/types.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { WorkspaceStore } from '../services/workspace.store';

const COLUMNS: Array<{ id: KanbanColumnId; label: string }> = [
  { id: 'backlog', label: 'Por definir' },
  { id: 'todo', label: 'Pendiente' },
  { id: 'in-progress', label: 'En curso' },
  { id: 'review', label: 'Revisión / Bloqueo' },
  { id: 'done', label: 'Completado' },
];

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.schedule(); as sched) {
        <div class="container page-shell">
          <div class="page-header">
            <div>
              <span class="eyebrow">Sincronizado en tiempo real con Gantt, PERT y seguimiento</span>
              <h1 class="page-title">Tablero Kanban</h1>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:0.5rem; align-items:center;">
              <select class="select" style="width:auto;" [ngModel]="phaseFilter()" (ngModelChange)="phaseFilter.set($event)" aria-label="Filtrar por fase">
                <option value="all">Todas las fases</option>
                @for (ph of proj.phases; track ph.id) {
                  <option [value]="ph.id">{{ ph.name }}</option>
                }
              </select>
              <input class="input" style="width:200px;" [ngModel]="newCardTitle()" (ngModelChange)="newCardTitle.set($event)" placeholder="Nueva tarjeta rápida..." aria-label="Título de la nueva tarjeta" />
              <button type="button" class="btn btn-primary btn-sm" (click)="addQuickCard()">+ Añadir</button>
            </div>
          </div>

          <div class="kanban-board">
            @for (col of columns; track col.id; let colIdx = $index) {
              <section
                class="kanban-col"
                (dragover)="$event.preventDefault()"
                (drop)="onDropCard(col.id)"
                [attr.aria-label]="'Columna ' + col.label"
              >
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <strong style="font-size:0.86rem;">{{ col.label }}</strong>
                  <span class="badge">{{ tasksInColumn(col.id).length }}</span>
                </div>

                @for (t of tasksInColumn(col.id); track t.id) {
                  @let ts = sched.scheduledById[t.id];
                  <article
                    class="kanban-card"
                    [class.critical]="ts?.isCritical && !ts?.isSummary"
                    draggable="true"
                    (dragstart)="draggingTaskId = t.id"
                  >
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:0.35rem;">
                      <span class="mono" style="font-size:0.72rem; color:var(--ink-muted);">{{ t.code }}</span>
                      <div style="display:flex; gap:0.25rem;">
                        @if (ts?.isCritical && !ts?.isSummary) {
                          <span class="badge badge-critical" style="font-size:0.65rem;">CRÍT</span>
                        }
                        @if (t.academicType !== 'general') {
                          <span class="badge" style="font-size:0.65rem;">{{ t.academicType }}</span>
                        }
                      </div>
                    </div>
                    <strong style="font-size:0.86rem; line-height:1.25;">{{ t.title }}</strong>
                    <div style="font-size:0.75rem; color:var(--ink-secondary);">
                      {{ t.ownerName }} ({{ t.responsibilityRole }}) · <span class="mono">{{ ts?.endDate }}</span>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:0.3rem; margin-top:0.2rem;">
                      <span class="mono" style="font-size:0.74rem;">{{ t.progress }}%</span>
                      <div style="display:flex; gap:0.25rem;">
                        <button type="button" class="btn btn-sm" [disabled]="colIdx === 0" (click)="moveStep(t, -1)" aria-label="Mover a columna anterior">←</button>
                        <button type="button" class="btn btn-sm" [disabled]="colIdx === columns.length - 1" (click)="moveStep(t, 1)" aria-label="Mover a columna siguiente">→</button>
                      </div>
                    </div>
                  </article>
                }
              </section>
            }
          </div>
        </div>
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class KanbanPage {
  readonly store = inject(WorkspaceStore);
  readonly columns = COLUMNS;
  readonly phaseFilter = signal<string>('all');
  readonly newCardTitle = signal('');
  draggingTaskId: string | null = null;

  private readonly filteredTasks = computed(() => {
    const proj = this.store.activeProject();
    if (!proj) return [];
    const pf = this.phaseFilter();
    const parents = new Set(proj.tasks.map((t) => t.parentId).filter(Boolean));
    return proj.tasks.filter((t) => !parents.has(t.id) && (pf === 'all' || t.phaseId === pf));
  });

  tasksInColumn(colId: KanbanColumnId): TaskItem[] {
    return this.filteredTasks().filter((t) => t.kanbanColumn === colId);
  }

  onDropCard(colId: KanbanColumnId): void {
    if (!this.draggingTaskId) return;
    const tid = this.draggingTaskId;
    this.draggingTaskId = null;
    void this.move(tid, colId);
  }

  moveStep(task: TaskItem, dir: -1 | 1): void {
    const idx = COLUMNS.findIndex((c) => c.id === task.kanbanColumn);
    const next = COLUMNS[idx + dir];
    if (!next) return;
    void this.move(task.id, next.id);
  }

  /**
   * Moving a card never invents progress (A-28). Completing asks to confirm 100 %; reopening a finished
   * card asks for its real progress. Cancelling leaves the card where it was.
   */
  private async move(taskId: string, column: KanbanColumnId): Promise<void> {
    const outcome = await this.store.updateTask(taskId, { kanbanColumn: column }, 'Movimiento en Kanban');
    if (outcome === 'progress-100') {
      if (window.confirm('Mover a «Hecho» marca la tarea como completada con un avance del 100 %. ¿Confirmar?')) {
        await this.store.updateTask(taskId, { kanbanColumn: column, progress: 100 }, 'Completada en Kanban');
      }
    } else if (outcome === 'progress-below-100') {
      const answer = window.prompt('La tarea estaba completada. Indique su avance actual (0–99 %):', '');
      if (answer === null) return;
      const progress = Number(answer.replace(',', '.'));
      if (!Number.isFinite(progress) || progress < 0 || progress >= 100) {
        this.store.notify('El avance de una tarea reabierta debe estar entre 0 y 99 %.', 'error');
        return;
      }
      await this.store.updateTask(taskId, { kanbanColumn: column, progress }, 'Reabierta en Kanban');
    }
  }

  async addQuickCard(): Promise<void> {
    const title = this.newCardTitle().trim();
    if (!title) return;
    await this.store.addTask({
      title,
      phaseId: this.phaseFilter() !== 'all' ? this.phaseFilter() : undefined,
      kanbanColumn: 'todo',
    });
    this.newCardTitle.set('');
  }
}
