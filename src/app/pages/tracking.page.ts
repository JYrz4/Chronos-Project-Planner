import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { computeTrackingSummary } from '../../../engine/tracking.js';
import { renderSCurveSvg } from '../../../engine/exporters.js';
import { localToday } from '../../../engine/editing.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.schedule(); as sched) {
        @if (activeTracking(); as trk) {
          <div class="container page-shell">
            <div class="page-header">
              <div>
                <span class="eyebrow">Comparación con líneas base, desviaciones y curva S</span>
                <h1 class="page-title">Seguimiento y Control Temporal</h1>
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:0.5rem; align-items:center;">
                <select class="select" style="width:auto;" [ngModel]="selectedBaselineId() ?? proj.activeBaselineId" (ngModelChange)="selectedBaselineId.set($event)" aria-label="Línea base comparativa">
                  @for (b of proj.baselines; track b.id) {
                    <option [value]="b.id">{{ b.name }}</option>
                  }
                </select>
                <button type="button" class="btn btn-primary btn-sm" (click)="captureNewBaseline()">+ Capturar línea base</button>
              </div>
            </div>

            <div class="card" style="margin-bottom:1.25rem; border-left:4px solid var(--accent-copper); font-size:0.84rem;">
              <strong>Nota metodológica:</strong> Las curvas de progreso, proyecciones PERT y desviaciones frente a línea base reflejan modelos deterministas/estadísticos sobre los datos introducidos y <strong>no constituyen predicciones garantizadas</strong>.
            </div>

            <!-- KPIs -->
            <div class="grid-4" style="margin-bottom:1.25rem;">
              <div class="card">
                <span class="eyebrow">Progreso Real vs Planificado</span>
                <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ trk.overallActualPct }}% / {{ trk.overallPlannedPct }}%</div>
              </div>
              <div class="card">
                <span class="eyebrow">Desviación global</span>
                <div class="mono" style="font-size:1.35rem; font-weight:600;" [style.color]="trk.scheduleVariancePct < 0 ? 'var(--accent-burgundy)' : 'var(--success)'">
                  {{ trk.scheduleVariancePct > 0 ? '+' : '' }}{{ trk.scheduleVariancePct }}%
                </div>
              </div>
              <div class="card">
                <span class="eyebrow">Tareas retrasadas</span>
                <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ trk.delayedTasksCount }} / {{ trk.totalTasksCount }}</div>
              </div>
              <div class="card">
                <span class="eyebrow">Hitos alcanzados</span>
                <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ trk.milestonesReached }} / {{ trk.milestonesTotal }}</div>
              </div>
            </div>

            <!-- S-Curve SVG & Change Log -->
            <div class="grid-2" style="margin-bottom:1.25rem;">
              <section class="card">
                <h2 class="serif" style="margin:0 0 0.65rem; font-size:1.25rem;">Curva S de progreso acumulado</h2>
                <div [innerHTML]="sCurveSvgSafe()"></div>
                <div style="font-size:0.76rem; color:var(--ink-muted); margin-top:0.4rem;">
                  Discontinua: planificado según la línea base. Puntos: avance real registrado (en cada línea base capturada y hoy, {{ store.trackingReferenceDate() }}). Punteada: proyección si se mantiene el plan vigente; no es una observación.
                  Para tener historial real, capture una línea base en cada revisión de avance.
                </div>
              </section>

              <section class="card" style="max-height:360px; overflow-y:auto;">
                <h2 class="serif" style="margin:0 0 0.65rem; font-size:1.25rem;">Historial de cambios ({{ proj.changeLog.length }})</h2>
                <div style="display:grid; gap:0.45rem;">
                  @for (chg of proj.changeLog; track chg.id) {
                    <div style="padding:0.45rem 0.6rem; background:var(--bg-elevated); border-radius:4px; font-size:0.8rem;">
                      <div style="display:flex; justify-content:space-between;">
                        <strong>{{ chg.action }}</strong>
                        <span class="mono" style="font-size:0.72rem; color:var(--ink-muted);">{{ chg.timestamp.slice(0, 16).replace('T', ' ') }}</span>
                      </div>
                      <div style="color:var(--ink-secondary);">{{ chg.summary }}</div>
                    </div>
                  } @empty {
                    <p style="font-size:0.83rem; color:var(--ink-muted);">Sin modificaciones registradas todavía.</p>
                  }
                </div>
              </section>
            </div>

            <!-- Deviations Table -->
            <section class="card" style="overflow-x:auto;">
              <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.25rem;">Desviaciones por tarea respecto a "{{ trk.baselineName ?? 'Plan actual' }}"</h2>
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Cód.</th>
                    <th>Tarea</th>
                    <th>Fin Base</th>
                    <th>Fin Actual</th>
                    <th>Desv. (días lab.)</th>
                    <th>Planificado</th>
                    <th>Real</th>
                    <th>Estado</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of trk.deviations; track row.taskId) {
                    <tr>
                      <td class="mono">{{ row.code }}</td>
                      <td><strong>{{ row.title }}</strong></td>
                      <td class="mono">{{ row.baselineEnd ?? '—' }}</td>
                      <td class="mono">{{ row.currentEnd }}</td>
                      <td class="mono" [style.color]="row.finishDeviationDays > 0 ? 'var(--accent-burgundy)' : ''">
                        {{ row.finishDeviationDays > 0 ? '+' + row.finishDeviationDays : row.finishDeviationDays }} d
                      </td>
                      <td class="mono">{{ row.plannedProgressPct }}%</td>
                      <td class="mono">{{ row.actualProgressPct }}%</td>
                      <td>
                        <span class="badge" [class.badge-critical]="row.isDelayed" [class.badge-ok]="!row.isDelayed">
                          {{ row.isDelayed ? 'Retrasada' : 'En plazo' }}
                        </span>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </section>
          </div>
        }
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class TrackingPage {
  readonly store = inject(WorkspaceStore);
  private sanitizer = inject(DomSanitizer);
  readonly selectedBaselineId = signal<string | null>(null);

  readonly activeTracking = computed(() => {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return null;
    const baseId = this.selectedBaselineId() ?? proj.activeBaselineId;
    return computeTrackingSummary(proj, sched, this.store.trackingReferenceDate(), baseId);
  });

  readonly sCurveSvgSafe = computed<SafeHtml>(() => {
    const trk = this.activeTracking();
    return trk ? this.sanitizer.bypassSecurityTrustHtml(renderSCurveSvg(trk.sCurve, { width: 640, height: 260 })) : '';
  });

  captureNewBaseline(): void {
    const count = (this.store.activeProject()?.baselines.length ?? 0) + 1;
    void this.store.captureBaseline(`Línea base ${count} (${localToday()})`);
  }
}
