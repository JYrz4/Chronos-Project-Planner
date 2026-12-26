import { CommonModule } from '@angular/common';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { getDayUnitLabel } from '../../../engine/calendar.js';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import {
  exportProjectCsv,
  exportProjectJson,
  renderGanttSvg,
  renderPertSvg,
  renderPrintableHtmlReport,
  renderWbsSvg,
} from '../../../engine/exporters.js';
import {
  exportMspdiXml,
  type MspdiCompatibilityStatus,
  type MspdiExportResult,
} from '../../../engine/mspdi.js';
import type { PdfOrientation, PdfPaperSize, PdfScale } from '../../../engine/pdf.js';
import {
  PROFESSIONAL_CSV_DATASETS,
  exportProfessionalCsv,
  type CsvSeparator,
  type ProfessionalCsvDataset,
} from '../../../engine/professional-csv.js';
import {
  PROFESSIONAL_REPORT_KINDS,
  REPORT_FILTER_SUPPORT,
  buildProfessionalReport,
  exportProfessionalReportCsv,
  exportProfessionalReportXlsx,
  renderProfessionalReportHtml,
  renderProfessionalReportSvg,
  type ProfessionalReportKind,
  type ReportGroupBy,
} from '../../../engine/professional-reports.js';
import {
  PROFESSIONAL_VISUAL_KINDS,
  renderProfessionalVisualSvg,
  type ProfessionalVisualKind,
} from '../../../engine/professional-visuals.js';
import {
  PROFESSIONAL_XLSX_SHEETS,
  exportProfessionalXlsx,
  type ProfessionalXlsxSheetName,
} from '../../../engine/professional-xlsx.js';
import { exportProjectXlsx } from '../../../engine/xlsx.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { ApiService, type IntegrityReport } from '../services/api.service';
import { ImportService } from '../services/import.service';
import { exportDiagram, triggerDownload, type DiagramExportFormat } from '../services/diagram-export';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    <div class="container page-shell">
      @if (store.activeProject(); as proj) {
        @if (proj.professionalPlan) {
          <div class="page-header">
            <div>
              <span class="eyebrow">Intercambio ProjectLibre / MSPDI, Excel, CSV e Informes</span>
              <h1 class="page-title">Informes, Exportación y Copias</h1>
              <p>{{ proj.name }} · {{ proj.professionalPlan.tasks.length }} tareas · Reloj {{ proj.professionalPlan.timeZone }}</p>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
              <button type="button" class="btn btn-primary" (click)="downloadJson()">Proyecto de Chronos (.json)</button>
              <button type="button" class="btn" (click)="prepareMspdiExport()">Proyecto XML para ProjectLibre (.xml)</button>
            </div>
          </div>

          <div class="grid-3" style="margin-bottom:1.25rem;">
            <section class="card">
              <span class="eyebrow">1 · Fidelidad total o intercambio XML</span>
              <h2 class="serif" style="margin:0.3rem 0 0.65rem; font-size:1.2rem;">JSON de Chronos y XML ProjectLibre</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.75rem;">
                Usa <strong>.json</strong> para conservar escenarios, riesgos, historial y fidelidad íntegra. Usa <strong>.xml</strong> (MSPDI) para intercambiar calendarios, estructura y enlaces con ProjectLibre.
              </p>
              <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
                <button type="button" class="btn btn-primary btn-sm" (click)="downloadJson()">Descargar .json</button>
                <button type="button" class="btn btn-sm" (click)="prepareMspdiExport()">Revisar y exportar .xml</button>
              </div>
            </section>

            <section class="card">
              <span class="eyebrow">2 · Hoja de cálculo profesional</span>
              <h2 class="serif" style="margin:0.3rem 0 0.65rem; font-size:1.2rem;">Libro Excel (.xlsx)</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.55rem;">
                Sin macros ni fórmulas activas. Valores ausentes permanecen vacíos.
              </p>
              <details style="margin-bottom:0.7rem;">
                <summary style="cursor:pointer; font-size:0.82rem; font-weight:600;">Elegir hojas ({{ selectedXlsxSheets().length }}/{{ allXlsxSheets.length }})</summary>
                <div style="display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:0.25rem 0.6rem; margin-top:0.5rem; font-size:0.78rem;">
                  @for (sheet of allXlsxSheets; track sheet) {
                    <label style="display:flex; align-items:center; gap:0.3rem;">
                      <input type="checkbox" [checked]="selectedXlsxSheets().includes(sheet)" (change)="toggleXlsxSheet(sheet)" />
                      <span>{{ sheet }}</span>
                    </label>
                  }
                </div>
              </details>
              <button type="button" class="btn btn-primary btn-sm" (click)="downloadProXlsx()">Descargar libro Excel (.xlsx)</button>
            </section>

            <section class="card">
              <span class="eyebrow">3 · Tablas para análisis</span>
              <h2 class="serif" style="margin:0.3rem 0 0.65rem; font-size:1.2rem;">Datos CSV</h2>
              <div style="display:grid; gap:0.45rem; margin-bottom:0.7rem;">
                <label style="font-size:0.8rem;">Conjunto de datos
                  <select class="select" [ngModel]="proCsvDataset()" (ngModelChange)="proCsvDataset.set($event)">
                    @for (ds of csvDatasets; track ds.id) { <option [value]="ds.id">{{ ds.label }}</option> }
                  </select>
                </label>
                <label style="font-size:0.8rem;">Separador
                  <select class="select" [ngModel]="csvSeparator()" (ngModelChange)="csvSeparator.set($event)">
                    <option value=";">CSV con «;» (Excel español)</option>
                    <option value=",">CSV con «,» (internacional)</option>
                    <option value="&#9;">TSV (tabulador)</option>
                  </select>
                </label>
              </div>
              <small style="display:block; color:var(--ink-secondary); margin-bottom:0.5rem;">CSV exporta un único conjunto de datos; no es un respaldo completo.</small>
              <button type="button" class="btn btn-sm btn-primary" (click)="downloadProCsv()">Descargar datos CSV</button>
            </section>
          </div>

          @if (mspdiPreview(); as mspdi) {
            <section class="card" style="margin-bottom:1.25rem; border-left:4px solid var(--accent-ink-blue);" aria-labelledby="mspdi-export-heading">
              <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem; margin-bottom:0.65rem;">
                <div>
                  <span class="eyebrow">Previsualización previa a la descarga XML</span>
                  <h2 id="mspdi-export-heading" class="serif" style="margin:0.15rem 0 0; font-size:1.25rem;">Compatibilidad y pérdidas · {{ mspdi.fileName }}</h2>
                </div>
                <div style="display:flex; gap:0.45rem;">
                  <button type="button" class="btn btn-primary btn-sm" (click)="downloadMspdiXml()">Confirmar descarga .xml</button>
                  <button type="button" class="btn btn-sm" (click)="mspdiPreview.set(null)">Cerrar</button>
                </div>
              </div>
              <p style="font-size:0.83rem; margin:0 0 0.6rem;">
                {{ mspdi.counts.tasks }} tareas ({{ mspdi.counts.summaries }} resúmenes, {{ mspdi.counts.milestones }} hitos) ·
                {{ mspdi.counts.dependencies }} dependencias · {{ mspdi.counts.calendars }} calendarios ·
                {{ mspdi.counts.resources }} recursos · {{ mspdi.counts.assignments }} asignaciones.
              </p>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.6rem;">{{ mspdi.compatibility.jsonRecommendation }}</p>
              @if (mspdi.compatibility.nonRepresentableChronosData.length) {
                <div style="margin-bottom:0.7rem; font-size:0.82rem;">
                  <strong>Datos propios de Chronos no representables en MSPDI XML:</strong>
                  <ul style="margin:0.3rem 0 0 1.2rem;">
                    @for (loss of mspdi.compatibility.nonRepresentableChronosData; track $index) { <li>{{ loss }}</li> }
                  </ul>
                </div>
              }
              <div style="overflow-x:auto;">
                <table class="data-table">
                  <thead><tr><th>Bloque</th><th>Concepto</th><th>Estado</th><th>Detalle</th></tr></thead>
                  <tbody>
                    @for (item of mspdi.compatibility.items; track $index) {
                      <tr>
                        <td>{{ item.category }}</td>
                        <td>{{ item.field }}</td>
                        <td><strong>{{ mspdiStatusLabel(item.status) }}</strong></td>
                        <td>{{ item.detail }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </section>
          }

          <!-- Configurable Professional Reports -->
          <section class="card" style="margin-bottom:1.25rem;" aria-labelledby="pro-reports-heading">
            <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:0.75rem; margin-bottom:0.85rem;">
              <div>
                <span class="eyebrow">4 · Informes configurables (17 vistas)</span>
                <h2 id="pro-reports-heading" class="serif" style="margin:0.15rem 0 0; font-size:1.3rem;">Informe PDF / HTML, Excel y CSV</h2>
              </div>
              <div style="display:flex; flex-wrap:wrap; gap:0.4rem;">
                <button type="button" class="btn btn-primary btn-sm" (click)="downloadProReportHtml()">Informe HTML imprimible</button>
                <button type="button" class="btn btn-sm" (click)="downloadProReportPdf()">PDF del informe</button>
                <button type="button" class="btn btn-sm" (click)="downloadProReportXlsx()">Excel del informe</button>
                <button type="button" class="btn btn-sm" (click)="downloadProReportCsv()">CSV del informe</button>
              </div>
            </div>

            <div class="grid-4" style="gap:0.6rem; margin-bottom:0.85rem; font-size:0.82rem;">
              <label class="field">Vista de informe
                <select class="select" [ngModel]="reportKind()" (ngModelChange)="reportKind.set($event); selectedReportColumns.set([])">
                  @for (rk of reportKinds; track rk.id) { <option [value]="rk.id">{{ rk.label }}</option> }
                </select>
              </label>
              <label class="field">Estado real
                <select class="select" [disabled]="!reportFilterSupport().status" [ngModel]="reportStatusFilter()" (ngModelChange)="reportStatusFilter.set($event)">
                  <option value="all">Todos</option>
                  <option value="pending">Pendiente</option>
                  <option value="active">En curso</option>
                  <option value="blocked">Bloqueada</option>
                  <option value="done">Terminada</option>
                </select>
              </label>
              <label class="field">Agrupar por
                <select class="select" [ngModel]="reportGroupBy()" (ngModelChange)="reportGroupBy.set($event)">
                  <option value="none">Sin agrupar</option>
                  <option value="parent">Tarea resumen</option>
                  <option value="owner">Responsable</option>
                  <option value="status">Estado real</option>
                  <option value="currency">Moneda</option>
                </select>
              </label>
              <label class="field">Filtrar responsable
                <input class="input" type="search" [disabled]="!reportFilterSupport().owner" [ngModel]="reportOwnerFilter()" (ngModelChange)="reportOwnerFilter.set($event)" placeholder="Nombre..." />
              </label>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:1rem; align-items:center; margin-bottom:0.85rem; font-size:0.82rem;">
              <label style="display:flex; align-items:center; gap:0.35rem;">
                <input type="checkbox" [disabled]="!reportFilterSupport().critical" [ngModel]="reportOnlyCritical()" (ngModelChange)="reportOnlyCritical.set($event)" /> Solo ruta crítica
              </label>
              <label style="display:flex; align-items:center; gap:0.35rem;">
                <input type="checkbox" [disabled]="!reportFilterSupport().overdue" [ngModel]="reportOnlyOverdue()" (ngModelChange)="reportOnlyOverdue.set($event)" /> Solo tareas vencidas
              </label>
              @if (reportFilterSupport().note; as fNote) {
                <small style="color:var(--ink-secondary);">{{ fNote }}</small>
              }
              @if (currentReport(); as rep) {
                <span class="badge">{{ rep.dataOriginBadge }}</span>
              }
            </div>

            @if (currentReport(); as rep) {
              @if (rep.notes.length) {
                <div style="font-size:0.8rem; color:var(--accent-burgundy); margin-bottom:0.6rem;">
                  @for (note of rep.notes; track $index) { <div>{{ note }}</div> }
                </div>
              }
              <div style="overflow-x:auto; max-height:360px;">
                <table class="data-table">
                  <thead>
                    <tr>
                      @for (col of rep.columns; track col.key) { <th>{{ col.label }}</th> }
                    </tr>
                  </thead>
                  <tbody>
                    @for (grp of rep.groups; track grp.label) {
                      @if (rep.groups.length > 1) {
                        <tr><td [attr.colspan]="rep.columns.length"><strong>{{ grp.label }} ({{ grp.rows.length }})</strong></td></tr>
                      }
                      @for (row of grp.rows.slice(0, 60); track $index) {
                        <tr>
                          @for (col of rep.columns; track col.key) {
                            <td>{{ row[col.key] === null || row[col.key] === undefined || row[col.key] === '' ? '—' : row[col.key] }}</td>
                          }
                        </tr>
                      }
                    }
                  </tbody>
                </table>
              </div>
            }
          </section>

          <!-- Professional Visual Exports -->
          <section class="card" style="margin-bottom:1.5rem;" aria-labelledby="pro-visuals-heading">
            <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-end; gap:0.75rem; margin-bottom:0.85rem;">
              <div>
                <span class="eyebrow">5 · Exportación gráfica paginada</span>
                <h2 id="pro-visuals-heading" class="serif" style="margin:0.15rem 0 0; font-size:1.3rem;">Diagramas vectoriales, PNG y PDF por hojas</h2>
              </div>
              <div style="display:flex; gap:0.4rem;">
                <button type="button" class="btn btn-sm" (click)="expProVisual('svg')">Exportar SVG</button>
                <button type="button" class="btn btn-sm" (click)="expProVisual('png')">Exportar PNG</button>
                <button type="button" class="btn btn-primary btn-sm" (click)="expProVisual('pdf')">Exportar PDF</button>
              </div>
            </div>
            <div class="grid-4" style="gap:0.6rem; font-size:0.82rem;">
              <label class="field">Diagrama
                <select class="select" [ngModel]="visualKind()" (ngModelChange)="visualKind.set($event)">
                  @for (vk of visualKinds; track vk.id) { <option [value]="vk.id">{{ vk.label }}</option> }
                </select>
              </label>
              <label class="field">Papel PDF
                <select class="select" [ngModel]="pdfPaper()" (ngModelChange)="pdfPaper.set($event)">
                  <option value="A4">A4</option>
                  <option value="A3">A3</option>
                  <option value="Letter">Carta (Letter)</option>
                </select>
              </label>
              <label class="field">Orientación PDF
                <select class="select" [ngModel]="pdfOrientation()" (ngModelChange)="pdfOrientation.set($event)">
                  <option value="landscape">Horizontal (apaisado)</option>
                  <option value="portrait">Vertical</option>
                </select>
              </label>
              <label class="field">Escala / Gantt
                <select class="select" [ngModel]="pdfScale()" (ngModelChange)="pdfScale.set($event)">
                  <option value="fit">Ajustar a página</option>
                  <option value="100">100 %</option>
                  <option value="150">150 % (detalle multipágina)</option>
                </select>
              </label>
            </div>
            @if (visualKind() === 'gantt-hours') {
              <div class="grid-3" style="gap:0.6rem; font-size:0.82rem; margin-top:0.6rem;">
                <label class="field">Resolución temporal (se adapta si supera el límite seguro)
                  <select class="select" [ngModel]="ganttZoom()" (ngModelChange)="ganttZoom.set($event)">
                    <option value="hour">Por horas</option>
                    <option value="day">Diaria</option>
                    <option value="week">Semanal</option>
                    <option value="month">Mensual</option>
                  </select>
                </label>
                <label class="field">Desde fecha (opcional)
                  <input class="input mono" type="date" [ngModel]="ganttWindowFrom()" (ngModelChange)="ganttWindowFrom.set($event)" />
                </label>
                <label class="field">Hasta fecha (opcional)
                  <input class="input mono" type="date" [ngModel]="ganttWindowTo()" (ngModelChange)="ganttWindowTo.set($event)" />
                </label>
              </div>
            }
          </section>
        } @else if (store.schedule(); as sched) {
          @if (store.resourceAnalysis(); as res) {
            @if (store.tracking(); as trk) {
              <div class="page-header">
                <div>
                  <span class="eyebrow">Exportación multidimensional e informes reproducibles</span>
                  <h1 class="page-title">Informes, Exportación y Copias de Seguridad</h1>
                </div>
                <button type="button" class="btn btn-primary" (click)="downloadHtmlReport()">
                  Informe HTML imprimible
                </button>
              </div>

              <!-- Export Cards -->
              <div class="grid-3" style="margin-bottom:1.5rem;">
                <section class="card">
                  <span class="eyebrow">Diagramas vectoriales y PDF</span>
                  <h2 class="serif" style="margin:0.3rem 0 0.75rem; font-size:1.25rem;">Gantt, PERT y EDT/WBS</h2>
                  <div style="display:grid; gap:0.5rem;">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                      <span>Cronograma Gantt</span>
                      <div style="display:flex; gap:0.3rem;">
                        <button type="button" class="btn btn-sm" (click)="expDiagram('gantt', 'svg')">SVG</button>
                        <button type="button" class="btn btn-sm" (click)="expDiagram('gantt', 'png')">PNG</button>
                        <button type="button" class="btn btn-sm btn-primary" (click)="expDiagram('gantt', 'pdf')">PDF</button>
                      </div>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                      <span>Red PERT / Precedencias</span>
                      <div style="display:flex; gap:0.3rem;">
                        <button type="button" class="btn btn-sm" (click)="expDiagram('pert', 'svg')">SVG</button>
                        <button type="button" class="btn btn-sm" (click)="expDiagram('pert', 'png')">PNG</button>
                        <button type="button" class="btn btn-sm btn-primary" (click)="expDiagram('pert', 'pdf')">PDF</button>
                      </div>
                    </div>
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                      <span>Árbol EDT / WBS</span>
                      <div style="display:flex; gap:0.3rem;">
                        <button type="button" class="btn btn-sm" (click)="expDiagram('wbs', 'svg')">SVG</button>
                        <button type="button" class="btn btn-sm" (click)="expDiagram('wbs', 'png')">PNG</button>
                        <button type="button" class="btn btn-sm btn-primary" (click)="expDiagram('wbs', 'pdf')">PDF</button>
                      </div>
                    </div>
                  </div>
                </section>

                <section class="card">
                  <span class="eyebrow">Datos tabulares y respaldo</span>
                  <h2 class="serif" style="margin:0.3rem 0 0.75rem; font-size:1.25rem;">Excel (.xlsx), CSV y JSON</h2>
                  <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.85rem;">
                    El XLSX incluye tareas, dependencias, recursos y los datos de calendario necesarios para reproducir el plan.
                  </p>
                  <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
                    <button type="button" class="btn btn-primary btn-sm" (click)="downloadXlsx()">Excel (.xlsx)</button>
                    <label class="visually-hidden" for="csv-sep">Separador CSV</label>
                    <select id="csv-sep" class="select" style="width:auto;" [ngModel]="csvSeparator()" (ngModelChange)="csvSeparator.set($event)">
                      <option value=";">CSV con «;» (Excel en español)</option>
                      <option value=",">CSV con «,»</option>
                      <option value="&#9;">TSV (tabulador)</option>
                    </select>
                    <button type="button" class="btn btn-sm" (click)="downloadCsv()">Descargar CSV (UTF-8)</button>
                    <button type="button" class="btn btn-sm" (click)="downloadJson()">JSON proyecto</button>
                  </div>
                </section>

                <section class="card">
                  <span class="eyebrow">Importación validada</span>
                  <h2 class="serif" style="margin:0.3rem 0 0.75rem; font-size:1.25rem;">Cargar JSON, copia o Excel (.xlsx)</h2>
                  <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0 0 0.85rem;">
                    Admite proyectos, copias completas y borradores portátiles en JSON, además de libros XLSX.
                  </p>
                  <label class="btn btn-sm file-button" style="cursor:pointer;">
                    Seleccionar .json o .xlsx
                    <input type="file" class="visually-hidden" accept=".json,.xlsx" aria-label="Importar proyecto, copia, borrador o libro Excel" (change)="onImport($event)" />
                  </label>
                  @if (importFeedback()) {
                    <div role="alert" style="margin-top:0.65rem; font-size:0.8rem; color:var(--accent-burgundy);">{{ importFeedback() }}</div>
                  }
                </section>
              </div>

              <!-- Executive Summary Tables -->
              <section class="card" style="margin-bottom:1.25rem;">
                <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Resumen de ruta crítica ({{ sched.criticalTaskIds.length }} tareas · {{ unitLabel() }})</h2>
                <div style="overflow-x:auto;">
                  <table class="data-table">
                    <thead>
                      <tr><th>Código</th><th>Tarea</th><th>Inicio</th><th>Fin</th><th>Duración</th><th>Holgura</th><th>PERT Te</th></tr>
                    </thead>
                    <tbody>
                      @for (id of sched.criticalTaskIds; track id) {
                        @let t = getTask(id);
                        @let s = sched.scheduledById[id];
                        @if (t && s) {
                          <tr>
                            <td class="mono">{{ t.code }}</td>
                            <td><strong>{{ t.title }}</strong></td>
                            <td class="mono">{{ s.startDate }}</td>
                            <td class="mono">{{ s.endDate }}</td>
                            <td class="mono">{{ s.durationDays }} d</td>
                            <td class="mono">{{ s.totalFloatDays }} d</td>
                            <td class="mono">{{ s.pertExpectedDays ?? '—' }}</td>
                          </tr>
                        }
                      }
                    </tbody>
                  </table>
                </div>
              </section>

              <section class="card" style="margin-bottom:1.5rem;">
                <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Estado de recursos ({{ res.summaries.length }}) y hitos ({{ trk.milestonesReached }}/{{ trk.milestonesTotal }})</h2>
                <div style="overflow-x:auto;">
                  <table class="data-table">
                    <thead>
                      <tr><th>Recurso</th><th>Rol</th><th>Horas</th><th>Utilización media</th><th>Días sobreasignados</th></tr>
                    </thead>
                    <tbody>
                      @for (r of res.summaries; track r.resourceId) {
                        <tr>
                          <td><strong>{{ r.name }}</strong></td>
                          <td>{{ r.role }}</td>
                          <td class="mono">{{ r.totalAllocatedHours }}h / {{ r.totalCapacityHours }}h</td>
                          <td class="mono">{{ r.avgUtilizationPct }}%</td>
                          <td class="mono">{{ r.overallocatedDays }}</td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              </section>
            }
          }
        }
      } @else if (!store.loading()) {
        <app-empty-welcome />
      }

      <!-- Automatic Backups, External Folder & Restore (always accessible even when empty) -->
      <section id="backups" class="card" style="border-left:4px solid var(--accent-ink-blue);">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:0.75rem; margin-bottom:1rem;">
          <div>
            <span class="eyebrow">Protección de datos · Separación fuera del código fuente</span>
            <h2 class="serif" style="margin:0.2rem 0 0; font-size:1.45rem;">Copias de seguridad automáticas y recuperación</h2>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
            <button id="backup-now-btn" type="button" class="btn btn-primary btn-sm" (click)="runBackupNow()">
              Crear copia ahora
            </button>
            <button type="button" class="btn btn-sm" (click)="downloadFullBackup()">Descargar copia completa (.json)</button>
            <label class="btn btn-sm file-button" style="cursor:pointer;">
              Importar respaldo (.json)
              <input type="file" class="visually-hidden" accept=".json" aria-label="Importar copia de seguridad" (change)="onImport($event)" />
            </label>
          </div>
        </div>

        @if (store.storageStatus(); as st) {
          <div class="grid-2" style="margin-bottom:1rem; font-size:0.82rem;">
            <div class="card" style="background:var(--bg-elevated); padding:0.75rem;">
              <div><strong>Base de datos SQLite (usuario):</strong></div>
              <div class="mono" style="word-break:break-all; color:var(--ink-secondary); margin-top:0.2rem;">{{ st.dbPath }}</div>
              <div style="margin-top:0.55rem;"><strong>Carpeta automática local:</strong></div>
              <div class="mono" style="word-break:break-all; color:var(--ink-secondary); margin-top:0.2rem;">{{ st.defaultBackupDir ?? 'Modo memoria' }}</div>
              @if (st.settings.lastBackupAt) {
                <div style="margin-top:0.55rem; color:var(--ink-muted);">
                  Última copia: <span class="mono">{{ st.settings.lastBackupAt.slice(0, 19).replace('T', ' ') }}</span>
                  ({{ st.settings.lastBackupStatus === 'ok' ? 'Correcta' : 'Con aviso' }})
                </div>
              }
              @if (st.settings.lastBackupError) {
                <div style="margin-top:0.35rem; color:var(--accent-burgundy);">{{ st.settings.lastBackupError }}</div>
              }
              @if (st.settings.destinations?.local; as local) {
                <div>Copia local · {{ local.status !== 'ok' ? 'Pendiente o fallida' : local.verification === 'partial' ? 'Escrita, PARCIAL: contiene filas en cuarentena' : 'Verificada y restaurable' }}</div>
              }
              @if (st.settings.destinations?.external; as external) {
                <div>Copia externa · {{ external.status !== 'ok' ? 'Pendiente o fallida' : external.verification === 'partial' ? 'Escrita, PARCIAL: contiene filas en cuarentena' : 'Verificada y restaurable' }}</div>
              }
              @if (st.settings.lastBackupWarning) {
                <div role="alert" style="color:var(--accent-burgundy);">{{ st.settings.lastBackupWarning }}</div>
              }
              @for (sp of st.space ?? []; track sp.location) {
                <div>{{ sp.location === 'local' ? 'Local' : 'Externa' }}: {{ formatBytes(sp.usedBytes) }} en copias{{ sp.freeBytes !== null ? ' · libre ' + formatBytes(sp.freeBytes) : '' }}
                  @if (sp.warning) { <strong style="color:var(--accent-burgundy);"> · {{ sp.warning }}</strong> }
                </div>
              }
              @if (st.unavailableProjects?.length) {
                <div role="status">Proyectos que requieren revisión en SQLite · {{ st.unavailableProjects?.join(', ') }}</div>
              }
            </div>

            <div class="card" style="background:var(--bg-elevated); padding:0.75rem; display:grid; gap:0.55rem;">
              <label style="display:flex; align-items:center; gap:0.45rem; font-weight:500;">
                <input type="checkbox" [ngModel]="cfgAuto()" (ngModelChange)="cfgAuto.set($event)" />
                Activar copias de seguridad automáticas al guardar o cerrar
              </label>
              <fieldset style="border:1px solid var(--border-subtle); border-radius:6px; padding:0.5rem 0.65rem;">
                <legend style="font-size:0.78rem; font-weight:600;">Retención de copias automáticas</legend>
                <div class="grid-4" style="gap:0.45rem;">
                  <div class="field"><label for="backup-retention-input">Recientes</label>
                    <input id="backup-retention-input" class="input mono" type="number" min="1" max="200" [ngModel]="cfgRetention()" (ngModelChange)="cfgRetention.set(+$event)" /></div>
                  <div class="field"><label for="ret-hourly">Por hora</label>
                    <input id="ret-hourly" class="input mono" type="number" min="0" max="500" [ngModel]="cfgHourly()" (ngModelChange)="cfgHourly.set(+$event)" /></div>
                  <div class="field"><label for="ret-daily">Diarias</label>
                    <input id="ret-daily" class="input mono" type="number" min="0" max="500" [ngModel]="cfgDaily()" (ngModelChange)="cfgDaily.set(+$event)" /></div>
                  <div class="field"><label for="ret-weekly">Semanales</label>
                    <input id="ret-weekly" class="input mono" type="number" min="0" max="500" [ngModel]="cfgWeekly()" (ngModelChange)="cfgWeekly.set(+$event)" /></div>
                </div>
              </fieldset>
              <div style="display:grid; grid-template-columns:1fr; gap:0.55rem; align-items:end;">
                <div class="field">
                  <label for="backup-external-input">Carpeta externa opcional (USB, OneDrive, nube local)</label>
                  <div style="display:flex; gap:0.35rem;">
                    <input id="backup-external-input" class="input mono" [ngModel]="cfgExternalDir()" (ngModelChange)="cfgExternalDir.set($event)" placeholder="Ej. D:\\RespaldoChronos" />
                    <button type="button" class="btn btn-sm" (click)="pickExternalFolder()">Examinar...</button>
                  </div>
                </div>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
                @if (settingsError()) {
                  <span style="font-size:0.78rem; color:var(--accent-burgundy);">{{ settingsError() }}</span>
                } @else {
                  <span style="font-size:0.76rem; color:var(--ink-muted);">Se conservan las {{ cfgRetention() }} copias automáticas más recientes, una por hora ({{ cfgHourly() }} h), por día ({{ cfgDaily() }}) y por semana ({{ cfgWeekly() }}). Las copias manuales y las previas a restaurar no se borran solas.</span>
                }
                <button id="backup-save-settings-btn" type="button" class="btn btn-sm btn-primary" (click)="saveSettings()">Guardar configuración</button>
              </div>
            </div>
          </div>

          <h3 class="serif" style="margin:0 0 0.6rem; font-size:1.15rem;">Copias disponibles para restaurar ({{ st.backups.length }})</h3>
          @if (st.backups.length === 0) {
            <p style="font-size:0.83rem; color:var(--ink-muted); margin:0;">
              Aún no se han generado copias automáticas. Se crearán al guardar cambios en un proyecto o al pulsar "Crear copia ahora".
            </p>
          } @else {
            <div style="overflow-x:auto;">
              <table class="data-table">
                <thead>
                  <tr>
                    <th scope="col">Fecha</th>
                    <th scope="col">Tipo</th>
                    <th scope="col">Archivo</th>
                    <th scope="col">Ubicación</th>
                    <th scope="col">Proyectos</th>
                    <th scope="col">Tamaño</th>
                    <th scope="col">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  @for (b of st.backups; track b.fullPath) {
                    <tr>
                      <td class="mono" style="font-size:0.76rem;">{{ b.createdAt.slice(0, 19).replace('T', ' ') }}</td>
                      <td>
                        <span class="badge">{{ b.kind === 'manual' ? 'Manual' : b.kind === 'pre-restore' ? 'Previa a restaurar' : 'Automática' }}</span>
                        @if (!b.complete) { <span class="badge badge-warning">Parcial</span> }
                        @if (!b.managed) { <span class="badge">Ajena</span> }
                      </td>
                      <td class="mono" style="font-size:0.76rem;">{{ b.filename }}</td>
                      <td><span class="badge">{{ b.location === 'external' ? 'Externa' : 'Local' }}</span></td>
                      <td class="mono">{{ b.projectCount }}</td>
                      <td class="mono">{{ formatBytes(b.sizeBytes) }}</td>
                      <td style="display:flex; gap:0.3rem;">
                        <button type="button" class="btn btn-sm btn-primary" (click)="restoreBackup(b.filename, b.location)">
                          Restaurar…
                        </button>
                        @if (b.managed) {
                          <button type="button" class="btn btn-sm btn-danger" [attr.aria-label]="'Eliminar la copia ' + b.filename" (click)="deleteBackup(b.filename, b.location, b.kind)">Eliminar</button>
                        }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }

          <h3 class="serif" style="margin:1.2rem 0 0.6rem; font-size:1.15rem;">Integridad de los datos</h3>
          <div style="display:flex; gap:0.45rem; flex-wrap:wrap; margin-bottom:0.6rem;">
            <button type="button" class="btn btn-sm" (click)="checkIntegrity()">Comprobar integridad</button>
            <span style="font-size:0.78rem; color:var(--ink-muted);">Física (SQLite), lógica (JSON legible) y restaurabilidad (contrato de importación) por separado.</span>
          </div>
          @if (integrity(); as ig) {
            <div style="font-size:0.82rem; display:grid; gap:0.35rem;">
              <div>Integridad física de SQLite: <strong>{{ ig.physical.join('; ') }}</strong></div>
              <div>Proyectos restaurables: <strong>{{ ig.healthyProjects }}</strong> · elementos de papelera restaurables: <strong>{{ ig.healthyTrash }}</strong></div>
              @for (row of ig.damaged; track row.table + row.id) {
                <div class="card" style="padding:0.5rem; border-left:3px solid var(--accent-burgundy);">
                  <strong>{{ row.table === 'projects' ? 'Proyecto' : 'Papelera' }} {{ row.projectId }}</strong> ·
                  {{ row.level === 'logical' ? 'No se puede leer' : 'Se lee pero no es restaurable' }}: {{ row.reason }} ({{ formatBytes(row.bytes) }})
                  <button type="button" class="btn btn-sm" style="margin-left:0.5rem;" (click)="quarantine(row.table, row.id, row.projectId)">Apartar a cuarentena…</button>
                </div>
              }
              @if (ig.quarantine.length) {
                <div><strong>Cuarentena ({{ ig.quarantine.length }})</strong> — contenido original conservado sin interpretar:</div>
                @for (q of ig.quarantine; track q.id) {
                  <div class="mono" style="font-size:0.74rem;">{{ q.quarantinedAt.slice(0, 19).replace('T', ' ') }} · {{ q.sourceTable }} · {{ q.projectId || q.sourceId }} · {{ formatBytes(q.bytes) }} ·
                    <a [href]="api.quarantineDownloadUrl(q.id)" download>descargar texto original</a></div>
                }
              }
            </div>
          }
        }
      </section>
    </div>
  `,
})
export class ReportsPage {
  readonly store = inject(WorkspaceStore);
  readonly api = inject(ApiService);
  readonly importFeedback = signal<string | null>(null);
  readonly settingsError = signal<string | null>(null);

  readonly cfgAuto = signal(true);
  readonly cfgRetention = signal(10);
  readonly cfgHourly = signal(24);
  readonly cfgDaily = signal(7);
  readonly cfgWeekly = signal(4);
  readonly cfgExternalDir = signal('');
  readonly csvSeparator = signal<';' | ',' | '\t'>(';');
  readonly integrity = signal<IntegrityReport | null>(null);
  readonly allXlsxSheets = PROFESSIONAL_XLSX_SHEETS;
  readonly selectedXlsxSheets = signal<ProfessionalXlsxSheetName[]>([...PROFESSIONAL_XLSX_SHEETS]);
  readonly csvDatasets = PROFESSIONAL_CSV_DATASETS;
  readonly proCsvDataset = signal<ProfessionalCsvDataset>('tasks');
  readonly mspdiPreview = signal<MspdiExportResult | null>(null);
  readonly reportKinds = PROFESSIONAL_REPORT_KINDS;
  readonly reportKind = signal<ProfessionalReportKind>('overview');
  readonly reportFilterSupport = computed(() => REPORT_FILTER_SUPPORT[this.reportKind()]);
  readonly reportStatusFilter = signal<'all' | 'pending' | 'active' | 'blocked' | 'done'>('all');
  readonly reportGroupBy = signal<ReportGroupBy>('none');
  readonly reportOwnerFilter = signal('');
  readonly reportOnlyCritical = signal(false);
  readonly reportOnlyOverdue = signal(false);
  readonly selectedReportColumns = signal<string[]>([]);
  readonly visualKinds = PROFESSIONAL_VISUAL_KINDS;
  readonly visualKind = signal<ProfessionalVisualKind>('gantt-hours');
  readonly pdfPaper = signal<PdfPaperSize>('A4');
  readonly pdfOrientation = signal<PdfOrientation>('landscape');
  readonly pdfScale = signal<PdfScale>('fit');
  readonly ganttZoom = signal<'hour' | 'day' | 'week' | 'month'>('hour');
  readonly ganttWindowFrom = signal('');
  readonly ganttWindowTo = signal('');
  readonly currentReport = computed(() => {
    const proj = this.store.activeProject();
    if (!proj?.professionalPlan) return null;
    const support = this.reportFilterSupport();
    try {
      return buildProfessionalReport(proj, {
        kind: this.reportKind(),
        filterStatus: support.status ? this.reportStatusFilter() : 'all',
        groupBy: this.reportGroupBy(),
        owner: support.owner ? this.reportOwnerFilter() : '',
        onlyCritical: support.critical ? this.reportOnlyCritical() : false,
        onlyOverdue: support.overdue ? this.reportOnlyOverdue() : false,
        columns: this.selectedReportColumns().length ? this.selectedReportColumns() : undefined,
        portfolioProjects: this.store.projects(),
      });
    } catch {
      return null;
    }
  });
  private importer = inject(ImportService);

  constructor() {
    void this.store.refreshStorageStatus();
    effect(() => {
      const st = this.store.storageStatus();
      if (!st) return;
      this.cfgAuto.set(st.settings.autoBackupEnabled);
      this.cfgRetention.set(st.settings.retention?.recent ?? st.settings.retentionCount);
      this.cfgHourly.set(st.settings.retention?.hourly ?? 24);
      this.cfgDaily.set(st.settings.retention?.daily ?? 7);
      this.cfgWeekly.set(st.settings.retention?.weekly ?? 4);
      this.cfgExternalDir.set(st.settings.externalBackupDir ?? '');
    });
  }

  unitLabel(): string {
    const proj = this.store.activeProject();
    return proj ? getDayUnitLabel(proj.calendar) : 'días laborables';
  }

  getTask(id: string) {
    return this.store.activeProject()?.tasks.find((t) => t.id === id);
  }

  formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  }

  /** Downloads the whole library; a library above the import limit comes as several restorable parts (A-40). */
  async downloadFullBackup(): Promise<void> {
    await this.store.attempt('No se pudo descargar la copia', async () => {
      const first = await this.api.downloadBackupPart(1);
      triggerDownload(first.blob, first.filename);
      for (let part = 2; part <= first.parts; part++) {
        const next = await this.api.downloadBackupPart(part);
        triggerDownload(next.blob, next.filename);
      }
      this.store.notify(first.parts > 1
        ? `La biblioteca supera el límite de importación: se descargaron ${first.parts} partes. Restáurelas todas.`
        : 'Copia completa descargada.');
      if (first.omitted) this.store.notify(`${first.omitted} elementos de cuarentena demasiado grandes no caben en la descarga; descárguelos desde Integridad.`, 'error');
    });
  }

  async deleteBackup(filename: string, location: 'local' | 'external', kind: string): Promise<void> {
    if (!window.confirm(`¿Eliminar la copia ${kind === 'manual' ? 'manual' : kind === 'pre-restore' ? 'previa a restaurar' : 'automática'} ${filename}? No se puede deshacer.`)) return;
    await this.store.attempt('No se pudo eliminar la copia', async () => {
      await this.api.deleteBackup(filename, location);
      await this.store.refreshStorageStatus();
      this.store.notify('Copia eliminada.');
    });
  }

  async checkIntegrity(): Promise<void> {
    await this.store.attempt('No se pudo comprobar la integridad', async () => this.integrity.set(await this.api.getIntegrity()));
  }

  async quarantine(table: 'projects' | 'deleted_backups', id: string, projectId: string): Promise<void> {
    if (!window.confirm(`¿Apartar la fila dañada ${projectId} a la cuarentena? Su texto original se conserva y se puede descargar; deja de bloquear copias y listados.`)) return;
    await this.store.attempt('No se pudo apartar la fila', async () => {
      this.integrity.set(await this.api.quarantineRow(table, id));
      await this.store.refreshStorageStatus();
      this.store.notify('Fila apartada a la cuarentena.');
    });
  }

  async pickExternalFolder(): Promise<void> {
    this.settingsError.set(null);
    try {
      const res = await this.api.pickBackupFolder();
      if (res.selectedPath) {
        this.cfgExternalDir.set(res.selectedPath);
      } else if (res.unsupported) {
        this.settingsError.set('Escribe manualmente la ruta absoluta de la carpeta externa.');
      }
    } catch {
      this.settingsError.set('No se pudo abrir el selector gráfico; introduce la ruta manualmente.');
    }
  }

  async saveSettings(): Promise<void> {
    this.settingsError.set(null);
    try {
      await this.store.saveBackupSettings({
        autoBackupEnabled: this.cfgAuto(),
        retention: { recent: this.cfgRetention(), hourly: this.cfgHourly(), daily: this.cfgDaily(), weekly: this.cfgWeekly() },
        externalBackupDir: this.cfgExternalDir().trim() || null,
      });
    } catch (err) {
      this.settingsError.set(err instanceof Error ? err.message : 'Error guardando configuración.');
    }
  }

  async runBackupNow(): Promise<void> {
    await this.store.attempt('No se pudo crear la copia', () => this.store.runManualBackup());
  }

  /** Previews the copy, asks what the package requires, and only then restores. Local settings never change. */
  async restoreBackup(filename: string, location: 'local' | 'external'): Promise<void> {
    await this.store.attempt('No se pudo restaurar la copia', async () => {
      const report = await this.api.previewBackup({ filename, location });
      const summary = `Restaurar ${filename}: ${report.projects.filter((p) => p.status === 'new').length} proyectos nuevos, ` +
        `${report.projects.filter((p) => p.status === 'identical').length} ya presentes, ${report.projects.filter((p) => p.status === 'conflict').length} con otro contenido` +
        `${report.invalidProjects.length ? `, ${report.invalidProjects.length} no restaurables` : ''}. Antes se crea una copia de la situación actual. ¿Continuar?`;
      if (!window.confirm(summary)) return;
      const options = this.importer.decide(report);
      if (!options) return;
      await this.store.restoreFromBackup(filename, location, options);
    });
  }

  async expDiagram(kind: 'gantt' | 'pert' | 'wbs', format: DiagramExportFormat): Promise<void> {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return;
    const svg =
      kind === 'gantt'
        ? renderGanttSvg(proj, sched)
        : kind === 'pert'
          ? renderPertSvg(proj, sched)
          : renderWbsSvg(proj, sched);
    const result = await this.store.attempt('No se pudo exportar el diagrama', () => exportDiagram(svg, format, `chronos-${kind}-${proj.code.toLowerCase()}`, {
      projectName: proj.name,
      diagramTitle: `Diagrama ${kind.toUpperCase()}`,
      subtitle: `${sched.projectStartDate} -> ${sched.projectEndDate} (${sched.totalWorkingDays} ${getDayUnitLabel(proj.calendar)})`,
      footerNote: 'Chronos · Exportacion de diagrama conceptual.',
    }));
    if (result) this.store.notify(result.kind === 'zip'
      ? `El diagrama ocupa ${result.pages} imágenes: se ha descargado un ZIP (${result.filename}).`
      : `${kind.toUpperCase()} exportado: ${result.filename}${result.pages > 1 ? ` (${result.pages} páginas)` : ''}.`);
  }

  downloadXlsx(): void {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return;
    const bytes = exportProjectXlsx(proj, sched);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    triggerDownload(
      new Blob([copy], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      `chronos-${proj.code.toLowerCase()}.xlsx`,
    );
    this.store.notify('Libro Excel (.xlsx) exportado.');
  }

  downloadCsv(): void {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    if (!proj || !sched) return;
    const csv = exportProjectCsv(proj, sched, { separator: this.csvSeparator() });
    triggerDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `chronos-${proj.code.toLowerCase()}.${this.csvSeparator() === '\t' ? 'tsv' : 'csv'}`,
    );
    this.store.notify('CSV exportado.');
  }

  downloadJson(): void {
    const proj = this.store.activeProject();
    if (!proj) return;
    const json = exportProjectJson(proj);
    triggerDownload(
      new Blob([json], { type: 'application/json;charset=utf-8' }),
      `chronos-${proj.code.toLowerCase()}.json`,
    );
    this.store.notify('JSON exportado.');
  }

  mspdiStatusLabel(status: MspdiCompatibilityStatus): string {
    return {
      exact: 'Conservado exactamente',
      converted: 'Convertido',
      partial: 'Parcialmente conservado',
      unrepresentable: 'No representable',
      'pending-external': 'Pendiente de comprobación externa',
    }[status];
  }

  prepareMspdiExport(): void {
    const proj = this.store.activeProject();
    if (!proj) return;
    try {
      this.mspdiPreview.set(exportMspdiXml(proj));
    } catch (err) {
      this.store.notify(err instanceof Error ? err.message : 'Error generando previsualización XML.', 'error');
    }
  }

  downloadMspdiXml(): void {
    const preview = this.mspdiPreview();
    if (!preview) return;
    triggerDownload(new Blob([preview.xml], { type: 'application/xml;charset=utf-8' }), preview.fileName);
    this.store.notify(`XML MSPDI exportado (${preview.fileName}).`);
  }

  toggleXlsxSheet(sheet: ProfessionalXlsxSheetName): void {
    this.selectedXlsxSheets.update((list) =>
      list.includes(sheet) ? list.filter((item) => item !== sheet) : [...list, sheet],
    );
  }

  downloadProXlsx(): void {
    const proj = this.store.activeProject();
    if (!proj?.professionalPlan) return;
    try {
      const bytes = exportProfessionalXlsx(proj, { sheets: this.selectedXlsxSheets(), portfolioProjects: this.store.projects() });
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      triggerDownload(
        new Blob([copy], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        `chronos-pro-${proj.code.toLowerCase()}.xlsx`,
      );
      this.store.notify('Libro Excel profesional (.xlsx) exportado.');
    } catch (err) {
      this.store.notify(err instanceof Error ? err.message : 'Error exportando Excel profesional.', 'error');
    }
  }

  downloadProCsv(): void {
    const proj = this.store.activeProject();
    if (!proj?.professionalPlan) return;
    try {
      const res = exportProfessionalCsv(proj, {
        dataset: this.proCsvDataset(),
        separator: this.csvSeparator(),
        portfolioProjects: this.store.projects(),
      });
      triggerDownload(new Blob([res.content], { type: 'text/csv;charset=utf-8' }), res.filename);
      this.store.notify(`CSV exportado (${res.rowCount} filas). ${res.warning}`);
    } catch (err) {
      this.store.notify(err instanceof Error ? err.message : 'Error exportando CSV profesional.', 'error');
    }
  }

  downloadProReportHtml(): void {
    const rep = this.currentReport();
    if (!rep) return;
    const html = renderProfessionalReportHtml(rep);
    triggerDownload(
      new Blob([html], { type: 'text/html;charset=utf-8' }),
      `chronos-informe-${rep.kind}-${rep.projectCode.toLowerCase()}.html`,
    );
    this.store.notify('Informe HTML imprimible descargado.');
  }

  downloadProReportXlsx(): void {
    const rep = this.currentReport();
    if (!rep) return;
    const bytes = exportProfessionalReportXlsx(rep);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    triggerDownload(
      new Blob([copy], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `chronos-informe-${rep.kind}-${rep.projectCode.toLowerCase()}.xlsx`,
    );
    this.store.notify('Informe Excel (.xlsx) descargado.');
  }

  downloadProReportCsv(): void {
    const rep = this.currentReport();
    if (!rep) return;
    const csv = exportProfessionalReportCsv(rep, this.csvSeparator() as CsvSeparator);
    triggerDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `chronos-informe-${rep.kind}-${rep.projectCode.toLowerCase()}.${this.csvSeparator() === '\t' ? 'tsv' : 'csv'}`,
    );
    this.store.notify('Informe CSV descargado.');
  }

  async downloadProReportPdf(): Promise<void> {
    const rep = this.currentReport();
    if (!rep) return;
    const svg = renderProfessionalReportSvg(rep);
    const result = await this.store.attempt('No se pudo exportar el PDF del informe', () =>
      exportDiagram(svg, 'pdf', `chronos-informe-${rep.kind}-${rep.projectCode.toLowerCase()}`, {
        projectName: rep.projectName,
        diagramTitle: rep.title,
        subtitle: `${rep.dataOriginBadge} · Referencia ${rep.referenceDate}`,
        footerNote: `Chronos 2.0 · ${rep.revisionLabel} · Reloj ${rep.timeZone}`,
        paperSize: this.pdfPaper(),
        orientation: this.pdfOrientation(),
        scale: this.pdfScale(),
      }),
    );
    if (result) this.store.notify(`PDF del informe exportado (${result.pages} páginas).`);
  }

  async expProVisual(format: DiagramExportFormat): Promise<void> {
    const proj = this.store.activeProject();
    if (!proj?.professionalPlan) return;
    try {
      const plan = proj.professionalPlan;
      let windowStart: number | undefined;
      let windowEnd: number | undefined;
      if (this.visualKind() === 'gantt-hours' && (this.ganttWindowFrom() || this.ganttWindowTo())) {
        const clock = new ProjectClock(plan.timeZone);
        if (this.ganttWindowFrom()) windowStart = clock.parseLocal(`${this.ganttWindowFrom()}T00:00`);
        if (this.ganttWindowTo()) windowEnd = clock.parseLocal(`${this.ganttWindowTo()}T23:59`);
      }
      const svg = renderProfessionalVisualSvg(proj, this.visualKind(), {
        zoom: this.visualKind() === 'gantt-hours' ? this.ganttZoom() : undefined,
        windowStart,
        windowEnd,
      });
      const label = this.visualKinds.find((k) => k.id === this.visualKind())?.label ?? this.visualKind();
      const result = await this.store.attempt('No se pudo exportar el diagrama profesional', () =>
        exportDiagram(svg, format, `chronos-${this.visualKind()}-${proj.code.toLowerCase()}`, {
          projectName: proj.name,
          diagramTitle: label,
          subtitle: `Reloj ${proj.professionalPlan!.timeZone} · Inicio ${proj.startDate}`,
          footerNote: 'Chronos 2.0 · Visualización vectorial paginada',
          paperSize: this.pdfPaper(),
          orientation: this.pdfOrientation(),
          scale: this.pdfScale(),
        }),
      );
      if (result) {
        this.store.notify(`${label} exportado: ${result.filename}${result.pages > 1 ? ` (${result.pages} páginas)` : ''}.`);
      }
    } catch (err) {
      this.store.notify(err instanceof Error ? err.message : 'Error generando exportación visual.', 'error');
    }
  }

  downloadHtmlReport(): void {
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    const res = this.store.resourceAnalysis();
    const trk = this.store.tracking();
    if (!proj || !sched || !res || !trk) return;
    const html = renderPrintableHtmlReport(proj, sched, res, trk);
    triggerDownload(
      new Blob([html], { type: 'text/html;charset=utf-8' }),
      `chronos-informe-${proj.code.toLowerCase()}.html`,
    );
    this.store.notify('Informe HTML imprimible descargado.');
  }

  async onImport(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.importFeedback.set(null);
    try {
      const outcome = await this.importer.importFile(file);
      this.store.notify(outcome.message);
    } catch (err) {
      this.importFeedback.set(err instanceof Error ? err.message : 'Error importando archivo.');
    }
  }
}
