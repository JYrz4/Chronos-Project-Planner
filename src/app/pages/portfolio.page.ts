import { Component, ElementRef, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { decimalPlaces, observations } from '../../../engine/management-economics.js';
import { totalsByCurrency } from '../../../engine/management-planning.js';
import {
  aggregatePortfolioByCurrency,
  formatMinorCurrency,
} from '../../../engine/portfolio-economics.js';
import type { MultiProjectInputProject } from '../../../engine/portfolio-scheduler.js';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import type {
  CoordinatedTransactionResult,
  ExternalDependencyRecord,
  ExternalDependencyType,
  MultiProjectConflict,
  MultiProjectFeasibilityStatus,
  MultiProjectProposal,
  MultiProjectScheduleResult,
  MultiProjectTaskTiming,
  PortfolioHistoryEntry,
  PortfolioProjectSummary,
  PortfolioRecord,
  ProgramRecord,
} from '../../../engine/portfolio-types.js';
import type { ChronosProject } from '../../../engine/types.js';
import { ApiError, ApiService } from '../services/api.service';
import { AsyncDraftJournal, IndexedDbDraftBackend } from '../services/async-drafts.js';
import type { EmergencyDraft } from '../services/drafts.js';
import { MULTI_PROJECT_CANCELLED, MultiProjectWorkerService } from '../services/multi-project-worker.service';
import { WorkspaceStore } from '../services/workspace.store';
import { PortfolioPoolsPanelComponent } from './portfolio-pools-panel.component';
import { PortfolioEconomicsPanelComponent } from './portfolio-economics-panel.component';

type ScopeFilter =
  | { kind: 'all' }
  | { kind: 'unassigned' }
  | { kind: 'portfolio'; id: string }
  | { kind: 'program'; id: string };

interface TimelineBar {
  projectId: string;
  name: string;
  startX: number;
  width: number;
  startDate: string;
  endDate: string;
  y: number;
  simulated: boolean;
  conflict: boolean;
}

interface LegacyPortfolioRow {
  id: string;
  name: string;
  minute: boolean;
  program: string | undefined;
  group: string | undefined;
  priority: number | undefined;
  state: string;
  issues: number | string;
  status: string;
  deadline: string;
  milestone: string;
  currency: string | undefined;
  actual: number | null;
  simulated: boolean;
}

interface TaskOption {
  id: string;
  title: string;
}

interface MultiTimelineBar {
  key: string;
  x: number;
  width: number;
  critical: boolean;
  deadlineMissed: boolean;
}

interface MultiTimelineRow {
  projectId: string;
  name: string;
  y: number;
  startX: number;
  width: number;
  startLocal: string;
  finishLocal: string;
  critical: boolean;
  bars: MultiTimelineBar[];
}

interface MultiTimelineView {
  height: number;
  startLabel: string;
  endLabel: string;
  rows: MultiTimelineRow[];
  truncated: boolean;
}

interface MultiEconomicChip {
  currency: string;
  actualMinor: string | null;
  budgetMinor: string | null;
  actualKnown: number;
  actualUnknown: number;
  budgetKnown: number;
  budgetUnknown: number;
}

interface MultiTaskRowView {
  index: number;
  timing: MultiProjectTaskTiming;
}

type NoticeKind = 'ok' | 'error' | 'info';

@Component({
  standalone: true,
  imports: [RouterLink, PortfolioPoolsPanelComponent, PortfolioEconomicsPanelComponent],
  styleUrls: ['./management.page.css', './portfolio.page.css'],
  template: `
    <div class="container page-shell pf-shell">
      <header class="pf-header">
        <div>
          <h1 class="page-title">Carteras y programas</h1>
          <p class="pf-subtitle">
            Arquitectura persistente SQLite · Rev. estructura {{ structureRevision() }}
            · Cada proyecto mantiene su cronograma, revisiones e historial independientes.
          </p>
        </div>
        <div class="pf-header-actions">
          <button class="btn btn-sm" type="button" (click)="refresh()" [disabled]="loading()">Actualizar</button>
          <button class="btn btn-sm" type="button" (click)="undoLast()" [disabled]="!canUndo() || loading()">Deshacer cambio</button>
          <button class="btn btn-sm" type="button" (click)="exportPackage('structure-only')">Exportar estructura</button>
          <button class="btn btn-sm" type="button" (click)="exportPackage('full')">Exportar cartera (.json)</button>
          <label class="btn btn-sm" style="cursor:pointer;">
            Importar paquete
            <input type="file" accept=".json,application/json" style="display:none;" (change)="onImportFile($event)">
          </label>
          <a class="btn btn-sm" routerLink="/workspaces">Inicio</a>
        </div>
      </header>

      @if (notice()) {
        <div class="pf-banner" [class.pf-banner-error]="noticeKind() === 'error'" [class.pf-banner-ok]="noticeKind() === 'ok'">
          {{ notice() }}
        </div>
      }

      <section class="pf-kpis" aria-label="Resumen de cartera">
        <div class="pf-kpi">
          <span class="pf-kpi-label">Proyectos visibles</span>
          <span class="pf-kpi-value">{{ filtered().length }}</span>
        </div>
        <div class="pf-kpi">
          <span class="pf-kpi-label">Carteras</span>
          <span class="pf-kpi-value">{{ portfolios().length }}</span>
        </div>
        <div class="pf-kpi">
          <span class="pf-kpi-label">Programas</span>
          <span class="pf-kpi-value">{{ programs().length }}</span>
        </div>
        <div class="pf-kpi">
          <span class="pf-kpi-label">Sin asignar</span>
          <span class="pf-kpi-value">{{ unassignedCount() }}</span>
        </div>
        <div class="pf-kpi">
          <span class="pf-kpi-label">Incidencias abiertas</span>
          <span class="pf-kpi-value">{{ openIssuesTotal() }}</span>
        </div>
      </section>

      <div class="pf-layout">
        <aside class="card pf-tree" aria-label="Explorador de carteras">
          <h2 style="margin:0 0 0.25rem; font-size:1rem;">Explorador</h2>

          <button class="pf-tree-btn" [class.active]="scope().kind === 'all'" type="button" (click)="setScope({ kind: 'all' })">
            <span>Todos los proyectos</span>
            <span class="pf-tree-badge">{{ summaries().length }}</span>
          </button>
          <button class="pf-tree-btn" [class.active]="scope().kind === 'unassigned'" type="button" (click)="setScope({ kind: 'unassigned' })">
            <span>Independientes (sin cartera)</span>
            <span class="pf-tree-badge">{{ unassignedCount() }}</span>
          </button>

          <div class="pf-tree-section">
            @for (pf of portfolios(); track pf.id) {
              <div style="display:flex; gap:0.25rem; align-items:center;">
                <button class="pf-tree-btn" [class.active]="scope().kind === 'portfolio' && scopeId() === pf.id" type="button" (click)="setScope({ kind: 'portfolio', id: pf.id })">
                  <span>{{ pf.name }}</span>
                  <span class="pf-tree-badge">{{ countInPortfolio(pf.id) }}</span>
                </button>
                <button class="btn btn-sm" type="button" title="Eliminar cartera (conserva proyectos)" (click)="removePortfolio(pf)">×</button>
              </div>
              <div class="pf-tree-children">
                @for (pg of programsByPortfolio(pf.id); track pg.id) {
                  <div style="display:flex; gap:0.25rem; align-items:center;">
                    <button class="pf-tree-btn" [class.active]="scope().kind === 'program' && scopeId() === pg.id" type="button" (click)="setScope({ kind: 'program', id: pg.id })">
                      <span>{{ programIndent(pg) }}{{ pg.name }}</span>
                      <span class="pf-tree-badge">{{ countInProgram(pg.id) }}</span>
                    </button>
                    <button class="btn btn-sm" type="button" title="Eliminar programa (conserva proyectos)" (click)="removeProgram(pg)">×</button>
                  </div>
                }
              </div>
            } @empty {
              <p class="pf-small" style="margin:0.35rem 0;">Sin carteras creadas todavía.</p>
            }
          </div>

          <hr style="border:none; border-top:1px solid var(--border, #e2e8f0); margin:0.4rem 0;">

          <form (submit)="$event.preventDefault(); addPortfolio()" class="pf-field">
            <strong>Nueva cartera</strong>
            <input class="input" type="text" placeholder="Ej. Transformación 2027" [value]="newPortfolioName()" (input)="newPortfolioName.set(inputVal($event))" aria-label="Nombre de nueva cartera">
            <button class="btn btn-sm" type="submit" [disabled]="!newPortfolioName().trim()">Crear cartera</button>
          </form>

          @if (portfolios().length) {
            <form (submit)="$event.preventDefault(); addProgram()" class="pf-field" style="margin-top:0.35rem;">
              <strong>Nuevo programa</strong>
              <select class="input" aria-label="Cartera del programa" [value]="newProgramPortfolioId()" (change)="newProgramPortfolioId.set(inputVal($event))">
                @for (pf of portfolios(); track pf.id) { <option [value]="pf.id">{{ pf.name }}</option> }
              </select>
              <select class="input" aria-label="Programa padre opcional" [value]="newProgramParentId()" (change)="newProgramParentId.set(inputVal($event))">
                <option value="">Raíz de cartera</option>
                @for (pg of programsByPortfolio(newProgramPortfolioId()); track pg.id) { <option [value]="pg.id">{{ pg.name }}</option> }
              </select>
              <input class="input" type="text" placeholder="Nombre del programa" [value]="newProgramName()" (input)="newProgramName.set(inputVal($event))" aria-label="Nombre de nuevo programa">
              <button class="btn btn-sm" type="submit" [disabled]="!newProgramName().trim() || !newProgramPortfolioId()">Crear programa</button>
            </form>
          }
        </aside>

        <main class="pf-main">
          <section class="card">
            <div class="pf-toolbar">
              <div class="pf-tabs" role="tablist">
                <button class="pf-tab" [class.active]="tab() === 'overview'" type="button" role="tab" (click)="tab.set('overview')">Proyectos</button>
                <button class="pf-tab" [class.active]="tab() === 'timeline'" type="button" role="tab" (click)="tab.set('timeline')">Línea temporal</button>
                <button class="pf-tab" [class.active]="tab() === 'multi'" type="button" role="tab" (click)="setTab('multi')">Plan multiproyecto</button>
                <button class="pf-tab" [class.active]="tab() === 'pools'" type="button" role="tab" (click)="setTab('pools')">Recursos compartidos</button>
                <button class="pf-tab" [class.active]="tab() === 'economics'" type="button" role="tab" (click)="tab.set('economics')">Economía</button>
                <button class="pf-tab" [class.active]="tab() === 'history'" type="button" role="tab" (click)="tab.set('history')">Historial ({{ history().length }})</button>
              </div>
              <div class="pf-filters">
                <input class="input" type="search" placeholder="Buscar proyecto…" [value]="search()" (input)="search.set(inputVal($event)); offset.set(0)" aria-label="Buscar proyecto">
                <label class="check"><input type="checkbox" [checked]="showArchived()" (change)="showArchived.set(!showArchived()); offset.set(0)"> Archivados</label>
                <label class="check"><input type="checkbox" [checked]="onlyIssues()" (change)="onlyIssues.set(!onlyIssues()); offset.set(0)"> Con incidencias</label>
              </div>
            </div>

            @if (tab() === 'overview') {
              <div class="scrollable" style="margin-top:0.75rem;">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>Proyecto</th>
                      <th>Ubicación</th>
                      <th>Estado</th>
                      <th>Motor</th>
                      <th>Fechas</th>
                      <th>Incidencias</th>
                      <th>Gasto registrado</th>
                      <th>Organización</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of visible(); track row.projectId) {
                      <tr>
                        <th scope="row">
                          <button class="btn btn-sm" type="button" [attr.aria-label]="'Abrir ' + row.name" (click)="openProject(row)">{{ row.name }}</button>
                          @if (row.category === 'simulation') { <span class="pf-pill pf-pill-sim" style="margin-left:0.35rem;">Simulación</span> }
                        </th>
                        <td>
                          <div>{{ portfolioName(row.membership?.portfolioId ?? null) }}</div>
                          @if (row.membership?.programId) { <div class="pf-small">{{ programName(row.membership?.programId ?? null) }}</div> }
                        </td>
                        <td>
                          {{ statusLabel(row.status) }}
                          @if (row.hasScheduleConflicts) { <span class="pf-pill pf-pill-warn">Excede plazo</span> }
                        </td>
                        <td><span class="pf-small">{{ row.engine }}</span></td>
                        <td class="pf-small">{{ row.startDate || '—' }} → {{ row.endDate || '—' }}</td>
                        <td>{{ row.openIssuesCount }}</td>
                        <td class="pf-small">{{ row.currency ? money(row.actualMinor, row.currency) : '—' }}</td>
                        <td>
                          <div class="pf-row-actions">
                            <select class="input" style="max-width:140px;" [value]="row.membership?.portfolioId || ''" (change)="moveToPortfolio(row.projectId, inputVal($event))" aria-label="Asignar cartera">
                              <option value="">Sin cartera</option>
                              @for (pf of portfolios(); track pf.id) { <option [value]="pf.id">{{ pf.name }}</option> }
                            </select>
                            @if (row.membership?.portfolioId && programsByPortfolio(row.membership!.portfolioId).length) {
                              <select class="input" style="max-width:140px;" [value]="row.membership?.programId || ''" (change)="moveToProgram(row, inputVal($event))" aria-label="Asignar programa">
                                <option value="">Raíz</option>
                                @for (pg of programsByPortfolio(row.membership!.portfolioId); track pg.id) { <option [value]="pg.id">{{ pg.name }}</option> }
                              </select>
                            }
                          </div>
                        </td>
                      </tr>
                    } @empty {
                      <tr><td colspan="8">Sin proyectos para este filtro.</td></tr>
                    }
                  </tbody>
                </table>
              </div>

              @if (currencyTotals().length) {
                <div class="pf-money-grid" aria-label="Totales exactos por divisa">
                  @for (ct of currencyTotals(); track ct.currency) {
                    <div class="pf-money-chip">
                      <strong>{{ ct.currency }}</strong>: {{ money(ct.totalMinor, ct.currency) }}
                      <span class="pf-small">({{ ct.knownCount }} con dato@if (ct.unknownCount) { , {{ ct.unknownCount }} sin dato })</span>
                    </div>
                  }
                </div>
                <p class="pf-small" style="margin:0.4rem 0 0;">
                  Totales en unidades mínimas exactas (BigInt), separados por divisa y excluyendo simulaciones. Sin conversión implícita de divisas.
                </p>
              }

              <div class="toolbar" style="margin-top:0.75rem;">
                <button class="btn btn-sm" type="button" [disabled]="offset() === 0" (click)="offset.set(offset() - 24)">Anteriores</button>
                <span class="pf-small">{{ filtered().length }} proyecto(s)</span>
                <button class="btn btn-sm" type="button" [disabled]="offset() + 24 >= filtered().length" (click)="offset.set(offset() + 24)">Siguientes</button>
              </div>
            }

            @if (tab() === 'timeline') {
              <div style="margin-top:0.75rem;">
                <p class="pf-timeline-note">
                  Vista general de cronogramas individuales (sin ruta crítica inter-proyecto; las dependencias externas están reservadas para CHR-206-B).
                </p>
                @if (timelineBars().length) {
                  <div class="pf-timeline-wrap">
                    <svg [attr.viewBox]="'0 0 820 ' + (timelineBars().length * 38 + 36)" width="100%" style="min-width:640px; display:block;" role="img" aria-label="Línea temporal individual de proyectos">
                      <rect x="0" y="0" width="820" [attr.height]="timelineBars().length * 38 + 36" fill="transparent"></rect>
                      <text x="210" y="18" font-size="11" fill="currentColor" opacity="0.7">{{ timelineRange().min }}</text>
                      <text x="810" y="18" font-size="11" fill="currentColor" opacity="0.7" text-anchor="end">{{ timelineRange().max }}</text>
                      <line x1="210" y1="24" x2="810" y2="24" stroke="currentColor" opacity="0.2"></line>
                      @for (bar of timelineBars(); track bar.projectId) {
                        <text x="6" [attr.y]="bar.y + 16" font-size="12" fill="currentColor">{{ bar.name.slice(0, 26) }}</text>
                        <rect
                          [attr.x]="bar.startX"
                          [attr.y]="bar.y + 4"
                          [attr.width]="bar.width"
                          height="18"
                          rx="4"
                          [attr.fill]="bar.conflict ? '#d97706' : bar.simulated ? '#7c3aed' : '#2563eb'"
                          opacity="0.88"
                        ></rect>
                        <text [attr.x]="bar.startX + 4" [attr.y]="bar.y + 33" font-size="10" fill="currentColor" opacity="0.65">{{ bar.startDate }} → {{ bar.endDate }}</text>
                      }
                    </svg>
                  </div>
                } @else {
                  <p class="pf-small">No hay proyectos visibles con fechas de inicio/fin registradas.</p>
                }
              </div>
            }

            @if (tab() === 'multi') {
              <div class="pf-multi" style="margin-top:0.75rem;">
                <section class="pf-multi-section" aria-label="Dependencias externas persistentes">
                  <div class="pf-toolbar">
                    <h2 class="pf-section-title">Dependencias externas persistentes</h2>
                    <div class="pf-row-actions">
                      <button class="btn btn-sm" type="button" (click)="reconcileExternalLinks()" [disabled]="multiBusy()">Reconciliar enlaces</button>
                    </div>
                  </div>
                  <p class="pf-small" style="margin:0.25rem 0 0.5rem;">
                    Vínculos permanentes entre tareas de proyectos distintos (FS/SS/FF/SF, desfase con signo).
                    Rev. enlaces {{ externalLinksRevision() }}. Los enlaces nunca se emparejan por nombre, código ni posición.
                  </p>

                  @if (staleOrBrokenLinks().length) {
                    <div class="pf-banner pf-banner-warn" role="status">
                      <strong>{{ staleOrBrokenLinks().length }} enlace(s) externo(s) requieren atención:</strong>
                      @for (dep of staleOrBrokenLinks(); track dep.id) {
                        <span class="pf-pill pf-pill-warn" style="margin:0.15rem 0.25rem 0 0;">{{ statusLabelExternal(dep.status) }} · {{ projectLabel(dep.sourceProjectId) }} → {{ projectLabel(dep.targetProjectId) }}</span>
                      }
                    </div>
                  }

                  <div class="scrollable" style="margin-top:0.5rem;">
                    <table class="data-table pf-ext-table" aria-label="Dependencias externas">
                      <thead>
                        <tr>
                          <th>Origen</th><th>Destino</th><th>Tipo</th><th>Desfase</th><th>Calendario</th><th>Estado</th><th>Notas</th><th>Acciones</th>
                        </tr>
                      </thead>
                      <tbody>
                        @for (dep of externalLinks(); track dep.id) {
                          <tr [attr.data-dep-id]="dep.id" [attr.data-dep-status]="dep.status">
                            <td>{{ projectLabel(dep.sourceProjectId) }}<div class="pf-small">{{ taskLabel(dep.sourceProjectId, dep.sourceTaskId) }}</div></td>
                            <td>{{ projectLabel(dep.targetProjectId) }}<div class="pf-small">{{ taskLabel(dep.targetProjectId, dep.targetTaskId) }}</div></td>
                            <td>{{ dep.type }}</td>
                            <td>{{ formatLag(dep.lagMinutes) }}<div class="pf-small">{{ dep.lagBasis === 'working' ? 'laborable' : 'transcurrido' }}</div></td>
                            <td>{{ dep.lagBasis === 'working' ? (dep.lagCalendar === 'source' ? 'origen' : 'destino') : '—' }}</td>
                            <td>
                              <span class="pf-pill" [class.pf-pill-ok]="dep.status === 'valid'" [class.pf-pill-warn]="dep.status === 'stale' || dep.status === 'suspended'" [class.pf-pill-error]="dep.status === 'broken'">{{ statusLabelExternal(dep.status) }}</span>
                              @if (dep.statusReason) { <div class="pf-small">{{ dep.statusReason }}</div> }
                            </td>
                            <td class="pf-small">{{ dep.notes || '—' }}</td>
                            <td>
                              <div class="pf-row-actions">
                                @if (dep.status === 'valid') {
                                  <button class="btn btn-sm" type="button" [attr.aria-label]="'Suspender ' + dep.id" (click)="suspendExternalLink(dep)" [disabled]="multiBusy()">Suspender</button>
                                }
                                @if (dep.status === 'suspended' || dep.status === 'stale') {
                                  <button class="btn btn-sm" type="button" [attr.aria-label]="'Reactivar ' + dep.id" (click)="reactivateExternalLink(dep)" [disabled]="multiBusy()">{{ dep.status === 'stale' || lineageMismatch(dep) ? 'Reconfirmar y reactivar' : 'Reactivar' }}</button>
                                }
                                <button class="btn btn-sm" type="button" [attr.aria-label]="'Eliminar ' + dep.id" (click)="removeExternalLink(dep)" [disabled]="multiBusy()">Eliminar</button>
                              </div>
                            </td>
                          </tr>
                        } @empty {
                          <tr><td colspan="8">Sin dependencias externas registradas.</td></tr>
                        }
                      </tbody>
                    </table>
                  </div>

                  <form class="pf-form-grid" style="margin-top:0.6rem;" (submit)="$event.preventDefault(); addExternalLink()" aria-label="Nueva dependencia externa">
                    <label class="pf-field">Proyecto origen
                      <select class="input" aria-label="Proyecto origen" (change)="onExtProjectChange('source', inputVal($event))">
                        <option value="" [selected]="!extSourceProject()">Selecciona…</option>
                        @for (p of multiPlanProjects(); track p.id) { <option [value]="p.id" [selected]="p.id === extSourceProject()">{{ p.name }}</option> }
                      </select>
                    </label>
                    <label class="pf-field">Tarea origen
                      <select class="input" aria-label="Tarea origen" (change)="extSourceTask.set(inputVal($event))">
                        <option value="" [selected]="!extSourceTask()">Selecciona…</option>
                        @for (t of sourceTaskOptions(); track t.id) { <option [value]="t.id" [selected]="t.id === extSourceTask()">{{ t.title }}</option> }
                      </select>
                    </label>
                    <label class="pf-field">Proyecto destino
                      <select class="input" aria-label="Proyecto destino" (change)="onExtProjectChange('target', inputVal($event))">
                        <option value="" [selected]="!extTargetProject()">Selecciona…</option>
                        @for (p of multiPlanProjects(); track p.id) { <option [value]="p.id" [selected]="p.id === extTargetProject()">{{ p.name }}</option> }
                      </select>
                    </label>
                    <label class="pf-field">Tarea destino
                      <select class="input" aria-label="Tarea destino" (change)="extTargetTask.set(inputVal($event))">
                        <option value="" [selected]="!extTargetTask()">Selecciona…</option>
                        @for (t of targetTaskOptions(); track t.id) { <option [value]="t.id" [selected]="t.id === extTargetTask()">{{ t.title }}</option> }
                      </select>
                    </label>
                    <label class="pf-field">Tipo
                      <select class="input" aria-label="Tipo de dependencia" (change)="onExtTypeChange(inputVal($event))">
                        <option value="FS" [selected]="extType() === 'FS'">FS (fin → inicio)</option>
                        <option value="SS" [selected]="extType() === 'SS'">SS (inicio → inicio)</option>
                        <option value="FF" [selected]="extType() === 'FF'">FF (fin → fin)</option>
                        <option value="SF" [selected]="extType() === 'SF'">SF (inicio → fin)</option>
                      </select>
                    </label>
                    <label class="pf-field">Desfase (min, con signo)
                      <input class="input" type="number" step="1" aria-label="Desfase en minutos" [value]="extLag()" (input)="extLag.set(numberVal($event))">
                    </label>
                    <label class="pf-field">Base del desfase
                      <select class="input" aria-label="Base del desfase" (change)="onExtLagBasisChange(inputVal($event))">
                        <option value="working" [selected]="extLagBasis() === 'working'">Laborable</option>
                        <option value="elapsed" [selected]="extLagBasis() === 'elapsed'">Transcurrido</option>
                      </select>
                    </label>
                    <label class="pf-field">Calendario del desfase
                      <select class="input" aria-label="Calendario del desfase" [disabled]="extLagBasis() !== 'working'" (change)="extLagCalendar.set(inputVal($event) === 'target' ? 'target' : 'source')">
                        <option value="source" [selected]="extLagCalendar() === 'source'">Calendario origen</option>
                        <option value="target" [selected]="extLagCalendar() === 'target'">Calendario destino</option>
                      </select>
                    </label>
                    <label class="pf-field">Notas
                      <input class="input" type="text" aria-label="Notas de la dependencia" maxlength="500" [value]="extNotes()" (input)="extNotes.set(inputVal($event))">
                    </label>
                    <div class="pf-field" style="align-self:end;">
                      <button class="btn btn-sm" type="submit" [disabled]="multiBusy() || !canCreateExternalLink()">Crear dependencia</button>
                    </div>
                  </form>
                </section>

                <section class="pf-multi-section" aria-label="Planificación multiproyecto">
                  <div class="pf-toolbar">
                    <h2 class="pf-section-title">Plan multiproyecto</h2>
                    <div class="pf-row-actions">
                      <button class="btn btn-sm" type="button" (click)="computeMultiProject()" [disabled]="multiBusy()">Calcular plan multiproyecto</button>
                      <button class="btn btn-sm" type="button" (click)="generateMultiProposal()" [disabled]="multiBusy()">Generar propuesta</button>
                      @if (multiRunning()) {
                        <button class="btn btn-sm" type="button" (click)="cancelMultiProject()">Cancelar cálculo</button>
                      }
                    </div>
                  </div>
                  <p class="pf-small" style="margin:0.25rem 0 0.5rem;">
                    Grafo global con dependencias internas y externas, ciclos entre proyectos, calendarios y husos IANA heterogéneos,
                    tareas divididas, recurrencias materializadas, direcciones mixtas y ruta crítica real (no solo la tarea que termina más tarde).
                    Recursos locales independientes; sin pools compartidos (CHR-206-C).
                  </p>

                  @if (multiProgress(); as progress) {
                    <div class="pf-progress" role="status" aria-live="polite">
                      <span class="pf-small">Fase: {{ phaseLabel(progress.phase) }} · {{ progress.percent }}%</span>
                      <div class="pf-progress-track" role="progressbar" [attr.aria-valuenow]="progress.percent" aria-valuemin="0" aria-valuemax="100" [attr.aria-label]="'Progreso del cálculo multiproyecto: ' + phaseLabel(progress.phase)">
                        <div class="pf-progress-fill" [style.width.%]="progress.percent"></div>
                      </div>
                    </div>
                  }

                  @if (multiError()) {
                    <div class="pf-banner pf-banner-error" role="alert">{{ multiError() }}</div>
                  }

                  @if (multiSchedule(); as schedule) {
                    <div class="pf-multi-summary" aria-label="Resumen del plan multiproyecto">
                      <span class="pf-pill" [class.pf-pill-ok]="schedule.status === 'feasible'" [class.pf-pill-warn]="schedule.status === 'infeasible' || schedule.status === 'limit-exceeded'" [class.pf-pill-error]="schedule.status === 'cycle' || schedule.status === 'canceled'">{{ multiStatusLabel(schedule.status) }}</span>
                      <span class="pf-small">{{ schedule.projectCount }} proyecto(s) · {{ schedule.taskCount }} tarea(s) · {{ schedule.activeExternalLinks }} enlace(s) activo(s) · {{ schedule.suspendedExternalLinks }} suspendido(s) · {{ schedule.staleOrBrokenLinks }} obsoleto(s)/roto(s)</span>
                      @if (multiScheduleStale()) {
                        <span class="pf-pill pf-pill-warn">Desactualizado: cambió la revisión de enlaces</span>
                      }
                    </div>
                    <p class="pf-small" style="margin:0.3rem 0;">
                      Componentes: {{ schedule.diagnostics.componentsCount }} · Días visitados: {{ schedule.diagnostics.daysVisited }} / {{ schedule.diagnostics.budgetLimit }} · Duración: {{ schedule.diagnostics.durationMs }} ms
                      @if (schedule.diagnostics.notes.length) { · {{ schedule.diagnostics.notes.join(' ') }} }
                    </p>

                    @if (schedule.conflicts.length) {
                      <div class="pf-multi-block">
                        <h3 class="pf-section-subtitle">Conflictos y diagnósticos ({{ schedule.conflicts.length }})</h3>
                        <ul class="pf-conflict-list" aria-label="Conflictos del plan multiproyecto">
                          @for (c of schedule.conflicts; track $index) {
                            <li class="pf-conflict-item" [class.pf-conflict-error]="c.severity === 'error'">
                              <span class="pf-pill" [class.pf-pill-error]="c.severity === 'error'" [class.pf-pill-warn]="c.severity !== 'error'">{{ conflictKindLabel(c.kind) }} · {{ c.severity === 'error' ? 'Error' : 'Aviso' }}</span>
                              <span>{{ c.message }}</span>
                            </li>
                          }
                        </ul>
                      </div>
                    }

                    @if (schedule.cycle; as cycle) {
                      <div class="pf-banner pf-banner-error" role="alert">
                        <strong>Ciclo global detectado:</strong> {{ cycle.message }}
                        <ol class="pf-cycle-steps">
                          @for (step of cycle.steps; track $index) {
                            <li>{{ step.projectName }} · {{ step.taskTitle }} — {{ step.linkScope === 'external' ? 'externo' : 'interno' }} {{ step.type }} ({{ step.linkId }})</li>
                          }
                        </ol>
                      </div>
                    }

                    @if (schedule.criticalChains.length) {
                      <div class="pf-multi-block">
                        <h3 class="pf-section-subtitle">Cadenas críticas ({{ schedule.criticalChains.length }})</h3>
                        <ul class="pf-chain-list" aria-label="Cadenas críticas multiproyecto">
                          @for (chain of criticalChainsView(); track $index) {
                            <li class="pf-chain-item">{{ chain }}</li>
                          }
                        </ul>
                      </div>
                    }

                    @if (multiTimeline().rows.length) {
                      <div class="pf-multi-block">
                        <h3 class="pf-section-subtitle">Línea temporal multiproyecto</h3>
                        <div class="pf-timeline-wrap">
                          <svg [attr.viewBox]="'0 0 1000 ' + multiTimeline().height" width="100%" style="min-width:760px; display:block;" role="img" aria-label="Línea temporal multiproyecto con ruta crítica">
                            <line x1="190" y1="14" x2="990" y2="14" stroke="currentColor" opacity="0.2"></line>
                            <text x="190" y="10" font-size="10" fill="currentColor" opacity="0.7">{{ multiTimeline().startLabel }}</text>
                            <text x="990" y="10" font-size="10" fill="currentColor" opacity="0.7" text-anchor="end">{{ multiTimeline().endLabel }}</text>
                            @for (row of multiTimeline().rows; track row.projectId) {
                              <text x="6" [attr.y]="row.y + 17" font-size="11" fill="currentColor">{{ row.name.slice(0, 28) }}</text>
                              <rect [attr.x]="row.startX" [attr.y]="row.y + 5" [attr.width]="row.width" height="14" rx="3" [attr.fill]="row.critical ? '#dc2626' : '#2563eb'" opacity="0.28"></rect>
                              @for (bar of row.bars; track bar.key) {
                                <rect [attr.x]="bar.x" [attr.y]="row.y + 8" [attr.width]="bar.width" height="8" rx="2" [attr.fill]="bar.critical ? '#dc2626' : bar.deadlineMissed ? '#d97706' : '#2563eb'" opacity="0.9"></rect>
                              }
                            }
                          </svg>
                        </div>
                        <p class="pf-legend pf-small">
                          <span class="pf-legend-swatch pf-legend-critical"></span> Crítica
                          <span class="pf-legend-swatch pf-legend-normal"></span> No crítica
                          <span class="pf-legend-swatch pf-legend-deadline"></span> Plazo incumplido
                          @if (multiTimeline().truncated) { · Vista limitada a las primeras 400 tareas }
                        </p>
                      </div>
                    }

                    <div class="pf-multi-block">
                      <h3 class="pf-section-subtitle">Tareas niveladas ({{ schedule.timings.length }})</h3>
                      <div class="pf-vtable" role="table" aria-label="Tareas del plan multiproyecto" [attr.aria-rowcount]="schedule.timings.length + 1">
                        <div class="pf-vrow pf-vhead" role="row">
                          <span role="columnheader">Proyecto · tarea</span>
                          <span role="columnheader">Inicio → fin (local)</span>
                          <span role="columnheader">ES · EF</span>
                          <span role="columnheader">LS · LF</span>
                          <span role="columnheader" title="Holgura total · holgura libre">Holgura T · L</span>
                          <span role="columnheader">Crítica · plazo</span>
                          <span role="columnheader">Impulsoras</span>
                        </div>
                        <div #multiScroll class="pf-vscroll" (scroll)="onMultiTableScroll($event)" tabindex="0" [attr.aria-label]="'Desplazar tabla de tareas (' + visibleMultiTasks().length + ' de ' + schedule.timings.length + ' visibles)'">
                          <div class="pf-vspacer" [style.height.px]="multiTopSpacer()" aria-hidden="true"></div>
                          @for (row of visibleMultiTasks(); track row.timing.key) {
                            <div class="pf-vrow" role="row" [attr.aria-rowindex]="row.index + 2" [class.pf-vrow-critical]="row.timing.critical" [class.pf-vrow-deadline]="row.timing.deadlineMissed">
                              <span role="cell" class="pf-vcell-main">{{ row.timing.projectName }}<div class="pf-small">{{ row.timing.taskTitle }}{{ row.timing.summary ? ' (resumen)' : '' }}{{ row.timing.milestone ? ' (hito)' : '' }}{{ row.timing.manual ? ' (manual)' : '' }}</div></span>
                              <span role="cell" class="pf-small">{{ row.timing.startLocal.replace('T', ' ') }}<div class="pf-small">→ {{ row.timing.endLocal.replace('T', ' ') }}</div></span>
                              <span role="cell" class="pf-small">{{ formatInstant(row.timing.timeZone, row.timing.earlyStart) }}<div class="pf-small">{{ formatInstant(row.timing.timeZone, row.timing.earlyEnd) }}</div></span>
                              <span role="cell" class="pf-small">{{ row.timing.lateStart === null ? '—' : formatInstant(row.timing.timeZone, row.timing.lateStart) }}<div class="pf-small">{{ row.timing.lateEnd === null ? '—' : formatInstant(row.timing.timeZone, row.timing.lateEnd) }}</div></span>
                              <span role="cell" class="pf-small">{{ formatDuration(row.timing.totalFloatMinutes) }}<div class="pf-small">{{ formatDuration(row.timing.freeFloatMinutes) }}</div></span>
                              <span role="cell" class="pf-small">
                                @if (row.timing.critical) { <span class="pf-pill pf-pill-critical">Crítica</span> }
                                @if (row.timing.negativeFloat) { <span class="pf-pill pf-pill-error">Holgura negativa</span> }
                                @if (row.timing.deadlineMissed) { <span class="pf-pill pf-pill-warn">Plazo incumplido</span> }
                              </span>
                              <span role="cell" class="pf-small" [attr.title]="row.timing.drivingLinkIds.join(', ') + (row.timing.reasons.length ? ' — ' + row.timing.reasons.join(' · ') : '')">{{ row.timing.drivingLinkIds.length }} enlace(s)<div class="pf-small">{{ row.timing.reasons.join(' · ') || '—' }}</div></span>
                            </div>
                          }
                          <div class="pf-vspacer" [style.height.px]="multiBottomSpacer()" aria-hidden="true"></div>
                        </div>
                      </div>
                      @if (schedule.timings.length > visibleMultiTasks().length || multiTableOffset() > 0) {
                        <p class="pf-small" style="margin:0.25rem 0 0;">Filas {{ multiTableOffset() + 1 }}–{{ multiTableOffset() + visibleMultiTasks().length }} de {{ schedule.timings.length }} (tabla virtualizada; desplázate para ver el resto).</p>
                      }
                    </div>

                    @if (schedule.shifts.length) {
                      <div class="pf-multi-block">
                        <h3 class="pf-section-subtitle">Desplazamientos frente al plan individual ({{ schedule.shifts.length }})</h3>
                        <div class="scrollable">
                          <table class="data-table pf-shift-table" aria-label="Desplazamientos por dependencias externas">
                            <thead>
                              <tr><th>Proyecto</th><th>Tarea</th><th>Antes</th><th>Después</th><th>Δ inicio</th><th>Δ fin</th><th>Crítica</th><th>Plazo</th></tr>
                            </thead>
                            <tbody>
                              @for (shift of schedule.shifts; track $index) {
                                <tr>
                                  <td>{{ shift.projectName }}</td>
                                  <td>{{ shift.taskTitle }}</td>
                                  <td class="pf-small">{{ shift.beforeLocal ? shift.beforeLocal.replace('T', ' ') : 'Sin fecha previa' }}</td>
                                  <td class="pf-small">{{ shift.afterLocal.replace('T', ' ') }}</td>
                                  <td>{{ formatDelta(shift.deltaStartMinutes) }}</td>
                                  <td>{{ formatDelta(shift.deltaEndMinutes) }}</td>
                                  <td>@if (shift.critical) { <span class="pf-pill pf-pill-critical">Crítica</span> } @else { — }</td>
                                  <td>@if (shift.deadlineMissed) { <span class="pf-pill pf-pill-warn">Incumplido</span> } @else { — }</td>
                                </tr>
                              }
                            </tbody>
                          </table>
                        </div>
                      </div>
                    }

                    @if (multiEconomics().length) {
                      <div class="pf-multi-block">
                        <h3 class="pf-section-subtitle">Efecto económico (histórico preservado, sin conversión de divisas)</h3>
                        <div class="pf-money-grid" aria-label="Totales económicos multiproyecto por divisa">
                          @for (chip of multiEconomics(); track chip.currency) {
                            <div class="pf-money-chip">
                              <strong>{{ chip.currency }}</strong> · Gasto registrado: {{ money(chip.actualMinor, chip.currency) }}
                              <span class="pf-small">({{ chip.actualKnown }} con dato@if (chip.actualUnknown) { , {{ chip.actualUnknown }} sin dato })</span>
                              <br>
                              <span class="pf-small">Presupuesto: {{ chip.budgetMinor === null ? 'No disponible' : money(chip.budgetMinor, chip.currency) }}</span>
                            </div>
                          }
                        </div>
                        <p class="pf-small" style="margin:0.3rem 0 0;">
                          La planificación multiproyecto no reescribe ejecución histórica ni presupuestos; los importes se muestran en unidades mínimas exactas (BigInt) por divisa.
                        </p>
                      </div>
                    }

                  } @else if (!multiRunning() && !multiError()) {
                    <p class="pf-small">Pulsa «Calcular plan multiproyecto» para programar el grafo global o «Generar propuesta» para una propuesta conjunta no mutante.</p>
                  }

                  <div class="pf-multi-block" aria-label="Deshacer plan coordinado" role="group">
                    @if (pendingCoordinatedUndo(); as pending) {
                      <p class="pf-small" style="margin:0 0 0.35rem;">Última operación coordinada reversible: <strong>{{ pending.label }}</strong> ({{ pending.committedAt.slice(0, 19).replace('T', ' ') }}).</p>
                      <button class="btn btn-sm" type="button" (click)="undoCoordinated()" [disabled]="multiApplying()">Deshacer plan coordinado</button>
                    } @else {
                      <p class="pf-small" style="margin:0;">No hay operaciones coordinadas pendientes de deshacer.</p>
                    }
                  </div>

                  @if (multiProposal(); as proposal) {
                    <div class="pf-multi-block pf-proposal" aria-label="Propuesta coordinada multiproyecto">
                      <h3 class="pf-section-subtitle">Propuesta coordinada ({{ proposal.proposalId }})</h3>
                      @if (multiProposalStale()) {
                        <div class="pf-banner pf-banner-warn" role="alert">La propuesta está desactualizada: cambiaron la revisión estructural, la de enlaces externos o los proyectos. Genera una nueva antes de aplicar.</div>
                      }
                      <p class="pf-small" style="margin:0.25rem 0;">
                        Proyectos afectados: {{ proposal.affectedProjectIds.length }} · Tareas desplazadas: {{ proposal.affectedTaskCount }} ·
                        Actualizaciones propuestas: {{ proposal.proposedUpdates.length }} proyecto(s) · Aplicable: {{ proposal.canApply ? 'sí' : 'no' }}
                      </p>
                      @if (proposal.blockingReasons.length) {
                        <ul class="pf-conflict-list" aria-label="Motivos que bloquean la propuesta">
                          @for (reason of proposal.blockingReasons; track $index) {
                            <li class="pf-conflict-item pf-conflict-error"><span class="pf-pill pf-pill-error">Error</span><span>{{ reason }}</span></li>
                          }
                        </ul>
                      }
                      <p class="pf-small" style="margin:0.25rem 0 0.4rem;">
                        La propuesta no modifica ningún proyecto hasta pulsar «Aplicar coordinadamente». Se aplica en una única transacción SQLite atómica
                        con comprobación de revisión, linaje, revisión estructural y revisión de enlaces externos, idempotencia y deshacer coordinado.
                      </p>
                      <div class="pf-row-actions">
                        <button class="btn btn-sm" type="button" (click)="applyMultiProposal()" [disabled]="!canApplyProposal() || multiApplying()">Aplicar coordinadamente</button>
                        @if (!proposal.proposedUpdates.length) {
                          <span class="pf-small">No hay cambios de plan que aplicar (ningún proyecto requiere nueva actualización).</span>
                        }
                        @if (proposedUpdateSummary(); as summary) {
                          <span class="pf-small">{{ summary }}</span>
                        }
                      </div>
                    </div>
                  }
                </section>
              </div>
            }

            @if (tab() === 'pools') {
              <app-portfolio-pools-panel
                [portfolios]="portfolios()"
                [projects]="multiProjects()"
                (changed)="refresh()"
              />
            }

            @if (tab() === 'economics') {
              <app-portfolio-economics-panel [scope]="scope()" [includeArchived]="showArchived()" [structureRevision]="structureRevision()" />
            }

            @if (tab() === 'history') {
              <div style="margin-top:0.75rem;">
                <div class="pf-toolbar">
                  <span class="pf-small">Registro persistente de cambios en la estructura de carteras y programas.</span>
                  <button class="btn btn-sm" type="button" (click)="undoLast()" [disabled]="!canUndo() || loading()">Deshacer último reversible</button>
                </div>
                <ul class="pf-history-list">
                  @for (entry of history(); track entry.id) {
                    <li class="pf-history-item">
                      <span><strong>{{ entry.action }}</strong> · {{ entry.summary }}</span>
                      <span class="pf-small">{{ entry.at.slice(0, 19).replace('T', ' ') }} {{ entry.reversible ? '(reversible)' : '(auditoría)' }}</span>
                    </li>
                  } @empty {
                    <li class="pf-small">Sin cambios organizativos registrados aún.</li>
                  }
                </ul>
              </div>
            }
          </section>
        </main>
      </div>

      <section class="card pf-local" aria-label="Cartera local">
        <h2 class="pf-local-title">Cartera local</h2>
        <div class="fields">
          <label>Programa<select class="input" aria-label="Programa de cartera" (change)="programLocal.set(inputVal($event)); offsetLocal.set(0)">
            <option value="">Todos</option>
            @for (item of localPrograms(); track item) { <option [value]="item">{{ item }}</option> }
          </select></label>
          <label>Agrupación<select class="input" aria-label="Agrupación de cartera" (change)="groupLocal.set(inputVal($event)); offsetLocal.set(0)">
            <option value="">Todas</option>
            @for (item of localGroups(); track item) { <option [value]="item">{{ item }}</option> }
          </select></label>
          <label class="check"><input type="checkbox" [checked]="localArchived()" (change)="localArchived.set(!localArchived()); offsetLocal.set(0)"> Mostrar archivados</label>
          <label class="check"><input type="checkbox" [checked]="localOnlyIssues()" (change)="localOnlyIssues.set(!localOnlyIssues()); offsetLocal.set(0)"> Con incidencias abiertas</label>
        </div>
        <div class="pf-local-rows" role="table" aria-label="Proyectos de cartera local">
          <div class="pf-local-row pf-local-head" role="row">
            <span>Proyecto</span><span>Programa / grupo</span><span>Estado</span><span>Prioridad</span>
            <span>Próximo hito registrado</span><span>Fecha límite</span><span>Incidencias</span><span>Seguimiento</span>
          </div>
          @for (row of localVisible(); track row.id) {
            <div class="pf-local-row" role="row">
              <span><button class="btn btn-sm" type="button" (click)="openLocal(row.id, row.minute)">{{ row.name }}</button></span>
              <span>{{ row.program || '—' }} / {{ row.group || '—' }}</span>
              <span>{{ row.state }}</span>
              <span>{{ row.priority ?? '—' }}</span>
              <span>{{ row.milestone }}</span>
              <span>{{ row.deadline }}</span>
              <span>{{ row.issues }}</span>
              <span>{{ row.status }}</span>
            </div>
          } @empty {
            <p class="pf-small" style="margin:0.35rem 0;">Sin proyectos para este filtro.</p>
          }
        </div>
        <p class="pf-small">Los hitos proceden de una línea base o una previsión aprobada.</p>
        @if (localTotals().size) {
          <p class="pf-small">Gasto registrado en los proyectos visibles
            @for (entry of localTotals().entries(); track entry[0]) { · {{ entry[0] }} {{ localMoney(entry[1], entry[0]) }} }
          </p>
        }
        <div class="toolbar">
          <button class="btn btn-sm" type="button" [disabled]="offsetLocal() === 0" (click)="offsetLocal.set(offsetLocal() - 24)">Proyectos anteriores</button>
          <button class="btn btn-sm" type="button" [disabled]="offsetLocal() + 24 >= localFiltered().length" (click)="offsetLocal.set(offsetLocal() + 24)">Proyectos siguientes</button>
        </div>
      </section>
    </div>
  `,
})
export class PortfolioPage implements OnInit {
  private readonly api = inject(ApiService);
  private readonly store = inject(WorkspaceStore);
  private readonly router = inject(Router);
  private readonly multiWorker = inject(MultiProjectWorkerService);

  readonly loading = signal(false);
  readonly notice = signal('');
  readonly noticeKind = signal<NoticeKind>('info');

  readonly structureRevision = signal(0);
  readonly portfolios = signal<PortfolioRecord[]>([]);
  readonly programs = signal<ProgramRecord[]>([]);
  readonly summaries = signal<PortfolioProjectSummary[]>([]);
  readonly history = signal<PortfolioHistoryEntry[]>([]);

  readonly scope = signal<ScopeFilter>({ kind: 'all' });
  readonly tab = signal<'overview' | 'timeline' | 'multi' | 'pools' | 'economics' | 'history'>('overview');
  readonly search = signal('');
  readonly showArchived = signal(false);
  readonly onlyIssues = signal(false);
  readonly offset = signal(0);

  readonly newPortfolioName = signal('');
  readonly newProgramName = signal('');
  readonly newProgramPortfolioId = signal('');
  readonly newProgramParentId = signal('');

  // ---------------------------------------------------------------------------
  // CHR-206-B: Persistent external dependencies & multi-project planning
  // ---------------------------------------------------------------------------
  private readonly MULTI_ROW_HEIGHT = 34;
  private readonly MULTI_WINDOW_ROWS = 12;
  private readonly multiScroll = viewChild<ElementRef<HTMLElement>>('multiScroll');
  private readonly clocks = new Map<string, ProjectClock>();

  readonly externalLinks = signal<ExternalDependencyRecord[]>([]);
  readonly externalLinksRevision = signal(0);
  readonly multiProjects = signal<ChronosProject[]>([]);
  readonly multiRunning = signal(false);
  readonly multiApplying = signal(false);
  readonly multiProgress = signal<{ phase: string; percent: number } | null>(null);
  readonly multiSchedule = signal<MultiProjectScheduleResult | null>(null);
  readonly multiProposal = signal<MultiProjectProposal | null>(null);
  readonly multiError = signal('');
  readonly multiScheduleExtRev = signal<number | null>(null);
  private activeMultiRun: string | null = null;

  readonly extSourceProject = signal('');
  readonly extSourceTask = signal('');
  readonly extTargetProject = signal('');
  readonly extTargetTask = signal('');
  readonly extType = signal<ExternalDependencyType>('FS');
  readonly extLag = signal(0);
  readonly extLagBasis = signal<'working' | 'elapsed'>('working');
  readonly extLagCalendar = signal<'source' | 'target'>('source');
  readonly extNotes = signal('');

  readonly pendingCoordinatedUndo = signal<{ operationId: string; label: string; committedAt: string } | null>(null);

  readonly multiTableOffset = signal(0);
  readonly multiBusy = computed(() => this.multiRunning() || this.multiApplying());

  /** Projects that use the minute engine and can be linked by external dependencies. */
  readonly multiPlanProjects = computed(() => this.multiProjects().filter((p) => Boolean(p.professionalPlan)));
  readonly sourceTaskOptions = computed(() => this.taskOptionsFor(this.extSourceProject()));
  readonly targetTaskOptions = computed(() => this.taskOptionsFor(this.extTargetProject()));
  readonly canCreateExternalLink = computed(() =>
    Boolean(this.extSourceProject() && this.extSourceTask() && this.extTargetProject() && this.extTargetTask())
    && this.extSourceProject() !== this.extTargetProject());
  readonly staleOrBrokenLinks = computed(() =>
    this.externalLinks().filter((d) => d.status === 'stale' || d.status === 'broken'));
  readonly multiScheduleStale = computed(() => {
    const schedule = this.multiSchedule();
    const atRev = this.multiScheduleExtRev();
    return Boolean(schedule && atRev !== null && atRev !== this.externalLinksRevision());
  });
  readonly multiProposalStale = computed(() => {
    const proposal = this.multiProposal();
    if (!proposal) return false;
    if (proposal.externalLinksRevision !== this.externalLinksRevision()) return true;
    if (proposal.structureRevision !== this.structureRevision()) return true;
    return proposal.projectVector.some((v) => {
      const current = this.multiProjects().find((p) => p.id === v.projectId);
      if (!current) return true;
      return typeof current.revision === 'number' && current.revision !== v.revision
        || (current.lineage ?? null) !== v.lineage;
    });
  });
  readonly canApplyProposal = computed(() => {
    const proposal = this.multiProposal();
    return Boolean(proposal && proposal.canApply && proposal.proposedUpdates.length > 0 && !this.multiProposalStale() && !this.multiRunning() && !this.multiApplying());
  });
  readonly proposedUpdateSummary = computed(() => {
    const proposal = this.multiProposal();
    if (!proposal || !proposal.proposedUpdates.length) return '';
    return proposal.proposedUpdates
      .map((u) => `${this.projectLabel(u.projectId)} (rev. ${u.expectedRevision})`)
      .join(' · ');
  });

  readonly criticalChainsView = computed<string[]>(() => {
    const schedule = this.multiSchedule();
    if (!schedule) return [];
    const byKey = new Map(schedule.timings.map((t) => [t.key, `${t.projectName} · ${t.taskTitle}`]));
    return schedule.criticalChains.map((chain) => chain.map((key) => byKey.get(key) ?? key).join(' → '));
  });

  readonly multiTimeline = computed<MultiTimelineView>(() => {
    const schedule = this.multiSchedule();
    const empty: MultiTimelineView = { height: 40, startLabel: '', endLabel: '', rows: [], truncated: false };
    if (!schedule || !schedule.timings.length) return empty;
    const timings = schedule.timings;
    let min = Infinity;
    let max = -Infinity;
    for (const t of timings) {
      if (t.start < min) min = t.start;
      if (t.end > max) max = t.end;
    }
    for (const shift of schedule.shifts) {
      if (shift.afterStart < min) min = shift.afterStart;
      if (shift.afterEnd > max) max = shift.afterEnd;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return empty;
    const span = Math.max(max - min, 1);
    const x0 = 190;
    const usable = 800;
    const byProject = new Map<string, MultiProjectTaskTiming[]>();
    for (const t of timings) {
      const list = byProject.get(t.projectId) ?? [];
      list.push(t);
      byProject.set(t.projectId, list);
    }
    let rendered = 0;
    const MAX_BARS = 400;
    let truncated = false;
    const rows: MultiTimelineRow[] = schedule.byProject.map((proj, idx) => {
      const y = 22 + idx * 30;
      const list = byProject.get(proj.projectId) ?? [];
      const bars: MultiTimelineBar[] = [];
      for (const t of list) {
        if (rendered >= MAX_BARS) { truncated = true; break; }
        rendered++;
        const bx = x0 + ((t.start - min) / span) * usable;
        const bw = Math.max(2, Math.min(((Math.max(t.end, t.start + 1) - t.start) / span) * usable, x0 + usable - bx));
        bars.push({ key: t.key, x: bx, width: bw, critical: t.critical, deadlineMissed: t.deadlineMissed });
      }
      const known = Number.isFinite(proj.start as number) && proj.start !== null;
      const projStart = known && proj.start !== null ? proj.start : (list.length ? Math.min(...list.map((t) => t.start)) : min);
      const projFinish = proj.finish !== null ? proj.finish : (list.length ? Math.max(...list.map((t) => t.end)) : projStart);
      const sx = x0 + ((projStart - min) / span) * usable;
      const sw = Math.max(4, Math.min(((Math.max(projFinish, projStart + 1) - projStart) / span) * usable, x0 + usable - sx));
      return {
        projectId: proj.projectId,
        name: proj.projectName,
        y,
        startX: sx,
        width: sw,
        startLocal: proj.startLocal ?? '',
        finishLocal: proj.finishLocal ?? '',
        critical: proj.criticalTaskCount > 0,
        bars,
      };
    });
    const clock = timings.length ? this.clockFor(timings[0].timeZone) : null;
    const label = (instant: number) => clock ? clock.localText(instant).replace('T', ' ') : String(instant);
    return {
      height: 34 + rows.length * 30,
      startLabel: label(min),
      endLabel: label(max),
      rows,
      truncated,
    };
  });

  readonly visibleMultiTasks = computed<MultiTaskRowView[]>(() => {
    const schedule = this.multiSchedule();
    if (!schedule) return [];
    const start = this.multiTableOffset();
    return schedule.timings.slice(start, start + this.MULTI_WINDOW_ROWS).map((timing, i) => ({ index: start + i, timing }));
  });
  readonly multiTopSpacer = computed(() => this.multiTableOffset() * this.MULTI_ROW_HEIGHT);
  readonly multiBottomSpacer = computed(() => {
    const total = this.multiSchedule()?.timings.length ?? 0;
    const rendered = this.multiTableOffset() + this.visibleMultiTasks().length;
    return Math.max(0, (total - rendered) * this.MULTI_ROW_HEIGHT);
  });

  readonly multiEconomics = computed<MultiEconomicChip[]>(() => {
    const schedule = this.multiSchedule();
    if (!schedule) return [];
    const actual = aggregatePortfolioByCurrency(
      schedule.byProject.map((p) => ({ currency: p.currency, amountMinor: p.actualMinor, simulated: false })),
    );
    const budget = aggregatePortfolioByCurrency(
      schedule.byProject.map((p) => ({ currency: p.currency, amountMinor: p.budgetMinor, simulated: false })),
    );
    const budgetBy = new Map(budget.map((b) => [b.currency, b]));
    return actual.map((a) => {
      const b = budgetBy.get(a.currency);
      return {
        currency: a.currency,
        actualMinor: a.totalMinor,
        budgetMinor: b?.totalMinor ?? null,
        actualKnown: a.knownCount,
        actualUnknown: a.unknownCount,
        budgetKnown: b?.knownCount ?? 0,
        budgetUnknown: b?.unknownCount ?? 0,
      };
    });
  });

  // Legacy "Cartera local" operational view (management.portfolio.program/group from WorkspaceStore)
  readonly programLocal = signal('');
  readonly groupLocal = signal('');
  readonly localArchived = signal(false);
  readonly localOnlyIssues = signal(false);
  readonly offsetLocal = signal(0);
  readonly localPrograms = computed(() => [...new Set(
    this.store.projects().map((p) => p.management?.portfolio.program).filter((v): v is string => Boolean(v)),
  )].sort());
  readonly localGroups = computed(() => [...new Set(
    this.store.projects().map((p) => p.management?.portfolio.group).filter((v): v is string => Boolean(v)),
  )].sort());
  readonly localFiltered = computed(() => this.store.projects().filter((project) => {
    const data = project.management;
    return (this.localArchived() || project.status !== 'archived')
      && (!this.programLocal() || data?.portfolio.program === this.programLocal())
      && (!this.groupLocal() || data?.portfolio.group === this.groupLocal())
      && (!this.localOnlyIssues() || Boolean(data?.issues.some((issue) => issue.state === 'open')));
  }).sort((a, b) => (b.management?.portfolio.priority ?? 0) - (a.management?.portfolio.priority ?? 0) || a.name.localeCompare(b.name, 'es')));
  readonly localVisible = computed<LegacyPortfolioRow[]>(() => this.localFiltered()
    .slice(this.offsetLocal(), this.offsetLocal() + 24)
    .map((project) => {
      const data = project.management;
      const clock = data && project.professionalPlan ? new ProjectClock(project.professionalPlan.timeZone) : null;
      const date = (at: number | null | undefined) => at == null || !clock ? '—' : clock.localText(at).replace('T', ' ');
      const upcoming = data && (data.forecast?.entries ?? data.baselines.find((item) => item.id === data.activeBaselineId)?.entries);
      const observed = data ? observations(data.execution, data.statusAt) : new Map();
      let actual: number | null = null;
      for (const row of observed.values()) if (row.actual !== null) actual = (actual ?? 0) + row.actual;
      let milestone = Infinity;
      for (const timing of upcoming || []) {
        if (timing.end === timing.start && timing.end >= data!.statusAt && observed.get(timing.taskId)?.progress?.state !== 'done') {
          milestone = Math.min(milestone, timing.end);
        }
      }
      const stateLabels: Record<string, string> = { active: 'Activo', archived: 'Archivado', 'on-hold': 'En pausa', completed: 'Completado' };
      return {
        id: project.id,
        name: project.name,
        minute: Boolean(project.professionalPlan),
        program: data?.portfolio.program,
        group: data?.portfolio.group,
        priority: data?.portfolio.priority,
        state: stateLabels[project.status] ?? project.status,
        issues: data?.issues.filter((issue) => issue.state === 'open' && issue.at <= data.statusAt).length ?? '—',
        status: date(data?.statusAt),
        deadline: date(data?.portfolio.deadline),
        milestone: date(Number.isFinite(milestone) ? milestone : null),
        currency: data?.currency,
        actual,
        simulated: project.category === 'simulation',
      };
    }));
  readonly localTotals = computed(() => totalsByCurrency(this.localVisible().flatMap((item) =>
    item.currency && !item.simulated ? [{ currency: item.currency, actual: item.actual }] : [])));

  readonly scopeId = computed(() => {
    const s = this.scope();
    return s.kind === 'portfolio' || s.kind === 'program' ? s.id : '';
  });

  readonly canUndo = computed(() => this.history().some((h) => h.reversible));

  readonly unassignedCount = computed(() => this.summaries().filter((s) => !s.membership?.portfolioId).length);
  readonly openIssuesTotal = computed(() => this.filtered().reduce((acc, s) => acc + s.openIssuesCount, 0));

  readonly filtered = computed(() => {
    const q = this.search().trim().toLowerCase();
    const sc = this.scope();
    const allowedPrograms = sc.kind === 'program' ? this.collectProgramSubtree(sc.id) : null;
    return this.summaries().filter((row) => {
      if (!this.showArchived() && row.status === 'archived') return false;
      if (this.onlyIssues() && row.openIssuesCount <= 0) return false;
      const pfId = row.membership?.portfolioId ?? null;
      const pgId = row.membership?.programId ?? null;
      if (sc.kind === 'unassigned' && pfId) return false;
      if (sc.kind === 'portfolio' && pfId !== sc.id) return false;
      if (sc.kind === 'program' && (!pgId || !allowedPrograms?.has(pgId))) return false;
      if (q && !row.name.toLowerCase().includes(q) && !row.code.toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => (b.membership?.organizationalPriority ?? 0) - (a.membership?.organizationalPriority ?? 0) || a.name.localeCompare(b.name, 'es'));
  });

  readonly visible = computed(() => this.filtered().slice(this.offset(), this.offset() + 24));

  readonly currencyTotals = computed(() =>
    aggregatePortfolioByCurrency(
      this.filtered().map((r) => ({
        currency: r.currency,
        amountMinor: r.actualMinor,
        simulated: r.category === 'simulation',
      })),
    ),
  );

  readonly timelineRange = computed(() => {
    const dated = this.filtered().filter((r) => r.startDate && r.endDate);
    if (!dated.length) return { min: '—', max: '—', minMs: 0, spanMs: 1 };
    const starts = dated.map((r) => Date.parse(r.startDate!));
    const ends = dated.map((r) => Date.parse(r.endDate!));
    const minMs = Math.min(...starts);
    const maxMs = Math.max(...ends);
    return {
      min: new Date(minMs).toISOString().slice(0, 10),
      max: new Date(maxMs).toISOString().slice(0, 10),
      minMs,
      spanMs: Math.max(maxMs - minMs, 86_400_000),
    };
  });

  readonly timelineBars = computed<TimelineBar[]>(() => {
    const range = this.timelineRange();
    if (!range.minMs) return [];
    const usable = 600;
    return this.filtered()
      .filter((r) => r.startDate && r.endDate)
      .slice(0, 40)
      .map((r, idx) => {
        const s = Date.parse(r.startDate!);
        const e = Date.parse(r.endDate!);
        const startX = 210 + ((s - range.minMs) / range.spanMs) * usable;
        const rawW = ((e - s) / range.spanMs) * usable;
        return {
          projectId: r.projectId,
          name: r.name,
          startX,
          width: Math.max(8, Math.min(rawW, 810 - startX)),
          startDate: r.startDate!,
          endDate: r.endDate!,
          y: 30 + idx * 38,
          simulated: r.category === 'simulation',
          conflict: r.hasScheduleConflicts,
        };
      });
  });

  async ngOnInit(): Promise<void> {
    await this.refresh();
  }

  private show(text: string, kind: 'ok' | 'error' | 'info' = 'info'): void {
    this.notice.set(text);
    this.noticeKind.set(kind);
  }

  async refresh(): Promise<void> {
    this.loading.set(true);
    try {
      const [tree, sum, hist, ext, undo] = await Promise.all([
        this.api.getPortfolioTree(),
        this.api.getPortfolioSummaries(),
        this.api.getPortfolioHistory(40),
        this.api.listExternalDependencies(),
        this.api.getPendingCoordinatedUndo(),
      ]);
      this.structureRevision.set(tree.structureRevision);
      this.portfolios.set(tree.portfolios);
      this.programs.set(tree.programs);
      this.summaries.set(sum.summaries);
      this.history.set(hist);
      this.externalLinks.set(ext.dependencies);
      this.externalLinksRevision.set(ext.externalLinksRevision);
      this.pendingCoordinatedUndo.set(undo.pending);
      if (!this.newProgramPortfolioId() && tree.portfolios.length) {
        this.newProgramPortfolioId.set(tree.portfolios[0].id);
      }
      if (this.multiProjects().length > 0 || this.tab() === 'multi') {
        const list = await this.api.listProjects(true);
        this.multiProjects.set(list.map((r) => r.project));
        this.seedExtensionForm();
      }
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'No se pudo cargar la cartera.', 'error');
    } finally {
      this.loading.set(false);
    }
  }

  setScope(next: ScopeFilter): void {
    this.scope.set(next);
    this.offset.set(0);
  }

  programsByPortfolio(portfolioId: string): ProgramRecord[] {
    return this.programs().filter((g) => g.portfolioId === portfolioId);
  }

  programIndent(pg: ProgramRecord): string {
    let depth = 0;
    let cur = pg.parentProgramId;
    const byId = new Map(this.programs().map((p) => [p.id, p]));
    while (cur && depth < 5) {
      depth++;
      cur = byId.get(cur)?.parentProgramId ?? null;
    }
    return depth ? `${'· '.repeat(depth)}` : '';
  }

  private collectProgramSubtree(rootId: string): Set<string> {
    const out = new Set<string>([rootId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const pg of this.programs()) {
        if (pg.parentProgramId && out.has(pg.parentProgramId) && !out.has(pg.id)) {
          out.add(pg.id);
          changed = true;
        }
      }
    }
    return out;
  }

  countInPortfolio(portfolioId: string): number {
    return this.summaries().filter((s) => s.membership?.portfolioId === portfolioId).length;
  }

  countInProgram(programId: string): number {
    const ids = this.collectProgramSubtree(programId);
    return this.summaries().filter((s) => s.membership?.programId && ids.has(s.membership.programId)).length;
  }

  portfolioName(id: string | null): string {
    if (!id) return 'Sin cartera';
    return this.portfolios().find((p) => p.id === id)?.name ?? 'Cartera';
  }

  programName(id: string | null): string {
    if (!id) return '';
    return this.programs().find((p) => p.id === id)?.name ?? '';
  }

  statusLabel(status: string): string {
    return ({ active: 'Activo', archived: 'Archivado', 'on-hold': 'En pausa', completed: 'Completado' } as Record<string, string>)[status] ?? status;
  }

  money(totalMinor: string | null, currency: string): string {
    return formatMinorCurrency(totalMinor, currency, 'es-ES');
  }

  inputVal(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement).value;
  }

  async addPortfolio(): Promise<void> {
    const name = this.newPortfolioName().trim();
    if (!name) return;
    try {
      const res = await this.api.createPortfolio({ name });
      this.newPortfolioName.set('');
      this.newProgramPortfolioId.set(res.portfolio.id);
      this.show(`Cartera creada: ${res.portfolio.name}`, 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'Error creando cartera.', 'error');
    }
  }

  async removePortfolio(pf: PortfolioRecord): Promise<void> {
    if (!confirm(`¿Eliminar la cartera «${pf.name}»? Los proyectos NO se eliminarán (quedarán independientes).`)) return;
    try {
      const res = await this.api.deletePortfolio(pf.id, true);
      if (this.scope().kind === 'portfolio' && this.scopeId() === pf.id) this.scope.set({ kind: 'all' });
      this.show(`Cartera eliminada. ${res.unlinkedProjects} proyecto(s) conservados como independientes.`, 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'Error eliminando cartera.', 'error');
    }
  }

  async addProgram(): Promise<void> {
    const name = this.newProgramName().trim();
    const portfolioId = this.newProgramPortfolioId();
    if (!name || !portfolioId) return;
    try {
      const res = await this.api.createProgram({
        name,
        portfolioId,
        parentProgramId: this.newProgramParentId() || null,
      });
      this.newProgramName.set('');
      this.newProgramParentId.set('');
      this.show(`Programa creado: ${res.program.name}`, 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'Error creando programa.', 'error');
    }
  }

  async removeProgram(pg: ProgramRecord): Promise<void> {
    if (!confirm(`¿Eliminar el programa «${pg.name}»? Los proyectos se conservarán en la raíz de su cartera.`)) return;
    try {
      const res = await this.api.deleteProgram(pg.id, 'reparent', true);
      if (this.scope().kind === 'program' && this.scopeId() === pg.id) this.scope.set({ kind: 'all' });
      this.show(`Programa eliminado. ${res.affectedProjects} proyecto(s) reubicados sin pérdida de datos.`, 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'Error eliminando programa.', 'error');
    }
  }

  async moveToPortfolio(projectId: string, portfolioId: string): Promise<void> {
    try {
      if (!portfolioId) {
        await this.api.unlinkPortfolioProject(projectId);
        this.show('Proyecto desvinculado de la cartera (plan intacto).', 'ok');
      } else {
        await this.api.upsertPortfolioMembership({ projectId, portfolioId, programId: null });
        this.show('Proyecto movido a la cartera seleccionada (plan intacto).', 'ok');
      }
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'No se pudo actualizar la vinculación.', 'error');
    }
  }

  async moveToProgram(row: PortfolioProjectSummary, programId: string): Promise<void> {
    if (!row.membership?.portfolioId) return;
    try {
      await this.api.upsertPortfolioMembership({
        projectId: row.projectId,
        portfolioId: row.membership.portfolioId,
        programId: programId || null,
      });
      this.show('Programa actualizado (plan intacto).', 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'No se pudo actualizar el programa.', 'error');
    }
  }

  async undoLast(): Promise<void> {
    try {
      const res = await this.api.undoPortfolioChange();
      this.show(`Cambio deshecho: ${res.undone.summary}`, 'ok');
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'No se pudo deshacer el cambio.', 'error');
    }
  }

  async exportPackage(mode: 'full' | 'structure-only'): Promise<void> {
    try {
      const pkg = await this.api.exportPortfolioPackage(mode);
      const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chronos-portfolio-${mode}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.show(`Paquete exportado (${mode}, SHA-256 verificado).`, 'ok');
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'Error exportando paquete.', 'error');
    }
  }

  async onImportFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      if (!confirm(`¿Importar «${file.name}» con política de omisión ante colisiones? Se validará su firma SHA-256.`)) return;
      const res = await this.api.importPortfolioPackage(parsed, { conflict: 'skip', confirm: true });
      this.show(
        `Importación completada: ${res.importedPortfolios} cartera(s), ${res.importedPrograms} programa(s), ${res.importedProjects} proyecto(s).`,
        'ok',
      );
      await this.refresh();
    } catch (err) {
      this.show(err instanceof Error ? err.message : 'No se pudo importar el paquete.', 'error');
    }
  }

  async openProject(row: PortfolioProjectSummary): Promise<void> {
    const isMinute = row.engine !== 'legacy-day/v1';
    if (await this.store.requestProjectSwitch(row.projectId)) {
      void this.router.navigateByUrl(isMinute ? '/gestion' : '/gantt');
    }
  }

  // ---------------------------------------------------------------------------
  // CHR-206-B: Multi-project planning UI
  // ---------------------------------------------------------------------------
  private readonly applyJournal = new AsyncDraftJournal(new IndexedDbDraftBackend(), localStorage);
  private applyDrafts: EmergencyDraft[] = [];

  errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : 'Error inesperado.';
  }

  numberVal(event: Event): number {
    const n = Number((event.target as HTMLInputElement).value);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }

  setTab(next: 'overview' | 'timeline' | 'multi' | 'pools' | 'economics' | 'history'): void {
    this.tab.set(next);
    if (next === 'multi' || next === 'pools') {
      void this.ensureMultiProjects().catch((err) => this.show(this.errorMessage(err), 'error'));
    }
  }

  private async ensureMultiProjects(): Promise<void> {
    if (this.multiProjects().length === 0) {
      const list = await this.api.listProjects(true);
      this.multiProjects.set(list.map((r) => r.project));
    }
    this.seedExtensionForm();
  }

  taskOptionsFor(projectId: string): TaskOption[] {
    const plan = this.multiProjects().find((p) => p.id === projectId)?.professionalPlan;
    if (!plan) return [];
    const summaries = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
    return plan.tasks
      .filter((t) => !summaries.has(t.id))
      .map((t) => ({ id: t.id, title: t.title || t.id }));
  }

  private defaultTaskFor(projectId: string): string {
    return this.taskOptionsFor(projectId)[0]?.id ?? '';
  }

  private seedExtensionForm(): void {
    const plans = this.multiPlanProjects();
    if (!plans.length) return;
    const currentSource = this.extSourceProject();
    if (!currentSource || !plans.some((p) => p.id === currentSource)) {
      this.extSourceProject.set(plans[0].id);
      this.extSourceTask.set(this.defaultTaskFor(plans[0].id));
    } else if (!this.extSourceTask() || !this.taskOptionsFor(currentSource).some((t) => t.id === this.extSourceTask())) {
      this.extSourceTask.set(this.defaultTaskFor(currentSource));
    }
    const currentTarget = this.extTargetProject();
    if (!currentTarget || !plans.some((p) => p.id === currentTarget)) {
      const second = plans.find((p) => p.id !== this.extSourceProject()) ?? plans[0];
      this.extTargetProject.set(second.id);
      this.extTargetTask.set(this.defaultTaskFor(second.id));
    } else if (!this.extTargetTask() || !this.taskOptionsFor(currentTarget).some((t) => t.id === this.extTargetTask())) {
      this.extTargetTask.set(this.defaultTaskFor(currentTarget));
    }
  }

  onExtProjectChange(which: 'source' | 'target', projectId: string): void {
    if (which === 'source') {
      this.extSourceProject.set(projectId);
      this.extSourceTask.set(this.defaultTaskFor(projectId));
    } else {
      this.extTargetProject.set(projectId);
      this.extTargetTask.set(this.defaultTaskFor(projectId));
    }
  }

  onExtTypeChange(value: string): void {
    this.extType.set(value === 'SS' || value === 'FF' || value === 'SF' ? value : 'FS');
  }

  onExtLagBasisChange(value: string): void {
    this.extLagBasis.set(value === 'elapsed' ? 'elapsed' : 'working');
  }

  projectLabel(projectId: string): string {
    return this.multiProjects().find((p) => p.id === projectId)?.name
      ?? this.summaries().find((s) => s.projectId === projectId)?.name
      ?? projectId;
  }

  taskLabel(projectId: string, taskId: string): string {
    const plan = this.multiProjects().find((p) => p.id === projectId)?.professionalPlan;
    return plan?.tasks.find((t) => t.id === taskId)?.title ?? taskId;
  }

  lineageMismatch(dep: ExternalDependencyRecord): boolean {
    const src = this.multiProjects().find((p) => p.id === dep.sourceProjectId)?.lineage ?? null;
    const dst = this.multiProjects().find((p) => p.id === dep.targetProjectId)?.lineage ?? null;
    return Boolean(
      (dep.sourceProjectLineage && src && dep.sourceProjectLineage !== src)
      || (dep.targetProjectLineage && dst && dep.targetProjectLineage !== dst),
    );
  }

  statusLabelExternal(status: ExternalDependencyRecord['status']): string {
    return ({ valid: 'Válido', suspended: 'Suspendido', stale: 'Obsoleto', broken: 'Roto' } as Record<string, string>)[status] ?? status;
  }

  formatLag(minutes: number): string {
    return `${minutes > 0 ? '+' : ''}${minutes} min`;
  }

  async refreshExternalLinks(): Promise<void> {
    const res = await this.api.listExternalDependencies();
    this.externalLinks.set(res.dependencies);
    this.externalLinksRevision.set(res.externalLinksRevision);
  }

  private invalidateMultiResults(): void {
    this.multiSchedule.set(null);
    this.multiScheduleExtRev.set(null);
    this.multiProposal.set(null);
    this.multiTableOffset.set(0);
  }

  async addExternalLink(): Promise<void> {
    if (!this.canCreateExternalLink()) {
      this.show('Selecciona proyecto y tarea de origen y destino (deben ser proyectos distintos).', 'error');
      return;
    }
    try {
      const res = await this.api.createExternalDependency({
        sourceProjectId: this.extSourceProject(),
        sourceTaskId: this.extSourceTask(),
        targetProjectId: this.extTargetProject(),
        targetTaskId: this.extTargetTask(),
        type: this.extType(),
        lagMinutes: this.extLag(),
        lagBasis: this.extLagBasis(),
        lagCalendar: this.extLagCalendar(),
        notes: this.extNotes().slice(0, 500),
      });
      this.externalLinksRevision.set(res.externalLinksRevision);
      this.extLag.set(0);
      this.extNotes.set('');
      this.invalidateMultiResults();
      this.show(`Dependencia externa creada (${res.dependency.id}).`, 'ok');
      await this.refreshExternalLinks();
    } catch (err) {
      this.show(this.errorMessage(err), 'error');
    }
  }

  async suspendExternalLink(dep: ExternalDependencyRecord): Promise<void> {
    try {
      const res = await this.api.updateExternalDependency(dep.id, { status: 'suspended', expectedRevision: dep.revision });
      this.externalLinksRevision.set(res.externalLinksRevision);
      this.invalidateMultiResults();
      this.show(`Dependencia ${dep.id} suspendida; el vínculo permanente se conserva.`, 'ok');
      await this.refreshExternalLinks();
    } catch (err) {
      this.show(this.errorMessage(err), 'error');
    }
  }

  async reactivateExternalLink(dep: ExternalDependencyRecord): Promise<void> {
    const reconfirm = dep.status === 'stale' || this.lineageMismatch(dep);
    try {
      const res = await this.api.updateExternalDependency(dep.id, {
        status: 'valid',
        expectedRevision: dep.revision,
        ...(reconfirm ? { reconfirmLineage: true } : {}),
      });
      this.externalLinksRevision.set(res.externalLinksRevision);
      this.invalidateMultiResults();
      this.show(`Dependencia ${dep.id} reactivada${reconfirm ? ' con el nuevo linaje confirmado' : ''}.`, 'ok');
      await this.refreshExternalLinks();
    } catch (err) {
      this.show(this.errorMessage(err), 'error');
    }
  }

  async removeExternalLink(dep: ExternalDependencyRecord): Promise<void> {
    if (!confirm(`¿Eliminar la dependencia externa ${dep.sourceProjectId}.${dep.sourceTaskId} → ${dep.targetProjectId}.${dep.targetTaskId}?`)) return;
    try {
      const res = await this.api.deleteExternalDependency(dep.id);
      this.externalLinksRevision.set(res.externalLinksRevision);
      this.invalidateMultiResults();
      this.show(`Dependencia externa ${dep.id} eliminada.`, 'ok');
      await this.refreshExternalLinks();
    } catch (err) {
      this.show(this.errorMessage(err), 'error');
    }
  }

  async reconcileExternalLinks(): Promise<void> {
    try {
      const res = await this.api.reconcileExternalDependencies();
      await this.refreshExternalLinks();
      this.show(res.updated > 0 ? `Reconciliación: ${res.updated} enlace(s) actualizado(s).` : 'Reconciliación completada sin cambios en los enlaces.', 'ok');
    } catch (err) {
      this.show(this.errorMessage(err), 'error');
    }
  }

  private async loadMultiInputs(): Promise<{ projects: MultiProjectInputProject[]; links: ExternalDependencyRecord[] }> {
    const [list, ext] = await Promise.all([
      this.api.listProjects(true),
      this.api.listExternalDependencies(),
    ]);
    const projects = list.map((r) => r.project);
    this.multiProjects.set(projects);
    this.externalLinks.set(ext.dependencies);
    this.externalLinksRevision.set(ext.externalLinksRevision);
    this.seedExtensionForm();
    return {
      projects: projects.map((p) => ({
        projectId: p.id,
        revision: typeof p.revision === 'number' ? p.revision : 0,
        lineage: p.lineage ?? null,
        project: p,
      })),
      links: ext.dependencies,
    };
  }

  private resetMultiScroll(): void {
    setTimeout(() => {
      const el = this.multiScroll()?.nativeElement;
      if (el) el.scrollTop = 0;
    }, 0);
  }

  async computeMultiProject(): Promise<void> {
    if (this.multiRunning()) return;
    this.multiError.set('');
    this.multiRunning.set(true);
    this.multiProgress.set({ phase: 'graph', percent: 0 });
    const runId = `mp-${crypto.randomUUID()}`;
    this.activeMultiRun = runId;
    try {
      const { projects, links } = await this.loadMultiInputs();
      if (this.activeMultiRun !== runId) return;
      const schedule = await this.multiWorker.runSchedule({
        runId,
        projects,
        externalLinks: links,
        onProgress: (progress) => {
          if (this.activeMultiRun === runId) this.multiProgress.set(progress);
        },
      });
      if (this.activeMultiRun !== runId) return;
      this.multiSchedule.set(schedule);
      this.multiScheduleExtRev.set(this.externalLinksRevision());
      this.multiProposal.set(null);
      this.multiTableOffset.set(0);
      this.resetMultiScroll();
      this.show(
        `Plan multiproyecto calculado: ${this.multiStatusLabel(schedule.status)}.`,
        schedule.status === 'feasible' ? 'ok' : 'error',
      );
    } catch (err) {
      if (err instanceof Error && err.message === MULTI_PROJECT_CANCELLED) return;
      const message = this.errorMessage(err);
      if (this.activeMultiRun === runId) this.multiError.set(message);
      this.show(message, 'error');
    } finally {
      if (this.activeMultiRun === runId) {
        this.activeMultiRun = null;
        this.multiRunning.set(false);
        this.multiProgress.set(null);
      }
    }
  }

  async generateMultiProposal(): Promise<void> {
    if (this.multiRunning()) return;
    this.multiError.set('');
    this.multiRunning.set(true);
    this.multiProgress.set({ phase: 'graph', percent: 0 });
    const runId = `mp-${crypto.randomUUID()}`;
    this.activeMultiRun = runId;
    try {
      const tree = await this.api.getPortfolioTree();
      const { projects, links } = await this.loadMultiInputs();
      if (this.activeMultiRun !== runId) return;
      this.structureRevision.set(tree.structureRevision);
      const proposal = await this.multiWorker.runProposal({
        runId,
        projects,
        externalLinks: links,
        proposalMeta: {
          proposalId: `prop-${crypto.randomUUID().slice(0, 12)}`,
          structureRevision: tree.structureRevision,
          externalLinksRevision: this.externalLinksRevision(),
        },
        onProgress: (progress) => {
          if (this.activeMultiRun === runId) this.multiProgress.set(progress);
        },
      });
      if (this.activeMultiRun !== runId) return;
      this.multiProposal.set(proposal);
      this.multiSchedule.set(proposal.schedule);
      this.multiScheduleExtRev.set(this.externalLinksRevision());
      this.multiTableOffset.set(0);
      this.resetMultiScroll();
      this.show(
        proposal.canApply
          ? `Propuesta generada: aplicable (${proposal.proposedUpdates.length} proyecto(s) a actualizar).`
          : `Propuesta generada: no aplicable (${proposal.blockingReasons.length} motivo(s) bloqueante(s)).`,
        proposal.canApply ? 'ok' : 'error',
      );
    } catch (err) {
      if (err instanceof Error && err.message === MULTI_PROJECT_CANCELLED) return;
      const message = this.errorMessage(err);
      if (this.activeMultiRun === runId) this.multiError.set(message);
      this.show(message, 'error');
    } finally {
      if (this.activeMultiRun === runId) {
        this.activeMultiRun = null;
        this.multiRunning.set(false);
        this.multiProgress.set(null);
      }
    }
  }

  cancelMultiProject(): void {
    this.activeMultiRun = null;
    this.multiWorker.cancel();
    this.multiRunning.set(false);
    this.multiProgress.set(null);
    this.show('Cálculo multiproyecto cancelado; no se aplicó ningún cambio.', 'info');
  }

  private async clearApplyDrafts(drafts: EmergencyDraft[]): Promise<void> {
    for (const draft of drafts) {
      try { await this.applyJournal.clear(draft); } catch { /* best effort */ }
    }
  }

  async applyMultiProposal(): Promise<void> {
    const proposal = this.multiProposal();
    if (!proposal || !this.canApplyProposal()) return;
    this.multiApplying.set(true);
    this.multiError.set('');
    if (this.applyDrafts.length) {
      await this.clearApplyDrafts(this.applyDrafts);
      this.applyDrafts = [];
    }
    const staged: EmergencyDraft[] = [];
    let res: CoordinatedTransactionResult | null = null;
    let failure: unknown = null;
    try {
      // Write-ahead protection with AsyncDraftJournal: if the response is lost, the proposed
      // payloads stay recoverable in IndexedDB instead of vanishing with the in-memory preview.
      for (const update of proposal.proposedUpdates) {
        const payload = update.project as ChronosProject;
        const { entry, persisted } = this.applyJournal.stage({
          ...payload,
          revision: update.expectedRevision,
          lineage: update.expectedLineage,
        });
        staged.push(entry);
        await persisted;
      }
      res = await this.api.applyCoordinatedTransaction({
        operationId: proposal.proposalId,
        expectedStructureRevision: proposal.structureRevision,
        expectedExternalLinksRevision: proposal.externalLinksRevision,
        updates: proposal.proposedUpdates,
        label: 'Planificación multiproyecto',
        recordUndo: true,
      });
    } catch (err) {
      failure = err;
    }
    try {
      if (res) {
        await this.clearApplyDrafts(staged);
        this.applyDrafts = [];
        this.multiProposal.set(null);
        this.multiSchedule.set(null);
        this.multiScheduleExtRev.set(null);
        this.show(
          `Plan aplicado coordinadamente: ${res.results.length} proyecto(s) actualizados (operación ${res.operationId}${res.replayed ? ', ya confirmada' : ''}).`,
          'ok',
        );
      } else {
        const err = failure;
        const ambiguous = !(err instanceof ApiError) || err.status >= 500;
        if (ambiguous) {
          this.applyDrafts = staged;
          const message = `No se pudo confirmar la aplicación coordinada (${this.errorMessage(err)}). Se conservaron borradores recuperables de los proyectos propuestos; reintenta «Aplicar coordinadamente» (misma operación ${proposal.proposalId}) para evitar duplicados.`;
          this.multiError.set(message);
          this.show(message, 'error');
        } else {
          await this.clearApplyDrafts(staged);
          this.applyDrafts = [];
          const message = this.errorMessage(err);
          this.multiError.set(message);
          this.show(`No se aplicó el plan: ${message}`, 'error');
          if (err instanceof ApiError && err.status === 409) {
            this.multiProposal.set(null);
            this.multiScheduleExtRev.set(null);
          }
        }
      }
    } finally {
      this.multiApplying.set(false);
    }
    if (res) {
      try {
        await this.refresh();
        await this.loadMultiInputs();
      } catch (err) {
        this.show(`Plan aplicado, pero no se pudo recargar la vista: ${this.errorMessage(err)}`, 'error');
      }
    }
  }

  async undoCoordinated(): Promise<void> {
    if (!this.pendingCoordinatedUndo() || this.multiApplying()) return;
    this.multiApplying.set(true);
    this.multiError.set('');
    try {
      const res = await this.api.undoLastCoordinatedOperation();
      this.multiProposal.set(null);
      this.multiSchedule.set(null);
      this.multiScheduleExtRev.set(null);
      this.show(
        `Plan coordinado deshecho: ${res.restoredProjects.length} proyecto(s) restaurados (revisión estructural ${res.structureRevision}).`,
        'ok',
      );
      await this.refresh();
      await this.loadMultiInputs();
    } catch (err) {
      const message = this.errorMessage(err);
      this.multiError.set(message);
      this.show(message, 'error');
    } finally {
      this.multiApplying.set(false);
    }
  }

  onMultiTableScroll(event: Event): void {
    const top = (event.target as HTMLElement).scrollTop;
    const next = Math.max(0, Math.floor(top / this.MULTI_ROW_HEIGHT));
    if (next !== this.multiTableOffset()) this.multiTableOffset.set(next);
  }

  private clockFor(timeZone: string): ProjectClock | null {
    try {
      let clock = this.clocks.get(timeZone);
      if (!clock) {
        clock = new ProjectClock(timeZone);
        this.clocks.set(timeZone, clock);
      }
      return clock;
    } catch {
      return null;
    }
  }

  formatInstant(timeZone: string, instant: number): string {
    const clock = this.clockFor(timeZone);
    return clock ? clock.localText(instant).replace('T', ' ') : String(instant);
  }

  formatDuration(minutes: number | null): string {
    if (minutes === null || minutes === undefined) return '—';
    if (minutes === 0) return '0 min';
    const sign = minutes < 0 ? '−' : '';
    let abs = Math.abs(minutes);
    const days = Math.floor(abs / 1440);
    abs -= days * 1440;
    const hours = Math.floor(abs / 60);
    abs -= hours * 60;
    const parts: string[] = [];
    if (days) parts.push(`${days} d`);
    if (hours) parts.push(`${hours} h`);
    if (abs) parts.push(`${abs} min`);
    return `${sign}${parts.join(' ')}`;
  }

  formatDelta(minutes: number): string {
    if (minutes === 0) return '±0 min';
    return `${minutes > 0 ? '+' : '−'}${this.formatDuration(Math.abs(minutes))}`;
  }

  multiStatusLabel(status: MultiProjectFeasibilityStatus): string {
    return ({
      feasible: 'Factible',
      infeasible: 'Infactible',
      cycle: 'Ciclo global',
      'limit-exceeded': 'Límite de presupuesto superado',
      canceled: 'Cancelado',
    } as Record<string, string>)[status] ?? status;
  }

  phaseLabel(phase: string): string {
    return ({
      graph: 'Grafo unificado',
      calendars: 'Calendarios y husos',
      early: 'Pasada temprana',
      late: 'Pasada tardía',
      critical: 'Ruta crítica',
      done: 'Completado',
    } as Record<string, string>)[phase] ?? phase;
  }

  conflictKindLabel(kind: MultiProjectConflict['kind']): string {
    return ({
      cycle: 'Ciclo',
      constraint: 'Restricción',
      horizon: 'Horizonte',
      budget: 'Presupuesto',
      calendar: 'Calendario',
      manual: 'Manual',
      deadline: 'Plazo',
      'stale-link': 'Enlace obsoleto',
      'broken-link': 'Enlace roto',
      preference: 'Preferencia',
      unsupported: 'No soportado',
    } as Record<string, string>)[kind] ?? kind;
  }

  localMoney(value: number | null, currency: string): string {
    return value === null
      ? 'No disponible'
      : new Intl.NumberFormat('es', { style: 'currency', currency }).format(value / 10 ** decimalPlaces(currency));
  }

  async openLocal(id: string, minute: boolean): Promise<void> {
    if (await this.store.requestProjectSwitch(id)) {
      void this.router.navigateByUrl(minute ? '/gestion' : '/gantt');
    }
  }
}
