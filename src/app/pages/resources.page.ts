import { CommonModule } from '@angular/common';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { ResourceDef } from '../../../engine/types.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.resourceAnalysis(); as resAnalysis) {
        <div class="container page-shell">
          <div class="page-header">
            <div>
              <span class="eyebrow">Capacidad, carga diaria y detección de sobreasignaciones</span>
              <h1 class="page-title">Recursos y Carga de Trabajo</h1>
            </div>
            <div class="mono" style="font-size:0.86rem;">
              @if (resAnalysis.totalUserCost !== null) {
                <strong>Coste orientativo usuario: {{ resAnalysis.totalUserCost.toFixed(2) }} €</strong>
              } @else {
                <span style="color:var(--ink-muted);">Sin tarifas introducidas (Chronos no inventa costes)</span>
              }
            </div>
          </div>

          @if (resAnalysis.conflicts.length > 0 || resAnalysis.warnings.length > 0) {
            <section class="card" role="status" style="margin-bottom:1.25rem; border-left:4px solid var(--accent-burgundy);">
              <strong style="color:var(--accent-burgundy);">Alertas de recursos ({{ resAnalysis.conflicts.length + resAnalysis.warnings.length }})</strong>
              <ul style="margin:0.45rem 0 0; padding-left:1.2rem; font-size:0.83rem;">
                @for (w of resAnalysis.warnings; track $index) { <li>{{ w }}</li> }
                @for (c of resAnalysis.conflicts.slice(0, 8); track c.id) { <li>{{ c.message }}</li> }
                @if (resAnalysis.conflicts.length > 8) { <li>… y {{ resAnalysis.conflicts.length - 8 }} días más.</li> }
              </ul>
            </section>
          }

          <div class="grid-2" style="margin-bottom:1.5rem;">
            @for (row of resAnalysis.summaries; track row.resourceId) {
              @let def = getResource(row.resourceId);
              @if (def) {
                <article class="card" [attr.aria-labelledby]="'res-title-' + def.id">
                  <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:0.5rem;">
                    <div>
                      <span class="eyebrow">{{ row.kind === 'human' ? 'Recurso humano' : 'Material / espacio' }} · {{ row.role }}</span>
                      <h2 class="serif" [id]="'res-title-' + def.id" style="margin:0.2rem 0; font-size:1.25rem;">{{ row.name }}</h2>
                    </div>
                    <span class="badge" [class.badge-critical]="row.overallocatedDays > 0" [class.badge-ok]="row.overallocatedDays === 0">
                      {{ row.overallocatedDays > 0 ? row.overallocatedDays + ' días sobreasignados' : 'Carga equilibrada' }}
                    </span>
                  </div>

                  <div class="grid-3" style="margin:0.75rem 0;">
                    <div>
                      <span style="font-size:0.72rem; color:var(--ink-muted);">Asignado / Cap.</span>
                      <div class="mono"><strong>{{ row.totalAllocatedHours }}h / {{ row.totalCapacityHours }}h</strong></div>
                    </div>
                    <div>
                      <span style="font-size:0.72rem; color:var(--ink-muted);">Media / Pico</span>
                      <div class="mono"><strong>{{ row.avgUtilizationPct }}% / {{ row.peakUtilizationPct }}%</strong></div>
                    </div>
                    <div>
                      <button type="button" class="btn btn-sm" (click)="editing.set(editing() === def.id ? null : def.id)" [attr.aria-expanded]="editing() === def.id">
                        {{ editing() === def.id ? 'Cerrar edición' : 'Editar' }}
                      </button>
                    </div>
                  </div>

                  @if (editing() === def.id) {
                    <form class="card" style="background:var(--bg-elevated); display:grid; gap:0.5rem;" (submit)="$event.preventDefault(); saveEdit(def, f.value)" #f="ngForm">
                      <div class="grid-2">
                        <div class="field"><label [for]="'rn-' + def.id">Nombre</label><input class="input" [id]="'rn-' + def.id" name="name" [ngModel]="def.name" required maxlength="120" /></div>
                        <div class="field"><label [for]="'rr-' + def.id">Rol</label><input class="input" [id]="'rr-' + def.id" name="role" [ngModel]="def.role" maxlength="120" /></div>
                      </div>
                      <div class="grid-3">
                        <div class="field"><label [for]="'rk-' + def.id">Tipo</label>
                          <select class="select" [id]="'rk-' + def.id" name="kind" [ngModel]="def.kind">
                            <option value="human">Humano</option><option value="material">Material / Equipamiento</option>
                          </select></div>
                        <div class="field"><label [for]="'rc-' + def.id">Capacidad h/día</label><input class="input mono" [id]="'rc-' + def.id" name="capacity" type="number" min="0" max="24" step="0.5" [ngModel]="def.dailyCapacityHours" /></div>
                        <div class="field"><label [for]="'rcost-' + def.id">Coste €/h (opcional)</label><input class="input mono" [id]="'rcost-' + def.id" name="cost" type="number" min="0" step="0.5" [ngModel]="def.userHourlyCost ?? ''" /></div>
                      </div>
                      <div>
                        <span class="eyebrow">Indisponibilidades ({{ def.unavailableDates.length }})</span>
                        <div style="display:flex; flex-wrap:wrap; gap:0.35rem; margin:0.35rem 0;">
                          @for (date of def.unavailableDates; track date) {
                            <span class="badge mono">{{ date }}
                              <button type="button" style="border:none; background:none; cursor:pointer;" [attr.aria-label]="'Quitar indisponibilidad ' + date" (click)="removeUnavailable(def, date)">×</button>
                            </span>
                          }
                        </div>
                        <div style="display:flex; gap:0.35rem;">
                          <label class="visually-hidden" [for]="'ru-' + def.id">Nueva fecha de indisponibilidad</label>
                          <input #un class="input mono" [id]="'ru-' + def.id" type="date" min="1900-01-01" max="2399-12-31" style="max-width:170px;" />
                          <button type="button" class="btn btn-sm" (click)="addUnavailable(def, un.value); un.value = ''">+ Día no disponible</button>
                        </div>
                      </div>
                      <div style="display:flex; justify-content:space-between; gap:0.5rem;">
                        <button type="button" class="btn btn-sm btn-danger" (click)="remove(def)">Quitar recurso</button>
                        <button type="submit" class="btn btn-sm btn-primary">Guardar recurso</button>
                      </div>
                    </form>
                  }

                  <div style="margin-top:0.6rem;">
                    <span class="eyebrow">Asignaciones</span>
                    <table class="data-table" style="font-size:0.78rem;">
                      <tbody>
                        @for (a of assignmentsOf(def.id); track a.id) {
                          <tr>
                            <td>{{ taskLabel(a.taskId) }}</td>
                            <td style="width:110px;">
                              <label class="visually-hidden" [for]="'ap-' + a.id">Dedicación %</label>
                              <input class="input mono" [id]="'ap-' + a.id" type="number" min="1" max="300" step="5" [value]="a.allocationPct" (change)="updateAllocation(a.id, $event)" />
                            </td>
                            <td style="width:40px;"><button type="button" class="btn btn-sm btn-danger" [attr.aria-label]="'Quitar asignación de ' + taskLabel(a.taskId)" (click)="unassign(a.id)">×</button></td>
                          </tr>
                        } @empty {
                          <tr><td style="color:var(--ink-muted);">Sin asignaciones.</td></tr>
                        }
                      </tbody>
                    </table>
                  </div>

                  <div style="display:flex; align-items:flex-end; gap:2px; height:42px; padding-top:0.4rem; border-top:1px solid var(--border-subtle);" role="img" [attr.aria-label]="'Carga diaria de ' + row.name">
                    @for (d of row.dailyLoad.slice(0, 32); track d.date) {
                      <div
                        [style.flex]="'1'"
                        [style.height.%]="Math.min(100, Math.max(8, d.utilizationPct))"
                        [style.background]="d.overallocated ? 'var(--accent-burgundy)' : 'var(--accent-ink-blue)'"
                        [title]="d.date + ': ' + d.allocatedHours + 'h / ' + d.capacityHours + 'h (' + d.utilizationPct + '%)'"
                        style="border-radius:2px 2px 0 0;"
                      ></div>
                    }
                  </div>
                  @if (row.dailyLoadTruncated) {
                    <p class="muted" style="font-size:0.72rem;">La carga diaria se muestra para los primeros 10 años; los totales cubren todo el plan.</p>
                  }
                </article>
              }
            }
          </div>

          <div class="grid-2">
            <section class="card" aria-labelledby="add-res-title">
              <h2 id="add-res-title" class="serif" style="margin:0 0 0.75rem; font-size:1.25rem;">Añadir recurso</h2>
              <div style="display:grid; gap:0.5rem;">
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.45rem;">
                  <input class="input" aria-label="Nombre del recurso" [ngModel]="resName()" (ngModelChange)="resName.set($event)" placeholder="Nombre completo o equipo" />
                  <input class="input" aria-label="Rol o especialidad" [ngModel]="resRole()" (ngModelChange)="resRole.set($event)" placeholder="Rol o especialidad" />
                </div>
                <div style="display:grid; grid-template-columns:1fr 110px 120px; gap:0.45rem;">
                  <select class="select" aria-label="Tipo de recurso" [ngModel]="resKind()" (ngModelChange)="resKind.set($event)">
                    <option value="human">Humano</option>
                    <option value="material">Material / Equipamiento</option>
                  </select>
                  <input class="input mono" type="number" min="0" max="24" aria-label="Capacidad en horas por día" [ngModel]="resCap()" (ngModelChange)="resCap.set(+$event)" title="Capacidad h/día" />
                  <button type="button" class="btn btn-primary btn-sm" (click)="addResource()">+ Recurso</button>
                </div>
              </div>
            </section>

            <section class="card" aria-labelledby="assign-title">
              <h2 id="assign-title" class="serif" style="margin:0 0 0.75rem; font-size:1.25rem;">Asignar recurso a tarea</h2>
              <div style="display:grid; grid-template-columns:1fr 1fr 80px auto; gap:0.45rem;">
                <select class="select" [ngModel]="asgTaskId()" (ngModelChange)="asgTaskId.set($event)" aria-label="Tarea">
                  <option value="">Tarea...</option>
                  @for (t of assignableTasks(); track t.id) {
                    <option [value]="t.id">{{ t.code }} · {{ t.title }}</option>
                  }
                </select>
                <select class="select" [ngModel]="asgResId()" (ngModelChange)="asgResId.set($event)" aria-label="Recurso">
                  <option value="">Recurso...</option>
                  @for (r of proj.resources; track r.id) {
                    <option [value]="r.id">{{ r.name }}</option>
                  }
                </select>
                <input class="input mono" type="number" min="1" max="300" step="10" [ngModel]="asgPct()" (ngModelChange)="asgPct.set(+$event)" aria-label="Dedicación en porcentaje" />
                <button type="button" class="btn btn-primary btn-sm" (click)="assignResource()">Asignar</button>
              </div>
            </section>
          </div>
        </div>
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class ResourcesPage {
  readonly store = inject(WorkspaceStore);
  readonly Math = Math;

  readonly resName = signal('');
  readonly resRole = signal('');
  readonly resKind = signal<'human' | 'material'>('human');
  readonly resCap = signal(8);
  readonly editing = signal<string | null>(null);

  readonly asgTaskId = signal('');
  readonly asgResId = signal('');
  readonly asgPct = signal(100);

  /** Leaves that can carry load; summaries and milestones are excluded (A-36). */
  readonly assignableTasks = computed(() => {
    const proj = this.store.activeProject();
    if (!proj) return [];
    const parents = new Set(proj.tasks.map((t) => t.parentId).filter(Boolean));
    return proj.tasks.filter((t) => !t.isMilestone && !parents.has(t.id));
  });

  constructor() {
    // A selection never survives a project change (it would point to another project's task or resource).
    effect(() => {
      this.store.activeProjectId();
      this.asgTaskId.set('');
      this.asgResId.set('');
      this.editing.set(null);
    });
  }

  getResource(id: string) {
    return this.store.activeProject()?.resources.find((r) => r.id === id);
  }

  assignmentsOf(resourceId: string) {
    return this.store.activeProject()?.assignments.filter((a) => a.resourceId === resourceId) ?? [];
  }

  taskLabel(taskId: string): string {
    const task = this.store.activeProject()?.tasks.find((t) => t.id === taskId);
    return task ? `${task.code} · ${task.title}` : taskId;
  }

  async saveEdit(def: ResourceDef, value: { name: string; role: string; kind: 'human' | 'material'; capacity: number | string; cost: number | string }): Promise<void> {
    const cost = String(value.cost ?? '').trim();
    const saved = await this.store.saveResource({
      ...def, name: String(value.name ?? '').trim(), role: String(value.role ?? '').trim(), kind: value.kind,
      dailyCapacityHours: Number(value.capacity), userHourlyCost: cost === '' ? null : Number(cost),
    });
    if (saved) this.editing.set(null);
  }

  async addUnavailable(def: ResourceDef, date: string): Promise<void> {
    if (!date) return;
    await this.store.saveResource({ ...def, unavailableDates: [...def.unavailableDates, date] });
  }

  async removeUnavailable(def: ResourceDef, date: string): Promise<void> {
    await this.store.saveResource({ ...def, unavailableDates: def.unavailableDates.filter((d) => d !== date) });
  }

  async remove(def: ResourceDef): Promise<void> {
    const count = this.assignmentsOf(def.id).length;
    if (!window.confirm(`¿Quitar "${def.name}" del proyecto${count ? ` y sus ${count} asignaciones` : ''}? Puede deshacerlo con Ctrl+Z.`)) return;
    if (await this.store.removeResource(def.id)) this.editing.set(null);
  }

  async updateAllocation(assignmentId: string, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const ok = await this.store.updateAssignment(assignmentId, Number(input.value));
    if (!ok) input.value = String(this.store.activeProject()?.assignments.find((a) => a.id === assignmentId)?.allocationPct ?? '');
  }

  async unassign(assignmentId: string): Promise<void> {
    await this.store.updateAssignment(assignmentId, null);
  }

  async addResource(): Promise<void> {
    const name = this.resName().trim();
    if (!name) { this.store.notify('Indique el nombre del recurso.', 'error'); return; }
    const saved = await this.store.saveResource({
      id: `res-${crypto.randomUUID()}`,
      name,
      role: this.resRole().trim(),
      kind: this.resKind(),
      dailyCapacityHours: this.resCap(),
      unavailableDates: [],
      userHourlyCost: null,
      colorTag: '#B86A35',
    });
    if (saved) {
      this.resName.set('');
      this.resRole.set('');
    }
  }

  async assignResource(): Promise<void> {
    if (!this.asgTaskId() || !this.asgResId()) {
      this.store.notify('Seleccione una tarea y un recurso.', 'error');
      return;
    }
    if (await this.store.assignResource(this.asgTaskId(), this.asgResId(), this.asgPct())) {
      this.asgTaskId.set('');
    }
  }
}
