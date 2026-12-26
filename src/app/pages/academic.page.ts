import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { localToday } from '../../../engine/editing.js';
import type { AcademicTaskType, ResponsibilityRole } from '../../../engine/types.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.schedule(); as sched) {
        <div class="container page-shell">
          <div class="page-header">
            <div>
              <span class="eyebrow">Asignaturas, exámenes, prácticas, entregas y trabajo en grupo</span>
              <h1 class="page-title">Planificación Académica y Responsabilidades</h1>
            </div>
          </div>

          <div class="grid-2" style="margin-bottom:1.5rem;">
            <!-- Subjects Management -->
            <section class="card">
              <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Asignaturas ({{ proj.subjects.length }})</h2>
              <div style="display:grid; gap:0.5rem; margin-bottom:0.85rem;">
                @for (sub of proj.subjects; track sub.id) {
                  <div style="display:flex; justify-content:space-between; align-items:center; padding:0.5rem 0.65rem; background:var(--bg-elevated); border-radius:4px; border-left:4px solid;" [style.border-left-color]="sub.colorTag">
                    <div>
                      <strong>{{ sub.code }} · {{ sub.name }}</strong>
                      <div style="font-size:0.76rem; color:var(--ink-secondary);">{{ sub.credits }} ECTS · {{ sub.term }} · {{ sub.tutorName || 'Sin tutor' }}</div>
                    </div>
                    <button type="button" class="btn btn-sm btn-danger" (click)="removeSubject(sub.id)">×</button>
                  </div>
                } @empty {
                  <p style="font-size:0.84rem; color:var(--ink-muted); margin:0;">Añade asignaturas para clasificar exámenes, prácticas o entregas.</p>
                }
              </div>

              <div style="display:grid; grid-template-columns:90px 1fr 75px; gap:0.4rem;">
                <input class="input" [ngModel]="subCode()" (ngModelChange)="subCode.set($event)" placeholder="Código" aria-label="Código de asignatura" />
                <input class="input" [ngModel]="subName()" (ngModelChange)="subName.set($event)" placeholder="Nombre de asignatura" aria-label="Nombre de asignatura" />
                <input class="input mono" type="number" min="1" [ngModel]="subCredits()" (ngModelChange)="subCredits.set(+$event)" title="Créditos" aria-label="Créditos" />
              </div>
              <button type="button" class="btn btn-primary btn-sm" style="margin-top:0.5rem;" (click)="addSubject()">+ Añadir asignatura</button>
            </section>

            <!-- Quick Academic Event (Exam, Practice, Delivery, Group Session) -->
            <section class="card">
              <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Registrar examen, práctica o entrega</h2>
              <div style="display:grid; gap:0.55rem;">
                <input class="input" [ngModel]="evTitle()" (ngModelChange)="evTitle.set($event)" placeholder="Ej. Examen parcial / Práctica 3 / Entrega TFG" aria-label="Título del evento académico" />
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.45rem;">
                  <select class="select" [ngModel]="evType()" (ngModelChange)="evType.set($event)" aria-label="Tipo académico">
                    <option value="exam">Examen (hito)</option>
                    <option value="delivery">Entrega evaluable (hito)</option>
                    <option value="practice">Práctica de laboratorio</option>
                    <option value="group-session">Sesión de trabajo grupal</option>
                    <option value="study">Bloque de estudio</option>
                  </select>
                  <select class="select" [ngModel]="evSubjectId()" (ngModelChange)="evSubjectId.set($event)" aria-label="Asignatura">
                    <option value="">Sin asignatura</option>
                    @for (sub of proj.subjects; track sub.id) {
                      <option [value]="sub.id">{{ sub.code }} · {{ sub.name }}</option>
                    }
                  </select>
                </div>
                <div style="display:grid; grid-template-columns:1fr 90px 1fr; gap:0.45rem;">
                  <input class="input mono" type="date" min="1900-01-01" max="2399-12-31" [ngModel]="evDate()" (ngModelChange)="evDate.set($event)" aria-label="Fecha" />
                  <input class="input mono" type="number" min="1" [disabled]="evType() === 'exam' || evType() === 'delivery'" [ngModel]="evDur()" (ngModelChange)="evDur.set(+$event)" aria-label="Días" />
                  <input class="input" [ngModel]="evOwner()" (ngModelChange)="evOwner.set($event)" placeholder="Responsable" aria-label="Responsable del evento" />
                </div>
                <button type="button" class="btn btn-primary btn-sm" (click)="addAcademicItem()">Añadir al cronograma</button>
              </div>
            </section>
          </div>

          <!-- Group Work & RACI Responsibility Matrix -->
          <section class="card" style="margin-bottom:1.5rem;">
            <h2 class="serif" style="margin:0 0 0.35rem; font-size:1.35rem;">Trabajo grupal y distribución de responsabilidades (RACI)</h2>
            <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.85rem;">
              <strong>R</strong> = Responsable de ejecución · <strong>A</strong> = Aprobador/Coordinación · <strong>C</strong> = Consultado · <strong>I</strong> = Informado.
            </p>

            <div class="grid-4" style="margin-bottom:1rem;">
              @for (m of memberLoad(); track m.owner) {
                <div class="card" style="padding:0.65rem; background:var(--bg-elevated);">
                  <strong style="font-size:0.86rem;">{{ m.owner }}</strong>
                  <div class="mono" style="font-size:0.78rem; color:var(--ink-secondary);">{{ m.tasks }} tareas · {{ m.hours }} h estimadas</div>
                </div>
              }
            </div>

            <div style="overflow-x:auto;">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Cód.</th>
                    <th>Actividad / Entregable</th>
                    <th>Tipo</th>
                    <th>Asignatura</th>
                    <th>Fecha</th>
                    <th>Integrante asignado</th>
                    <th>Rol RACI</th>
                    <th>Avance</th>
                  </tr>
                </thead>
                <tbody>
                  @for (t of proj.tasks; track t.id) {
                    @let s = sched.scheduledById[t.id];
                    <tr>
                      <td class="mono">{{ t.code }}</td>
                      <td><strong>{{ t.title }}</strong></td>
                      <td><span class="badge">{{ t.academicType }}</span></td>
                      <td>{{ subjectName(t.subjectId) }}</td>
                      <td class="mono">{{ s?.endDate }}</td>
                      <td>
                        <input class="input" style="max-width:160px;" [value]="t.ownerName" (change)="store.updateTask(t.id, { ownerName: $any($event.target).value }, 'Reparto grupal')" [attr.aria-label]="'Responsable de ' + t.code" />
                      </td>
                      <td>
                        <select class="select" style="width:74px;" [ngModel]="t.responsibilityRole" (ngModelChange)="setRole(t.id, $event)" [attr.aria-label]="'Rol RACI de ' + t.code">
                          <option value="R">R</option>
                          <option value="A">A</option>
                          <option value="C">C</option>
                          <option value="I">I</option>
                        </select>
                      </td>
                      <td class="mono">{{ t.progress }}%</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          </section>
        </div>
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class AcademicPage {
  readonly store = inject(WorkspaceStore);

  readonly subCode = signal('');
  readonly subName = signal('');
  readonly subCredits = signal(6);

  readonly evTitle = signal('');
  readonly evType = signal<AcademicTaskType>('exam');
  readonly evSubjectId = signal('');
  readonly evDate = signal(localToday());
  readonly evDur = signal(3);
  readonly evOwner = signal('Equipo');

  readonly memberLoad = computed(() => {
    const proj = this.store.activeProject();
    if (!proj) return [];
    const map = new Map<string, { owner: string; tasks: number; hours: number }>();
    for (const t of proj.tasks) {
      const cur = map.get(t.ownerName) ?? { owner: t.ownerName, tasks: 0, hours: 0 };
      cur.tasks += 1;
      cur.hours += t.effortHours;
      map.set(t.ownerName, cur);
    }
    return Array.from(map.values());
  });

  subjectName(id: string | null): string {
    if (!id) return 'General';
    return this.store.activeProject()?.subjects.find((s) => s.id === id)?.name ?? 'General';
  }

  setRole(taskId: string, role: ResponsibilityRole): void {
    void this.store.updateTask(taskId, { responsibilityRole: role }, 'Cambio rol RACI');
  }

  async addSubject(): Promise<void> {
    const proj = this.store.activeProject();
    const name = this.subName().trim();
    if (!proj || !name) return;
    const next = structuredClone(proj);
    next.subjects.push({
      id: `sub-${Date.now().toString(36)}`,
      code: this.subCode().trim() || `ASIG-${next.subjects.length + 1}`,
      name,
      credits: Math.max(1, this.subCredits()),
      term: 'Curso actual',
      colorTag: next.subjects.length % 2 === 0 ? '#162436' : '#B86A35',
      tutorName: '',
    });
    this.subCode.set('');
    this.subName.set('');
    await this.store.commitProjectUpdate(next);
  }

  async removeSubject(subId: string): Promise<void> {
    const proj = this.store.activeProject();
    if (!proj) return;
    const next = structuredClone(proj);
    next.subjects = next.subjects.filter((s) => s.id !== subId);
    for (const t of next.tasks) {
      if (t.subjectId === subId) t.subjectId = null;
    }
    await this.store.commitProjectUpdate(next);
  }

  async addAcademicItem(): Promise<void> {
    const title = this.evTitle().trim();
    if (!title) return;
    const type = this.evType();
    const isMilestone = type === 'exam' || type === 'delivery';
    await this.store.addTask({
      title,
      academicType: type,
      subjectId: this.evSubjectId() || null,
      isMilestone,
      durationDays: isMilestone ? 0 : Math.max(1, this.evDur()),
      constraintStartDate: this.evDate() || null,
      ownerName: this.evOwner().trim() || 'Equipo',
    });
    this.evTitle.set('');
  }
}
