import { CommonModule } from '@angular/common';
import { Component, ElementRef, OnDestroy, OnInit, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { getCalendarDayMode, getDayUnitLabel, isValidIsoDate } from '../../../engine/calendar.js';
import { createBlankExerciseProject } from '../../../engine/demoData.js';
import { localToday } from '../../../engine/editing.js';
import { blankImportProject } from '../../../engine/document-import.js';
import {
  ACTIVITY_FIELD_LABELS,
  createEmptyActivityRow,
  isBlankActivityRow,
  parsePastedActivityGrid,
  planTableReplacement,
  projectToActivityRows,
  validateAndBuildProjectFromRows,
  type ActivityField,
  type ActivityTableRow,
  type ColumnMapping,
} from '../../../engine/tabular.js';
import type { ChronosProject, HolidayDef, ScheduleResult, ScheduledTask, WorkCalendar } from '../../../engine/types.js';
import { checkProjectBounds } from '../../../engine/validation.js';
import { WorkspaceStore } from '../services/workspace.store';
import type { EmergencyDraft } from '../services/drafts';

type CalendarPreset = 'working-lv' | 'working-ls' | 'calendar-ld' | 'custom';
type NewCategory = 'professional' | 'simulation' | 'academic';
const ROW_HEIGHT = 44;
const WINDOW_ROWS = 46;
const OVERSCAN_ROWS = 10;

const DAY_LABELS = [
  { day: 1, label: 'L' },
  { day: 2, label: 'M' },
  { day: 3, label: 'X' },
  { day: 4, label: 'J' },
  { day: 5, label: 'V' },
  { day: 6, label: 'S' },
  { day: 0, label: 'D' },
];

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    <div class="container page-shell">
      <div class="page-header">
        <div>
          <h1 class="page-title">Tabla rápida de actividades</h1>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:0.45rem; align-items:center;">
          <button
            type="button"
            class="btn btn-sm"
            [class.btn-primary]="simpleMode()"
            (click)="store.setInterfaceLevel('simple')"
          >
            Sencillo
          </button>
          <button
            type="button"
            class="btn btn-sm"
            [class.btn-primary]="!simpleMode()"
            (click)="store.setInterfaceLevel('professional')"
          >
            Profesional
          </button>
          <button id="table-new-blank-btn" type="button" class="btn btn-sm" (click)="startNewExercise()">
            + Nuevo ejercicio en blanco
          </button>
          <button id="table-paste-modal-btn" type="button" class="btn btn-sm btn-burgundy" (click)="openPasteModal()">
            Pegar desde Excel
          </button>
        </div>
      </div>

      <!-- Project Metadata & Calendar Mode Card -->
      <section class="card" style="margin-bottom:1rem;">
        <div class="grid-3" style="margin-bottom:0.85rem;">
          <div class="field">
            <label for="table-project-name">Nombre del ejercicio o proyecto</label>
            <input
              id="table-project-name"
              class="input"
              [ngModel]="projectName()"
              (ngModelChange)="projectName.set($event); markEdited()"
              placeholder="Ej. Práctica 2 · Camino crítico"
            />
          </div>
          <div class="field">
            <label for="table-project-start">Fecha de inicio del proyecto</label>
            <input
              id="table-project-start"
              class="input mono"
              type="date"
              min="1900-01-01"
              max="2399-12-31"
              [ngModel]="projectStartDate()"
              (ngModelChange)="projectStartDate.set($event); markEdited()"
            />
          </div>
          <div class="field">
            <label>Estado de edición</label>
            <div style="display:flex; align-items:center; gap:0.5rem; padding-top:0.35rem; flex-wrap:wrap;">
              @if (creatingNew()) {
                <span class="badge" style="background:color-mix(in srgb, var(--accent-copper) 16%, transparent); border-color:var(--accent-copper);">
                  {{ newCategoryLabel() }} sin guardar todavía
                </span>
              } @else if (store.activeProject(); as activeProj) {
                <span class="badge">Editando: {{ activeProj.code }}</span>
              }
              <label style="font-size:0.8rem; display:flex; align-items:center; gap:0.3rem; cursor:pointer;">
                <input type="checkbox" [ngModel]="showPertCols()" (ngModelChange)="showPertCols.set($event)" />
                Mostrar PERT (O / M / P)
              </label>
            </div>
          </div>
        </div>

        <!-- Explicit Working vs Natural Calendar Bar -->
        <div style="padding-top:0.75rem; border-top:1px solid var(--border-subtle); display:grid; gap:0.65rem;">
          <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.5rem;">
            <div>
              <strong style="font-size:0.84rem;">Cómputo de días del enunciado:</strong>
              <span style="font-size:0.8rem; color:var(--ink-secondary); margin-left:0.4rem;">
                @if (dayMode() === 'calendar') {
                  <strong>Días naturales (L–D):</strong> cuenta los 7 días de la semana sin omitir fines de semana ni festivos.
                } @else {
                  <strong>Días laborables:</strong> solo avanza en los días marcados abajo y salta los festivos definidos.
                }
              </span>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:0.35rem;">
              <button type="button" class="btn btn-sm" [class.btn-primary]="calendarPreset() === 'working-lv'" (click)="applyCalendarPreset('working-lv')">
                Laborables (L–V)
              </button>
              <button type="button" class="btn btn-sm" [class.btn-primary]="calendarPreset() === 'working-ls'" (click)="applyCalendarPreset('working-ls')">
                Laborables (L–S)
              </button>
              <button id="cal-preset-natural" type="button" class="btn btn-sm" [class.btn-primary]="calendarPreset() === 'calendar-ld'" (click)="applyCalendarPreset('calendar-ld')">
                Días naturales (L–D)
              </button>
              <button type="button" class="btn btn-sm" (click)="showCalendarDetails.set(!showCalendarDetails())">
                {{ showCalendarDetails() ? 'Ocultar festivos/días' : 'Personalizar días y festivos' }}
              </button>
            </div>
          </div>

          @if (showCalendarDetails()) {
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:1rem; background:var(--bg-elevated); padding:0.75rem; border-radius:6px;">
              <div>
                <span class="eyebrow">Días hábiles de la semana</span>
                <div style="display:flex; flex-wrap:wrap; gap:0.35rem; margin-top:0.4rem;">
                  @for (d of dayLabels; track d.day) {
                    <button
                      type="button"
                      class="btn btn-sm"
                      [class.btn-primary]="workingDays().includes(d.day)"
                      [disabled]="dayMode() === 'calendar'"
                      (click)="toggleWorkingDay(d.day)"
                    >
                      {{ d.label }}
                    </button>
                  }
                </div>
                @if (dayMode() === 'calendar') {
                  <p style="font-size:0.75rem; color:var(--ink-muted); margin:0.4rem 0 0;">
                    En modo días naturales se incluyen automáticamente de lunes a domingo.
                  </p>
                }
              </div>

              <div>
                <span class="eyebrow">Festivos no laborables ({{ holidays().length }})</span>
                <div style="display:flex; gap:0.35rem; margin-top:0.4rem;">
                  <input class="input mono" type="date" min="1900-01-01" max="2399-12-31" aria-label="Fecha del festivo" [ngModel]="newHolidayDate()" (ngModelChange)="newHolidayDate.set($event)" style="max-width:150px;" />
                  <input class="input" aria-label="Motivo del festivo" [ngModel]="newHolidayName()" (ngModelChange)="newHolidayName.set($event)" placeholder="Motivo del festivo" />
                  <button type="button" class="btn btn-sm" [disabled]="dayMode() === 'calendar'" (click)="addHoliday()">+ Festivo</button>
                </div>
                <div style="display:flex; flex-wrap:wrap; gap:0.35rem; margin-top:0.45rem;">
                  @for (h of holidays(); track h.date) {
                    <span class="badge mono">
                      {{ h.date }} {{ h.name }}
                      <button type="button" style="border:none; background:none; cursor:pointer; padding:0 0 0 0.3rem;" [attr.aria-label]="'Quitar festivo ' + h.date" (click)="removeHoliday(h.date)">×</button>
                    </span>
                  }
                </div>
              </div>
            </div>
          }
        </div>
      </section>

      <!-- Live Validation Errors / Warnings -->
      @if (liveResult(); as res) {
        @if (!res.ok) {
          <section class="card" role="status" style="margin-bottom:1rem; border-left:4px solid var(--accent-burgundy);">
            <strong style="color:var(--accent-burgundy);">Errores detectados en la tabla ({{ res.issues.length }}) · no se guardará hasta corregirlos:</strong>
            <ul style="margin:0.4rem 0 0; padding-left:1.2rem; font-size:0.83rem;">
              @for (iss of res.issues.slice(0, 30); track $index) {
                <li>{{ iss.message }}</li>
              }
            </ul>
          </section>
        } @else if (res.warnings.length > 0) {
          <section class="card" style="margin-bottom:1rem; border-left:4px solid var(--accent-copper);">
            <strong style="color:var(--accent-copper);">Avisos de planificación ({{ res.warnings.length }}):</strong>
            <ul style="margin:0.4rem 0 0; padding-left:1.2rem; font-size:0.83rem;">
              @for (w of res.warnings.slice(0, 30); track $index) {
                <li>{{ w.message }}</li>
              }
            </ul>
          </section>
        }
      }

      <!-- Live Summary Strip -->
      @if (liveSchedule(); as sched) {
        <div class="grid-4" style="margin-bottom:1rem;">
          <div class="card">
            <span class="eyebrow">Duración total del proyecto</span>
            <div class="mono" style="font-size:1.3rem; font-weight:600;">
              {{ sched.totalWorkingDays }} {{ unitLabel() }}
            </div>
          </div>
          <div class="card">
            <span class="eyebrow">Ventana calculada</span>
            <div class="mono" style="font-size:1.05rem; font-weight:600;">
              {{ sched.projectStartDate }} → {{ sched.projectEndDate }}
            </div>
          </div>
          <div class="card">
            <span class="eyebrow">Ruta crítica</span>
            <div class="mono" style="font-size:1.05rem; font-weight:600;">
              {{ criticalCodesText() || '—' }}
            </div>
          </div>
          <div class="card">
            <span class="eyebrow">Resumen PERT (si aplica)</span>
            <div class="mono" style="font-size:1.05rem; font-weight:600;">
              @if (sched.pertSummary.hasPertTasks) {
                Duración con medias PERT: {{ sched.pertSummary.criticalMeanDays | number:'1.0-2' }} d
              } @else {
                CPM determinista
              }
            </div>
          </div>
        </div>
      }

      <!-- Editable Excel-style Grid -->
      <section class="card" style="padding:0.85rem;">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.5rem; margin-bottom:0.75rem;">
          <span style="font-size:0.82rem; color:var(--ink-secondary);">
            Consejo: puedes pegar directamente con <kbd class="mono">Ctrl+V</kbd> filas copiadas desde Excel (código, tarea, duración, predecesoras...) o usar <strong>Pegar desde Excel</strong>.
          </span>
          <div style="display:flex; flex-wrap:wrap; gap:0.4rem;">
            <button type="button" class="btn btn-sm" (click)="addRows(1)">+ Fila</button>
            <button type="button" class="btn btn-sm" (click)="addRows(5)">+ 5 filas</button>
            <button id="table-save-btn" type="button" class="btn btn-primary btn-sm" [disabled]="!canSave()" (click)="saveAndGenerate()">
              Guardar y generar Gantt / PERT
            </button>
            @if (!creatingNew() && store.activeProject()) {
              <button type="button" class="btn btn-sm" (click)="goTo('/gantt')">Ver Gantt →</button>
              <button type="button" class="btn btn-sm" (click)="goTo('/network')">Ver PERT/CPM →</button>
            }
          </div>
        </div>

        @if (virtualized()) {
          <div class="table-window-controls">
            <button type="button" class="btn btn-sm" [disabled]="windowStart() === 0" (click)="moveWindow(-24)">Filas anteriores</button>
            <span>Filas {{ windowStart() + 1 }}–{{ windowEnd() }} de {{ rows().length }}</span>
            <button type="button" class="btn btn-sm" [disabled]="windowEnd() === rows().length" (click)="moveWindow(24)">Más filas</button>
          </div>
        }
        <div #gridViewport class="activity-viewport" [class.windowed]="virtualized()" (scroll)="handleGridScroll($event)" (paste)="onTablePaste($event)">
          <table class="data-table excel-table" [attr.aria-rowcount]="rows().length + 1">
            <thead>
              <tr>
                <th style="width:76px;">Código</th>
                <th style="min-width:210px;">Nombre de tarea</th>
                <th style="width:84px;">Duración</th>
                <th style="min-width:145px;">Predecesoras</th>
                @if (!simpleMode()) {
                  <th style="width:78px;">Tipo</th>
                  <th style="width:78px;">Lag / Ad.</th>
                  <th style="min-width:130px;">Responsable</th>
                }
                @if (showPertCols() || !simpleMode()) {
                  <th style="width:62px;" title="Optimista">PERT O</th>
                  <th style="width:62px;" title="Probable">PERT M</th>
                  <th style="width:62px;" title="Pesimista">PERT P</th>
                }
                <th style="width:94px;">Inicio</th>
                <th style="width:94px;">Fin</th>
                <th style="width:66px;">Holgura</th>
                <th style="width:72px;">Ruta</th>
                <th style="width:42px;"></th>
              </tr>
            </thead>
            <tbody>
              @if (windowStart() > 0) {
                <tr aria-hidden="true"><td class="table-spacer" colspan="15" [style.height.px]="windowStart() * rowHeight"></td></tr>
              }
              @for (row of windowRows(); track row.rowId; let offset = $index) {
                @let i = windowStart() + offset;
                @let schedInfo = rowSchedule(row.code);
                <tr [class.row-error]="rowHasError(i)" [attr.aria-rowindex]="i + 2">
                  <td>
                    <input class="excel-cell mono" [ngModel]="row.code" (ngModelChange)="updateRow(i, { code: $event })" placeholder="A" aria-label="Código de actividad" />
                  </td>
                  <td>
                    <input class="excel-cell" [ngModel]="row.title" (ngModelChange)="updateRow(i, { title: $event })" placeholder="Nombre de tarea..." aria-label="Nombre de tarea" />
                  </td>
                  <td>
                    <input class="excel-cell mono" [ngModel]="row.durationText" (ngModelChange)="updateRow(i, { durationText: $event })" placeholder="3" aria-label="Duración" />
                  </td>
                  <td>
                    <input class="excel-cell mono" [ngModel]="row.predecessorsText" (ngModelChange)="updateRow(i, { predecessorsText: $event })" placeholder="Ej. A, B o A(SS+1)" aria-label="Predecesoras" />
                  </td>
                  @if (!simpleMode()) {
                    <td>
                      <select class="excel-cell mono" [ngModel]="row.depType" (ngModelChange)="updateRow(i, { depType: $event })" aria-label="Tipo de dependencia">
                        <option value="FS">FS</option>
                        <option value="SS">SS</option>
                        <option value="FF">FF</option>
                        <option value="SF">SF</option>
                      </select>
                    </td>
                    <td>
                      <input class="excel-cell mono" [ngModel]="row.lagText" (ngModelChange)="updateRow(i, { lagText: $event })" placeholder="0" aria-label="Adelanto o retraso" />
                    </td>
                    <td>
                      <input class="excel-cell" [ngModel]="row.ownerName" (ngModelChange)="updateRow(i, { ownerName: $event })" placeholder="Equipo" aria-label="Responsable" />
                    </td>
                  }
                  @if (showPertCols() || !simpleMode()) {
                    <td><input class="excel-cell mono" [ngModel]="row.pertO" (ngModelChange)="updateRow(i, { pertO: $event })" placeholder="O" aria-label="PERT Optimista" /></td>
                    <td><input class="excel-cell mono" [ngModel]="row.pertM" (ngModelChange)="updateRow(i, { pertM: $event })" placeholder="M" aria-label="PERT Probable" /></td>
                    <td><input class="excel-cell mono" [ngModel]="row.pertP" (ngModelChange)="updateRow(i, { pertP: $event })" placeholder="P" aria-label="PERT Pesimista" /></td>
                  }
                  <td class="mono" style="font-size:0.76rem;">{{ schedInfo?.startDate ?? '—' }}</td>
                  <td class="mono" style="font-size:0.76rem;">{{ schedInfo?.endDate ?? '—' }}</td>
                  <td class="mono" style="font-size:0.78rem;">{{ schedInfo ? schedInfo.totalFloatDays + ' d' : '—' }}</td>
                  <td>
                    @if (schedInfo?.isCritical) {
                      <span class="badge badge-critical" style="font-size:0.66rem;">CRÍT</span>
                    } @else if (schedInfo) {
                      <span class="badge" style="font-size:0.66rem;">Normal</span>
                    }
                  </td>
                  <td>
                    <button type="button" class="btn btn-sm btn-danger" (click)="removeRow(i)" title="Eliminar fila" [attr.aria-label]="'Eliminar fila ' + (i + 1)">×</button>
                  </td>
                </tr>
              }
              @if (windowEnd() < rows().length) {
                <tr aria-hidden="true"><td class="table-spacer" colspan="15" [style.height.px]="(rows().length - windowEnd()) * rowHeight"></td></tr>
              }
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- Paste from Excel Modal: preview, column assignment and explicit mode (A-02, A-14, A-43) -->
    @if (pasteOpen()) {
      <div class="modal-backdrop" (click)="closePaste()">
        <div class="modal-card" style="width:min(900px, 96vw); max-height:92vh; overflow:auto;" (click)="$event.stopPropagation()"
             (keydown.escape)="closePaste()" role="dialog" aria-modal="true" aria-labelledby="paste-title">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.65rem;">
            <strong id="paste-title" class="serif" style="font-size:1.25rem;">Pegar actividades desde Excel / Calc</strong>
            <button type="button" class="btn btn-sm" (click)="closePaste()">Cerrar (Esc)</button>
          </div>
          <p style="font-size:0.83rem; color:var(--ink-secondary); margin:0 0 0.65rem;">
            Copia las celdas en Excel y pégalas abajo (con o sin fila de cabecera). Se reconocen cabeceras como
            <span class="mono">Código | Tarea | Duración | Predecesoras (Precedentes, Antecesoras…) | Tipo | Lag | Responsable | O | M | P</span>.
            Sin predecesoras: deja la celda vacía.
          </p>
          <label for="excel-paste-textarea" class="visually-hidden">Datos pegados</label>
          <textarea
            id="excel-paste-textarea"
            class="input mono"
            rows="7"
            style="width:100%; font-size:0.8rem;"
            autofocus
            [ngModel]="pasteText()"
            (ngModelChange)="pasteText.set($event); pasteMapping.set({})"
            placeholder="Codigo&#9;Nombre&#9;Duracion&#9;Predecesoras&#10;A&#9;Analisis&#9;3&#9;&#10;B&#9;Diseno&#9;4&#9;A"
          ></textarea>
          @if (pastePreview(); as prev) {
            <div style="font-size:0.78rem; color:var(--ink-secondary); margin:0.5rem 0;">
              Detectadas <strong>{{ prev.rows.length }}</strong> filas ({{ prev.detectedFormat }}).
            </div>
            @if (prev.columns.length) {
              <div style="overflow-x:auto; margin-bottom:0.6rem;">
                <table class="data-table" style="font-size:0.76rem;">
                  <thead>
                    <tr>
                      @for (col of prev.columns; track col.index) {
                        <th style="min-width:110px;">
                          <label class="visually-hidden" [attr.for]="'map-' + col.index">Campo de la columna {{ col.index + 1 }}</label>
                          <select class="select" [id]="'map-' + col.index" [ngModel]="col.field ?? (pasteMapping()[col.index] === 'ignore' ? 'ignore' : '')"
                                  (ngModelChange)="setColumnField(col.index, $event)">
                            <option value="">— sin asignar —</option>
                            <option value="ignore">Ignorar columna</option>
                            @for (f of fieldOptions; track f.value) { <option [value]="f.value">{{ f.label }}</option> }
                          </select>
                          <div class="mono" style="font-weight:400; text-transform:none;">{{ col.header ?? 'Columna ' + (col.index + 1) }}</div>
                        </th>
                      }
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of prev.rows.slice(0, 5); track row.rowId) {
                      <tr>
                        @for (col of prev.columns; track col.index) { <td class="mono">{{ cellPreview(row, col.field) }}</td> }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
            @if (prev.issues.length) {
              <ul role="alert" style="margin:0 0 0.6rem; padding-left:1.2rem; font-size:0.8rem; color:var(--accent-burgundy);">
                @for (issue of prev.issues; track $index) { <li>{{ issue.message }}</li> }
              </ul>
            }
          }
          <div style="display:flex; justify-content:flex-end; gap:0.5rem; margin-top:0.75rem; flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" [disabled]="!pasteUsable()" (click)="applyPaste('append')">Añadir filas al final</button>
            <button type="button" class="btn btn-sm" [disabled]="!pasteUsable()" (click)="applyPaste('update')"
                    title="Actualiza las actividades con el mismo código y añade las nuevas; las demás se conservan y siguen visibles">Actualizar por código</button>
            <button id="excel-paste-replace-btn" type="button" class="btn btn-primary btn-sm" [disabled]="!pasteUsable()" (click)="applyPaste('replace')">Reemplazar todas las actividades…</button>
          </div>
        </div>
      </div>
    }
  `,
  styles: `
    .activity-viewport { overflow-x: auto; }
    .activity-viewport.windowed { max-height: min(57vh, 660px); overflow: auto; overflow-anchor: none; }
    .windowed thead { position: sticky; top: 0; z-index: 1; background: var(--bg-surface); }
    .windowed tbody tr[aria-rowindex] { height: 44px; }
    .windowed td { white-space: nowrap; }
    .windowed td.table-spacer { padding: 0; border: 0; }
    .table-window-controls { display: flex; flex-wrap: wrap; align-items: center; gap: .55rem; margin-bottom: .45rem; }
  `,
})
export class TablePage implements OnInit, OnDestroy {
  readonly store = inject(WorkspaceStore);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly deferredRows = signal<ActivityTableRow[] | null>(null);
  private readonly scrollRow = signal(0);
  private readonly gridViewport = viewChild<ElementRef<HTMLDivElement>>('gridViewport');
  readonly rowHeight = ROW_HEIGHT;
  private staged: EmergencyDraft | null = null;
  private hasPendingEdits = false;
  private savingTable = false;
  /** Generation of the edits: a timer or a response from an older generation/project is ignored. */
  private generation = 0;
  private unregisterEditor: (() => void) | null = null;
  readonly fieldOptions = (Object.entries(ACTIVITY_FIELD_LABELS) as [ActivityField, string][]).map(([value, label]) => ({ value, label }));
  readonly pasteMapping = signal<ColumnMapping>({});
  private readonly removedTaskIds = signal<string[]>([]);

  readonly dayLabels = DAY_LABELS;
  readonly simpleMode = computed(() => this.store.interfaceLevel() === 'simple');
  readonly showPertCols = signal(false);
  readonly showCalendarDetails = signal(false);
  readonly creatingNew = signal(false);

  readonly projectName = signal('Ejercicio de Planificación');
  readonly projectStartDate = signal(localToday());
  readonly dayMode = signal<'working' | 'calendar'>('working');
  readonly workingDays = signal<number[]>([1, 2, 3, 4, 5]);
  readonly holidays = signal<HolidayDef[]>([]);
  readonly rows = signal<ActivityTableRow[]>([
    createEmptyActivityRow(0),
    createEmptyActivityRow(1),
    createEmptyActivityRow(2),
  ]);
  readonly virtualized = computed(() => this.rows().length > 100);
  readonly windowStart = computed(() => this.virtualized()
    ? Math.max(0, Math.min(this.scrollRow() - OVERSCAN_ROWS, this.rows().length - WINDOW_ROWS)) : 0);
  readonly windowEnd = computed(() => this.virtualized() ? Math.min(this.rows().length, this.windowStart() + WINDOW_ROWS) : this.rows().length);
  readonly windowRows = computed(() => this.rows().slice(this.windowStart(), this.windowEnd()));

  readonly newHolidayDate = signal('');
  readonly newHolidayName = signal('');

  readonly pasteOpen = signal(false);
  readonly pasteText = signal('');

  private draftBaseProject = signal<ChronosProject>(
    createBlankExerciseProject({ name: 'Ejercicio de Planificación' }),
  );
  private lastLoadedProjectId: string | null = null;
  /** The stored project object the rows were built from (or saved into). */
  private lastLoadedProject: ChronosProject | null = null;

  constructor() {
    this.route.queryParamMap.subscribe((params) => {
      if (params.get('new') === '1') {
        const category = params.get('category');
        void this.startNewExercise(category === 'professional' || category === 'simulation' ? category : 'academic');
      }
    });

    effect(() => {
      const recovery = this.store.tableRecovery();
      if (recovery?.table) {
        this.restoreTableDraft(recovery);
        this.store.tableRecovery.set(null);
        return;
      }
      const active = this.store.activeProject();
      const loadedFlag = !this.store.loading();
      if (!loadedFlag) return;

      if (!active && !this.creatingNew() && this.store.projects().length === 0) {
        this.resetToBlank();
        return;
      }

      if (active && !this.creatingNew() && active.id !== this.lastLoadedProjectId) {
        this.loadFromProject(active);
      } else if (active && !this.creatingNew() && active !== this.lastLoadedProject) {
        // Same project changed elsewhere (undo/redo, restore, inspector): follow it when nothing is pending (A-10).
        if (!this.hasPendingEdits) this.loadFromProject(active, true);
        else this.draftBaseProject.set(structuredClone(active));
        this.lastLoadedProject = active;
      }
    });
  }

  ngOnInit(): void {
    // The Table is a pending editor of the project whose rows are loaded (A-08, A-24).
    const page = this;
    this.unregisterEditor = this.store.registerPendingEditor({
      get projectId() { return page.creatingNew() ? '' : page.draftBaseProject().id; },
      hasPending: () => this.hasPendingEdits,
      flush: async () => this.creatingNew() || !this.canSave() ? false : this.saveAndGenerate(true),
    });
    this.store.registerActiveSaver(async () => {
      if (this.canSave()) {
        await this.saveAndGenerate();
      } else {
        this.store.notify('Revisa los errores de la tabla antes de guardar.');
      }
    });
  }

  ngOnDestroy(): void {
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.store.registerActiveSaver(null);
    this.unregisterEditor?.();
    if (this.staged) this.store.offerDraftRecovery();
  }

  private scheduleAutoSave(): void {
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    const generation = ++this.generation;
    this.hasPendingEdits = true;
    const projectId = this.draftBaseProject().id;
    this.staged = this.store.stageDraft(this.draftBaseProject(), {
      rows: this.rows(),
      removedTaskIds: this.removedTaskIds(),
      creating: this.creatingNew(),
      name: this.projectName(),
      startDate: this.projectStartDate(),
      calendar: this.currentCalendar(),
    });
    if (this.creatingNew() || !this.store.activeProject()) return;
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      // Only the latest edit of the same project triggers the automatic save.
      if (generation !== this.generation || projectId !== this.draftBaseProject().id) return;
      if (this.canSave() && !this.creatingNew()) void this.saveAndGenerate(true);
    }, 900);
  }

  markEdited(): void {
    this.scheduleAutoSave();
  }

  private loadFromProject(proj: ChronosProject, keepBlankRows = false): void {
    if (proj.id !== this.lastLoadedProjectId) this.resetGridViewport();
    this.flushPreview();
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.generation++;
    this.staged = null;
    this.hasPendingEdits = false;
    this.removedTaskIds.set([]);
    this.lastLoadedProjectId = proj.id;
    this.lastLoadedProject = proj;
    const blanks = keepBlankRows ? this.rows().filter(isBlankActivityRow) : [];
    this.creatingNew.set(false);
    this.draftBaseProject.set(structuredClone(proj));
    this.projectName.set(proj.name);
    this.projectStartDate.set(proj.startDate);
    const mode = getCalendarDayMode(proj.calendar);
    this.dayMode.set(mode);
    this.workingDays.set([...proj.calendar.workingDays]);
    this.holidays.set([...proj.calendar.holidays]);
    const extracted = projectToActivityRows(proj);
    this.rows.set(extracted.length > 0 || blanks.length ? [...extracted, ...blanks] : [createEmptyActivityRow(0)]);
    if (proj.tasks.some((t) => t.pert !== null)) {
      this.showPertCols.set(true);
    }
  }

  /** A new blank exercise never hides unsaved work: it saves it, or keeps the draft and offers it (B-03). */
  async startNewExercise(category: NewCategory = 'academic'): Promise<void> {
    if (this.hasPendingEdits) {
      const saved = !this.creatingNew() && this.canSave() ? await this.saveAndGenerate(true) : false;
      if (!saved) {
        const information = this.staged
          ? 'La tabla tiene cambios en un borrador local que puedes recuperar.'
          : 'La tabla tiene cambios pendientes. El navegador no ha podido guardar un borrador.';
        if (!window.confirm(`${information} ¿Empezar un ejercicio nuevo?`)) return;
        if (this.staged) this.store.offerDraftRecovery();
      }
    }
    this.resetToBlank(category);
  }

  private resetToBlank(category: NewCategory = 'academic'): void {
    this.resetGridViewport();
    this.flushPreview();
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.generation++;
    this.staged = null;
    this.hasPendingEdits = false;
    this.removedTaskIds.set([]);
    this.creatingNew.set(true);
    this.lastLoadedProjectId = null;
    this.lastLoadedProject = null;
    const today = localToday();
    const blank = category === 'academic' ? createBlankExerciseProject({
      name: 'Nuevo Ejercicio de Clase',
      startDate: today,
      dayMode: 'working',
    }) : blankImportProject(category === 'simulation' ? 'Nueva simulación' : 'Nuevo proyecto', today, category);
    this.draftBaseProject.set(blank);
    this.projectName.set(blank.name);
    this.projectStartDate.set(blank.startDate);
    this.dayMode.set('working');
    this.workingDays.set([1, 2, 3, 4, 5]);
    this.holidays.set([]);
    this.rows.set([createEmptyActivityRow(0), createEmptyActivityRow(1), createEmptyActivityRow(2)]);
  }

  private restoreTableDraft(draft: EmergencyDraft): void {
    this.resetGridViewport();
    this.flushPreview();
    const table = draft.table!;
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.staged = draft;
    this.hasPendingEdits = true;
    this.lastLoadedProjectId = table.creating ? null : draft.project.id;
    this.lastLoadedProject = this.store.projects().find((project) => project.id === draft.project.id) ?? null;
    this.generation++;
    this.creatingNew.set(table.creating);
    this.draftBaseProject.set(draft.project);
    this.projectName.set(table.name);
    this.projectStartDate.set(table.startDate);
    this.dayMode.set(getCalendarDayMode(table.calendar));
    this.workingDays.set([...table.calendar.workingDays]);
    this.holidays.set([...table.calendar.holidays]);
    this.rows.set(table.rows);
    this.removedTaskIds.set(table.removedTaskIds);
    if (table.rows.some((row) => row.pertO || row.pertM || row.pertP)) this.showPertCols.set(true);
    this.store.setSaveState(draft.project.id, 'local');
  }

  readonly calendarPreset = computed<CalendarPreset>(() => {
    if (this.dayMode() === 'calendar') return 'calendar-ld';
    const w = [...this.workingDays()].sort().join(',');
    if (w === '1,2,3,4,5' && this.holidays().length === 0) return 'working-lv';
    if (w === '1,2,3,4,5,6' && this.holidays().length === 0) return 'working-ls';
    return 'custom';
  });

  readonly currentCalendar = computed<WorkCalendar>(() => ({
    dayMode: this.dayMode(),
    workingDays: this.dayMode() === 'calendar' ? [0, 1, 2, 3, 4, 5, 6] : this.workingDays(),
    holidays: this.dayMode() === 'calendar' ? [] : this.holidays(),
    hoursPerDay: this.draftBaseProject().calendar.hoursPerDay || 8,
  }));

  readonly unitLabel = computed(() => getDayUnitLabel(this.currentCalendar()));
  readonly newCategoryLabel = computed(() => {
    const category = this.draftBaseProject().category;
    return category === 'simulation' ? 'Simulación' : category === 'professional' ? 'Proyecto' : 'Ejercicio';
  });

  readonly liveResult = computed(() => {
    const start = this.projectStartDate();
    if (!isValidIsoDate(start)) {
      return {
        ok: false as const,
        issues: [{ rowIndex: null, message: 'Fecha de inicio inválida.', severity: 'error' as const }],
      };
    }
    const base: ChronosProject = {
      ...this.draftBaseProject(),
      name: this.projectName().trim() || 'Proyecto sin título',
      startDate: start,
      calendar: this.currentCalendar(),
    };
    const built = validateAndBuildProjectFromRows(base, this.deferredRows() ?? this.rows(), this.removedTaskIds(),
      { skipSimulation: true });
    if (!built.ok) return built;
    // The complete result must also fit the storage contract (horizon, size), so saving cannot fail later.
    const bound = checkProjectBounds(built.project, built.schedule);
    return bound ? { ok: false as const, issues: [{ rowIndex: null, message: bound, severity: 'error' as const }] } : built;
  });

  readonly liveSchedule = computed<ScheduleResult | null>(() => {
    const res = this.liveResult();
    return res.ok ? res.schedule : null;
  });

  readonly criticalCodesText = computed(() => {
    const res = this.liveResult();
    if (!res.ok) return '';
    const codes = new Map(res.project.tasks.map((task) => [task.id, task.code]));
    const paths = res.schedule.criticalPaths;
    return paths.slice(0, 3).map((path) => {
      const visible = path.length > 16 ? [...path.slice(0, 12), '…', ...path.slice(-3)] : path;
      return visible.map((id) => codes.get(id) ?? id).join(' → ');
    }).join(' / ') + (paths.length > 3 || res.schedule.criticalPathsTruncated ? ' / …' : '');
  });

  readonly canSave = computed(() => this.liveResult().ok);

  readonly pastePreview = computed(() => {
    const txt = this.pasteText();
    return txt.trim() ? parsePastedActivityGrid(txt, { mapping: this.pasteMapping() }) : null;
  });

  readonly pasteUsable = computed(() => {
    const prev = this.pastePreview();
    return !!prev && prev.rows.length > 0 && !prev.issues.some((issue) => issue.severity === 'error');
  });

  setColumnField(index: number, value: string): void {
    this.pasteMapping.update((mapping) => {
      const next = { ...mapping };
      if (value === '') delete next[index];
      else next[index] = value as ActivityField | 'ignore';
      return next;
    });
  }

  cellPreview(row: ActivityTableRow, field: ActivityField | null): string {
    if (!field) return '';
    const map: Record<ActivityField, string> = { code: row.code, title: row.title, duration: row.durationText,
      predecessors: row.predecessorsText, type: row.depType, lag: row.lagText, owner: row.ownerName,
      pertO: row.pertO, pertM: row.pertM, pertP: row.pertP };
    return map[field];
  }

  closePaste(): void {
    this.pasteOpen.set(false);
    document.getElementById('table-paste-modal-btn')?.focus();
  }

  applyCalendarPreset(preset: CalendarPreset): void {
    if (preset === 'calendar-ld') {
      this.dayMode.set('calendar');
      this.workingDays.set([0, 1, 2, 3, 4, 5, 6]);
    } else if (preset === 'working-lv') {
      this.dayMode.set('working');
      this.workingDays.set([1, 2, 3, 4, 5]);
    } else if (preset === 'working-ls') {
      this.dayMode.set('working');
      this.workingDays.set([1, 2, 3, 4, 5, 6]);
    }
    this.scheduleAutoSave();
  }

  toggleWorkingDay(day: number): void {
    if (this.dayMode() === 'calendar') return;
    const current = this.workingDays();
    if (current.includes(day)) {
      if (current.length > 1) {
        this.workingDays.set(current.filter((d) => d !== day));
      }
    } else {
      this.workingDays.set([...current, day]);
    }
    this.scheduleAutoSave();
  }

  addHoliday(): void {
    const d = this.newHolidayDate().trim();
    if (!isValidIsoDate(d)) return;
    if (this.holidays().some((h) => h.date === d)) return;
    this.holidays.update((list) => [
      ...list,
      { date: d, name: this.newHolidayName().trim() || 'Festivo' },
    ]);
    this.newHolidayDate.set('');
    this.newHolidayName.set('');
    this.scheduleAutoSave();
  }

  removeHoliday(date: string): void {
    this.holidays.update((list) => list.filter((h) => h.date !== date));
    this.scheduleAutoSave();
  }

  addRows(count: number): void {
    this.flushPreview();
    this.rows.update((list) => {
      const next = [...list];
      for (let i = 0; i < count; i++) {
        next.push(createEmptyActivityRow(next.length));
      }
      return next;
    });
    this.scheduleAutoSave();
    if (this.virtualized()) this.scrollToRow(this.rows().length - 1);
  }

  removeRow(idx: number): void {
    this.flushPreview();
    const row = this.rows()[idx];
    if (!row) return;
    if (this.draftBaseProject().tasks.some((task) => task.id === row.rowId)) {
      this.removedTaskIds.update((ids) => [...ids, row.rowId]);
    }
    this.rows.update((list) => list.length > 1 ? list.filter((_, i) => i !== idx) : [createEmptyActivityRow(0)]);
    this.scheduleAutoSave();
  }

  updateRow(idx: number, patch: Partial<ActivityTableRow>): void {
    if (this.virtualized()) {
      if (this.previewTimer) clearTimeout(this.previewTimer);
      this.deferredRows.update((previous) => previous ?? this.rows());
      this.previewTimer = setTimeout(() => this.flushPreview(), 140);
    }
    this.rows.update((list) => list.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
    this.scheduleAutoSave();
  }

  private flushPreview(): void {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.deferredRows.set(null);
  }

  private resetGridViewport(): void { this.scrollToRow(0); }
  moveWindow(delta: number): void { this.scrollToRow(Math.max(0, this.scrollRow() + delta)); }

  private scrollToRow(row: number): void {
    const viewport = this.gridViewport()?.nativeElement;
    if (viewport) viewport.scrollTop = row * ROW_HEIGHT;
    this.scrollRow.set(viewport ? Math.floor(viewport.scrollTop / ROW_HEIGHT) : 0);
  }

  handleGridScroll(event: Event): void {
    if (this.virtualized()) this.scrollRow.set(Math.floor((event.target as HTMLElement).scrollTop / ROW_HEIGHT));
  }

  // Per-row lookups are built once per result: a linear search per row made 5000 rows quadratic.
  private readonly errorRows = computed(() => {
    const res = this.liveResult();
    return new Set(res.ok ? [] : res.issues.map((iss) => iss.rowIndex));
  });

  private readonly scheduleByCode = computed(() => {
    const res = this.liveResult();
    const map = new Map<string, ScheduledTask>();
    if (!res.ok) return map;
    for (const t of res.project.tasks) {
      const key = t.code.trim().toLowerCase();
      const info = res.schedule.scheduledById[t.id];
      if (info && !map.has(key)) map.set(key, info);
    }
    return map;
  });

  rowHasError(idx: number): boolean {
    return this.errorRows().has(idx);
  }

  rowSchedule(code: string): ScheduledTask | null {
    return this.scheduleByCode().get(code.trim().toLowerCase()) ?? null;
  }

  openPasteModal(): void {
    this.pasteText.set('');
    this.pasteMapping.set({});
    this.pasteOpen.set(true);
    setTimeout(() => document.getElementById('excel-paste-textarea')?.focus());
  }

  onTablePaste(ev: ClipboardEvent): void {
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    if (!text.includes('\t') && !text.includes('\n')) return;
    const parsed = parsePastedActivityGrid(text);
    if (parsed.rows.length <= 1 && !text.includes('\t')) return;
    ev.preventDefault();
    this.pasteText.set(text);
    this.pasteMapping.set({});
    this.pasteOpen.set(true);
    setTimeout(() => document.getElementById('excel-paste-textarea')?.focus());
  }

  /**
   * 'append' adds rows; 'update' edits activities with the same code and adds the rest (the others stay
   * visible); 'replace' removes every activity not pasted, after a confirmation that lists them (A-14).
   */
  applyPaste(mode: 'replace' | 'append' | 'update'): void {
    const parsed = this.pastePreview();
    if (!parsed || !this.pasteUsable()) return;
    if (parsed.rows.some((r) => r.pertO || r.pertM || r.pertP)) {
      this.showPertCols.set(true);
    }
    const current = this.rows().filter((row) => !isBlankActivityRow(row));
    if (mode === 'replace') {
      const plan = planTableReplacement({ ...this.draftBaseProject(), tasks: this.draftBaseProject().tasks }, parsed.rows);
      const tableOnly = current.filter((row) => !this.draftBaseProject().tasks.some((task) => task.id === (row.taskId ?? row.rowId)) &&
        !parsed.rows.some((pasted) => pasted.code.trim().toLowerCase() === row.code.trim().toLowerCase()));
      const lost = [...plan.removedTasks.map((task) => `${task.code} · ${task.title}${task.isSummary ? ' (resumen)' : ''}`),
        ...tableOnly.map((row) => `${row.code} · ${row.title}`)];
      if (lost.length && !window.confirm(`Reemplazar todas las actividades retirará ${lost.length} actividad(es) y ${plan.removedDependencies} vínculo(s):\n` +
          `${lost.slice(0, 15).join('\n')}${lost.length > 15 ? '\n…' : ''}\n\nSe conserva una copia en el borrador y en las copias de seguridad. ¿Continuar?`)) return;
      this.removedTaskIds.set([...new Set([...this.removedTaskIds(), ...plan.removedTaskIds])]);
      this.rows.set(parsed.rows.map((row) => {
        const task = this.draftBaseProject().tasks.find((t) => t.code.trim().toLowerCase() === row.code.trim().toLowerCase() && !plan.removedTaskIds.includes(t.id));
        return task ? { ...row, taskId: task.id } : row;
      }));
    } else if (mode === 'update') {
      const byCode = new Map(parsed.rows.map((row) => [row.code.trim().toLowerCase(), row]));
      const updated = current.map((row) => {
        const pasted = byCode.get(row.code.trim().toLowerCase());
        if (!pasted) return row;
        byCode.delete(row.code.trim().toLowerCase());
        return { ...pasted, rowId: row.rowId, taskId: row.taskId };
      });
      this.rows.set([...updated, ...byCode.values()]);
    } else {
      this.rows.set([...current, ...parsed.rows]);
    }
    this.pasteOpen.set(false);
    this.scheduleAutoSave();
    this.store.notify(`Pegadas ${parsed.rows.length} filas (${parsed.detectedFormat}).`);
  }

  /**
   * Saves without reloading the grid: blank entry rows, focus and the text being typed stay; new rows
   * learn the id of the task they created (A-09). Returns true when SQLite confirmed it.
   */
  async saveAndGenerate(silent = false): Promise<boolean> {
    if (this.savingTable) return false;
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    this.flushPreview();
    const res = this.liveResult();
    if (!res.ok) return false;

    const staged = this.staged;
    const generation = this.generation;
    const creating = this.creatingNew() || !this.store.activeProject();
    this.savingTable = true;
    let saved: boolean;
    try {
      saved = creating
        ? Boolean((await this.store.createProject(res.project, staged)).revision)
        : await this.store.commitProjectUpdate(res.project, true, staged);
    } finally { this.savingTable = false; }
    if (!saved) return false;
    const stored = this.store.projects().find((project) => project.id === res.project.id);
    if (stored && (this.draftBaseProject().id === stored.id || creating)) {
      this.creatingNew.set(false);
      this.lastLoadedProjectId = stored.id;
      this.lastLoadedProject = stored;
      this.draftBaseProject.set(structuredClone(stored));
      this.removedTaskIds.set([]);
      const byCode = new Map(stored.tasks.map((task) => [task.code.trim().toLowerCase(), task.id]));
      this.rows.update((rows) => rows.map((row) => row.taskId || isBlankActivityRow(row) ? row
        : { ...row, taskId: byCode.get(row.code.trim().toLowerCase()) }));
      // Edits typed while the request was in flight remain pending and are saved next.
      if (this.generation === generation && this.staged === staged) {
        this.staged = null;
        this.hasPendingEdits = false;
      }
      else this.scheduleAutoSave();
    }
    if (!silent && this.store.saveState() === 'saved') this.store.notify('Tabla guardada en SQLite.');
    return true;
  }

  async goTo(path: string): Promise<void> {
    if (this.hasPendingEdits) {
      if (!this.canSave()) {
        this.store.notify('Corrija las entradas de la Tabla antes de actualizar el diagrama.');
        return;
      }
      await this.saveAndGenerate(true);
      if (this.hasPendingEdits) return;
    }
    await this.router.navigateByUrl(path);
  }
}
