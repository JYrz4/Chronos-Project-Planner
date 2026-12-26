import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { RouterLink } from '@angular/router';
import { getDayUnitLabel } from '../../../engine/calendar.js';
import { renderPertSvg, renderWbsSvg } from '../../../engine/exporters.js';
import { summaryConversionImpact } from '../../../engine/editing.js';
import { completionProbability, computeTaskPert } from '../../../engine/pert.js';
import type { WorkCalendar } from '../../../engine/types.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { exportDiagram, type DiagramExportFormat } from '../services/diagram-export';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, EmptyWelcomeComponent],
  template: `
    @if (store.activeProject(); as proj) {
      @if (store.schedule(); as sched) {
        <div class="container page-shell">
          <div class="page-header">
            <div>
              <span class="eyebrow">Redes de precedencias · PERT 3 puntos · Estructura de Desglose</span>
              <h1 class="page-title">Diagramas PERT y EDT / WBS</h1>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
              <button type="button" class="btn btn-sm" [class.btn-primary]="tab() === 'pert'" (click)="tab.set('pert')">Red PERT / Precedencias</button>
              <button type="button" class="btn btn-sm" [class.btn-primary]="tab() === 'wbs'" (click)="tab.set('wbs')">Árbol EDT / WBS</button>
              <a routerLink="/table" class="btn btn-sm">Editar en Tabla</a>
              @if (tab() === 'pert' && sched.pertSummary.hasPertTasks) {
                <label style="font-size:0.78rem; display:flex; align-items:center; gap:0.3rem;">
                  <input type="checkbox" [ngModel]="decimalDiagram()" (ngModelChange)="decimalDiagram.set($event)" />
                  Diagrama con Te decimales
                </label>
              }
              <button type="button" class="btn btn-sm" (click)="exportActive('svg')">SVG</button>
              <button type="button" class="btn btn-sm" (click)="exportActive('png')">PNG</button>
              <button type="button" class="btn btn-sm" (click)="exportActive('pdf')">PDF</button>
              <button type="button" class="btn btn-sm btn-burgundy" (click)="store.presentationMode.set(tab() === 'pert' ? 'pert' : 'wbs')">Presentar</button>
            </div>
          </div>

          <!-- PERT Statistical Summary Strip -->
          <div class="grid-4" style="margin-bottom:1rem;">
            <div class="card">
              <span class="eyebrow">Gantt (duraciones enteras de calendario)</span>
              <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ sched.totalWorkingDays }} {{ unitLabel(proj.calendar) }}</div>
            </div>
            <div class="card">
              <span class="eyebrow">Red PERT con Te decimales</span>
              <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ sched.pertSummary.criticalMeanDays | number:'1.0-3' }} d</div>
            </div>
            <div class="card">
              <span class="eyebrow">Desviación clásica del camino crítico</span>
              <div class="mono" style="font-size:1.35rem; font-weight:600;">{{ sched.pertSummary.criticalStdDev === null ? '—' : (sched.pertSummary.criticalStdDev | number:'1.0-3') + ' d' }}</div>
              @if (sched.pertSummary.classicalPathRule === 'max-variance') {
                <div style="font-size:0.72rem; color:var(--ink-muted);">Varios caminos críticos: se usa el de mayor varianza.</div>
              } @else if (sched.pertSummary.classicalPathRule === 'non-fs') {
                <div style="font-size:0.72rem; color:var(--ink-muted);">Solo se define para redes con vínculos FS.</div>
              }
            </div>
            <div class="card">
              <span class="eyebrow">{{ sched.pertSummary.simulationSamples ? 'Media de red simulada' : 'Duración de la red' }}</span>
              <div class="mono" style="font-size:1.15rem; font-weight:600;">{{ sched.pertSummary.expectedNetworkDays === null ? '—' : (sched.pertSummary.expectedNetworkDays | number:'1.0-2') + ' d' }}</div>
            </div>
          </div>
          @if (sched.pertSummary.simulationSamples) {
            <p class="muted">Simulación beta-PERT de {{ sched.pertSummary.simulationSamples }} muestras con duraciones independientes. Error estándar de la media estimada: {{ sched.pertSummary.samplingErrorDays | number:'1.0-3' }} d.</p>
          }
          @if (sched.pertSummary.hasPertTasks && sched.totalWorkingDays !== +(sched.pertSummary.criticalMeanDays.toFixed(6))) {
            <p class="muted" role="note">
              El Gantt planifica en días enteros de calendario: cada Te se redondea (ej. 7/3 → 2 d) y su duración es {{ sched.totalWorkingDays }}.
              La red PERT de esta vista usa Te sin redondear ({{ sched.pertSummary.criticalMeanDays | number:'1.0-3' }} d), por eso tiempos, holguras y ruta crítica pueden diferir.
            </p>
          }
          @if (sched.pertSummary.network; as net) {
            @if (net.criticalPaths.length) {
              <p class="muted">Caminos críticos (Te): {{ pathsText(net.criticalPaths) }}{{ net.criticalPathsTruncated ? ' …' : '' }}</p>
            }
          }

          <!-- SVG Diagram Canvas -->
          <div class="card" style="overflow:auto; margin-bottom:1.25rem; padding:0.75rem;">
            <div [innerHTML]="diagramSvgSafe()"></div>
          </div>

          @if (tab() === 'pert') {
            <section class="card">
              <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">
                Calculadora PERT de tres puntos: Te = (O + 4M + P) / 6
              </h2>
              <p class="muted" style="margin-top:0;">Edite O, M o P y pulse Intro o salga del campo: solo cambia la estimación editada y se comprueba 0 &lt; O ≤ M ≤ P.</p>
              <div style="overflow-x:auto;">
              <table class="data-table">
                <thead>
                  <tr>
                    <th scope="col">Código</th>
                    <th scope="col">Tarea</th>
                    <th scope="col">Optimista (O)</th>
                    <th scope="col">Probable (M)</th>
                    <th scope="col">Pesimista (P)</th>
                    <th scope="col">Esperada (Te)</th>
                    <th scope="col">Varianza (<span style="text-transform:none;">σ²</span>)</th>
                    <th scope="col">ES / EF (Te)</th>
                    <th scope="col">Holgura (Te)</th>
                    <th scope="col">Ruta (Te)</th>
                    <th scope="col">Gantt (d enteros)</th>
                  </tr>
                </thead>
                <tbody>
                  @for (t of proj.tasks; track t.id) {
                    @let s = sched.scheduledById[t.id];
                    @if (!t.isMilestone && !s?.isSummary) {
                      @let n = sched.pertSummary.network?.byTask?.[t.id];
                      @let oVal = t.pert?.optimisticDays ?? t.durationDays;
                      @let mVal = t.pert?.likelyDays ?? t.durationDays;
                      @let pVal = t.pert?.pessimisticDays ?? t.durationDays;
                      @let calc = computePert(oVal, mVal, pVal);
                      <tr>
                        <td class="mono">{{ t.code }}</td>
                        <td>{{ t.title }}</td>
                        <td><input class="input mono" style="max-width:80px;" type="number" min="0.01" step="0.01" [value]="oVal" [attr.aria-label]="'Optimista de ' + t.code" (change)="setPert(t.id, 'o', $event)" /></td>
                        <td><input class="input mono" style="max-width:80px;" type="number" min="0.01" step="0.01" [value]="mVal" [attr.aria-label]="'Más probable de ' + t.code" (change)="setPert(t.id, 'm', $event)" /></td>
                        <td><input class="input mono" style="max-width:80px;" type="number" min="0.01" step="0.01" [value]="pVal" [attr.aria-label]="'Pesimista de ' + t.code" (change)="setPert(t.id, 'p', $event)" /></td>
                        <td class="mono"><strong>{{ calc.expectedDays | number:'1.0-3' }}</strong></td>
                        <td class="mono">{{ calc.variance | number:'1.0-4' }}</td>
                        <td class="mono">{{ n ? (n.es | number:'1.0-3') + ' / ' + (n.ef | number:'1.0-3') : '—' }}</td>
                        <td class="mono">{{ n ? (n.totalFloat | number:'1.0-3') + ' d' : '—' }}</td>
                        <td>
                          @if (n?.isCritical) {
                            <span class="badge badge-critical">CRÍTICA</span>
                          } @else {
                            <span class="badge">Normal</span>
                          }
                        </td>
                        <td class="mono" style="font-size:0.78rem;">{{ s?.durationDays }} d · H {{ s?.totalFloatDays }}{{ s?.isCritical ? ' · crít.' : '' }}</td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
              </div>
            </section>

            <!-- Completion probability (A-52) -->
            <section class="card" style="margin-top:1rem;" aria-labelledby="prob-title">
              <h2 id="prob-title" class="serif" style="margin:0 0 0.5rem; font-size:1.2rem;">Probabilidad de terminar en un plazo</h2>
              <div style="display:flex; flex-wrap:wrap; gap:0.6rem; align-items:end;">
                <div class="field">
                  <label for="prob-target">Plazo objetivo (días de la red)</label>
                  <input id="prob-target" class="input mono" type="number" min="0" step="0.5" style="max-width:140px;" [ngModel]="targetDays()" (ngModelChange)="targetDaysInput.set(+$event)" />
                </div>
              </div>
              @if (probability(); as pr) {
                <div class="grid-2" style="margin-top:0.6rem;">
                  <div class="card" style="background:var(--bg-elevated);">
                    <span class="eyebrow">Aproximación normal clásica (camino crítico)</span>
                    @if (pr.normal; as nm) {
                      <div class="mono" style="font-size:1.3rem; font-weight:600;">{{ nm.probability * 100 | number:'1.1-1' }} %</div>
                      <div style="font-size:0.76rem; color:var(--ink-secondary);">
                        μ = {{ nm.meanDays | number:'1.0-3' }} d · σ = {{ nm.stdDev | number:'1.0-3' }} d{{ nm.z !== null ? ' · z = ' + (nm.z | number:'1.2-2') : '' }}.
                        Supone actividades independientes y la distribución normal de la suma del camino crítico; ignora caminos casi críticos.
                      </div>
                    } @else {
                      <div style="font-size:0.82rem;">No disponible: {{ pr.normalUnavailable }}</div>
                    }
                  </div>
                  <div class="card" style="background:var(--bg-elevated);">
                    <span class="eyebrow">Simulación beta-PERT de la red completa</span>
                    @if (pr.simulated; as sm) {
                      <div class="mono" style="font-size:1.3rem; font-weight:600;">{{ sm.probability * 100 | number:'1.1-1' }} %</div>
                      <div style="font-size:0.76rem; color:var(--ink-secondary);">
                        {{ sm.samples }} muestras · error estándar ±{{ sm.standardError * 100 | number:'1.1-1' }} puntos. Considera todos los caminos y la asimetría de la beta;
                        su varianza no es la varianza clásica ((P−O)/6)², así que no tiene por qué coincidir con la aproximación normal.
                      </div>
                    } @else {
                      <div style="font-size:0.82rem;">Sin incertidumbre que simular (todas las estimaciones son fijas).</div>
                    }
                  </div>
                </div>
              }
            </section>
          } @else {
            <section class="card">
              <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Añadir fase o subtarea a la EDT / WBS</h2>
              <div class="grid-3">
                <div class="field">
                  <label for="wbs-new-phase">Nueva fase</label>
                  <div style="display:flex; gap:0.4rem;">
                    <input id="wbs-new-phase" class="input" [ngModel]="newPhaseName()" (ngModelChange)="newPhaseName.set($event)" placeholder="Nombre de fase" />
                    <button type="button" class="btn btn-primary btn-sm" (click)="addPhase()">+ Fase</button>
                  </div>
                </div>
                <div class="field">
                  <label for="wbs-parent">Nueva subtarea en tarea padre</label>
                  <select id="wbs-parent" class="select" [ngModel]="parentTaskId()" (ngModelChange)="parentTaskId.set($event)">
                    <option value="">Raíz de fase (sin padre)</option>
                    @for (t of proj.tasks; track t.id) {
                      @if (!t.isMilestone) {
                        <option [value]="t.id">{{ t.code }} · {{ t.title }}</option>
                      }
                    }
                  </select>
                </div>
                <div class="field">
                  <label for="wbs-sub-title">Título de subtarea</label>
                  <div style="display:flex; gap:0.4rem;">
                    <input id="wbs-sub-title" class="input" [ngModel]="subTitle()" (ngModelChange)="subTitle.set($event)" placeholder="Entregable EDT" />
                    <button type="button" class="btn btn-primary btn-sm" (click)="addSubtask()">+ Añadir</button>
                  </div>
                </div>
              </div>
            </section>
          }
        </div>
      }
    } @else if (!store.loading()) {
      <app-empty-welcome />
    }
  `,
})
export class NetworkPage {
  readonly store = inject(WorkspaceStore);
  private sanitizer = inject(DomSanitizer);

  readonly tab = signal<'pert' | 'wbs'>('pert');
  readonly newPhaseName = signal('');
  readonly parentTaskId = signal('');
  readonly subTitle = signal('');
  readonly decimalDiagram = signal(true);
  readonly targetDaysInput = signal<number | null>(null);
  readonly targetDays = computed(() => this.targetDaysInput() ?? Math.ceil(this.store.schedule()?.pertSummary.criticalMeanDays ?? 0));
  readonly probability = computed(() => {
    const sched = this.store.schedule();
    const target = this.targetDays();
    return sched && sched.pertSummary.hasPertTasks && Number.isFinite(target) ? completionProbability(sched.pertSummary, target) : null;
  });

  readonly diagramSvgRaw = computed(() => {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return '';
    return this.tab() === 'pert'
      ? renderPertSvg(proj, sched, { model: this.decimalDiagram() && sched.pertSummary.hasPertTasks ? 'pert' : 'calendar' })
      : renderWbsSvg(proj, sched);
  });

  readonly diagramSvgSafe = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.diagramSvgRaw()),
  );

  computePert(o: number, m: number, p: number) {
    return computeTaskPert({ optimisticDays: o, likelyDays: m, pessimisticDays: p });
  }

  unitLabel(cal: WorkCalendar): string {
    return getDayUnitLabel(cal, true);
  }

  pathsText(paths: string[][]): string {
    const codes = new Map(this.store.activeProject()?.tasks.map((task) => [task.id, task.code]) ?? []);
    return paths.map((path) => path.map((id) => codes.get(id) ?? id).join(' → ')).join(' / ');
  }

  /**
   * Changes only the edited estimate (A-27). The others keep their values; an inconsistent triple is
   * reported and the field returns to its stored value instead of dragging M and P.
   */
  setPert(taskId: string, which: 'o' | 'm' | 'p', event: Event): void {
    const input = event.target as HTMLInputElement;
    const task = this.store.activeProject()?.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const current = task.pert ?? { optimisticDays: task.durationDays, likelyDays: task.durationDays, pessimisticDays: task.durationDays };
    const key = which === 'o' ? 'optimisticDays' : which === 'm' ? 'likelyDays' : 'pessimisticDays';
    const value = Number(input.value.replace(',', '.'));
    const next = { ...current, [key]: value };
    if (!Number.isFinite(value) || !(next.optimisticDays > 0) || next.optimisticDays > next.likelyDays ||
        next.likelyDays > next.pessimisticDays || next.pessimisticDays > 1825) {
      this.store.notify('La estimación debe cumplir 0 < O ≤ M ≤ P ≤ 1825. Corrija el valor; los demás no se han modificado.', 'error');
      input.value = String(current[key]);
      return;
    }
    void this.store.updateTask(taskId, { pert: next }, 'Cálculo PERT');
  }

  async addPhase(): Promise<void> {
    const proj = this.store.activeProject();
    const name = this.newPhaseName().trim();
    if (!proj || !name) return;
    const next = structuredClone(proj);
    next.phases.push({
      id: `ph-${Date.now().toString(36)}`,
      name,
      order: next.phases.length + 1,
      colorTag: '#162436',
    });
    this.newPhaseName.set('');
    await this.store.commitProjectUpdate(next);
  }

  async addSubtask(): Promise<void> {
    const title = this.subTitle().trim();
    if (!title) return;
    const pid = this.parentTaskId() || null;
    const proj = this.store.activeProject();
    const parent = proj?.tasks.find((t) => t.id === pid);
    if (proj && parent) {
      const impact = summaryConversionImpact(proj, parent.id);
      if (impact.becomesSummary && !window.confirm(`"${parent.title}" pasará a ser una tarea resumen: su duración (${impact.duration} d) se calculará a partir de sus subtareas.` +
        `${impact.dependencies || impact.assignments || impact.constraint ? ` Sus ${impact.dependencies} vínculos, ${impact.assignments} asignaciones${impact.constraint ? ' y su inicio mínimo' : ''} se trasladan a la nueva subtarea.` : ''} ¿Continuar?`)) return;
    }
    await this.store.addTask({
      title,
      parentId: pid,
      phaseId: parent?.phaseId,
      durationDays: 3,
    });
    this.subTitle.set('');
  }

  async exportActive(format: DiagramExportFormat): Promise<void> {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return;
    const kind = this.tab();
    const result = await this.store.attempt('No se pudo exportar el diagrama', () => exportDiagram(
      this.diagramSvgRaw(),
      format,
      `chronos-${kind}-${proj.code.toLowerCase()}`,
      {
        projectName: proj.name,
        diagramTitle: kind === 'pert' ? 'Red PERT y Precedencias' : 'Estructura de Desglose del Trabajo (EDT/WBS)',
        subtitle: `${proj.tasks.length} tareas · Duracion CPM ${sched.totalWorkingDays} dias`,
        footerNote: 'Generado localmente con Chronos. Estimaciones PERT orientativas.',
      },
    ));
    if (result) this.store.notify(result.kind === 'zip'
      ? `El diagrama ocupa ${result.pages} imágenes: se ha descargado un ZIP (${result.filename}).`
      : `Diagrama exportado: ${result.filename}${result.pages > 1 ? ` (${result.pages} páginas)` : ''}.`);
  }
}
