import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import {
  IMPORT_FIELDS, blankImportProject, buildDocumentProject, combineEvidence, mapDocumentTable, suggestHeader,
  suggestMapping, type DocumentResult, type DocumentTable, type ExtractedDocument, type ImportField,
  type Mapping, type ReviewEdit, type ReviewRow,
} from '../../../engine/document-import.js';
import { isValidIsoDate } from '../../../engine/calendar.js';
import { importMspdiProject, type MspdiCompatibilityStatus, type MspdiImportPreview, type MspdiImportResult } from '../../../engine/mspdi.js';
import { createMinuteProject } from '../../../engine/professional-conversion.js';
import { buildManagedDocumentProject } from '../../../engine/management-import.js';
import type { ChronosProject } from '../../../engine/types.js';
import { colLetter } from '../../../engine/xlsx.js';
import { ApiError } from '../services/api.service';
import { ImportService } from '../services/import.service';
import { WorkspaceStore } from '../services/workspace.store';

interface TableSelection { table: DocumentTable; enabled: boolean; header: number; mapping: Mapping }
type Portable = Exclude<DocumentResult, { kind: 'document' } | { kind: 'mspdi' }>;
type ImportCategory = 'professional' | 'academic' | 'simulation' | 'minutes';

@Component({
  standalone: true,
  template: `
    <div class="container page-shell import-workspace">
      <header class="page-header">
        <div>
          <h1 class="page-title">Centro de importación</h1>
          <p>Combina hojas y documentos, revisa las tareas y confirma el proyecto.</p>
        </div>
        @if (documents().length || portable() || mspdiPreview() || reading()) {
          <button class="btn" type="button" [disabled]="saving()" (click)="reset()">Cancelar importación</button>
        }
      </header>

      <div role="status" aria-live="polite">{{ status() }}</div>
      @if (errors().length) {
        <section class="card import-alert" role="alert">
          <h2>Datos por revisar ({{ errors().length }})</h2>
          <ul>@for (error of errors().slice(0, 30); track $index) { <li>{{ error }}</li> }</ul>
          @if (errors().length > 30) { <p>Se muestran los primeros 30 errores.</p> }
          @if (staleBase()) {
            <button type="button" class="btn" [disabled]="saving()" (click)="refreshBase()">Revisar con última revisión</button>
          }
        </section>
      }

      @if (stage() === 'read') {
        <section class="card import-section" aria-labelledby="file-heading">
          <h2 id="file-heading">Seleccionar documentos</h2>
          <p>XLSX, DOCX, XML de ProjectLibre / MS Project (MSPDI), CSV, TSV, TXT y Markdown. También puedes abrir un archivo portátil (.json) de Chronos. Los archivos binarios .mpp y .pod deben exportarse previamente a XML.</p>
          <label class="field">
            Documentos de origen
            <input type="file" multiple accept=".xlsx,.docx,.xml,.csv,.tsv,.txt,.md,.markdown,.json"
              [disabled]="reading() || saving()" (change)="read($event)" />
          </label>
        </section>

        @if (mspdiPreview(); as xml) {
          <section class="card import-section" aria-labelledby="mspdi-heading">
            <h2 id="mspdi-heading">Revisión de proyecto XML (ProjectLibre / MSPDI)</h2>
            <p>
              Archivo: <strong>{{ xml.fileName }}</strong> ·
              {{ xml.counts.tasks }} tareas ({{ xml.counts.summaries }} resúmenes, {{ xml.counts.milestones }} hitos) ·
              {{ xml.counts.dependencies }} dependencias · {{ xml.counts.calendars }} calendarios ·
              {{ xml.counts.resources }} recursos · {{ xml.counts.assignments }} asignaciones
              @if (xml.counts.baselines) { · {{ xml.counts.baselines }} línea base }
              @if (xml.counts.trackingEntries) { · {{ xml.counts.trackingEntries }} registros de seguimiento }
            </p>
            <div class="mapping-grid">
              <label class="field">Nombre del proyecto resultante
                <input class="input" maxlength="200" [value]="name()" (input)="name.set(eventValue($event)); mspdiReady.set(null)" />
              </label>
              <label class="field">Zona horaria IANA
                <input class="input" list="chronos-mspdi-zones" [value]="zone()" (input)="zone.set(eventValue($event)); mspdiReady.set(null)" />
                <datalist id="chronos-mspdi-zones">
                  <option value="Europe/Madrid"></option>
                  <option value="Atlantic/Canary"></option>
                  <option value="UTC"></option>
                  <option value="America/Mexico_City"></option>
                  <option value="America/Bogota"></option>
                  <option value="America/Argentina/Buenos_Aires"></option>
                </datalist>
              </label>
              <label class="field">Destino
                <select class="input" [value]="target()" (change)="target.set(eventValue($event)); mspdiReady.set(null)">
                  <option value="">Crear proyecto nuevo (recomendado)</option>
                  @for (project of store.projects(); track project.id) {
                    <option [value]="project.id">Reemplazar proyecto existente: {{ project.name }}</option>
                  }
                </select>
              </label>
            </div>
            <label class="import-fragment">
              <input type="checkbox" [checked]="legacyCosts()" (change)="legacyCosts.set(eventChecked($event)); mspdiReady.set(null)" />
              <span>XML antiguo de Chronos. Marca solo para exportaciones originales anteriores a CHR-202-P.
                <strong>{{ legacyCosts() ? 'Escala antigua de Chronos' : 'Escala MSPDI estándar' }}</strong> · 600 en XML equivale a {{ legacyCosts() ? '600' : '6' }} unidades monetarias.
                Una elección incorrecta multiplica o divide los costes por 100. Las tarifas no cambian.</span>
            </label>
            <label class="import-fragment">
              <input type="checkbox" [checked]="mspdiZoneConfirmed()" (change)="mspdiZoneConfirmed.set(eventChecked($event)); mspdiReady.set(null)" />
              <span>
                Confirmo la zona horaria IANA <strong>{{ zone() || 'sin definir' }}</strong>
                @if (xml.timezoneAmbiguous) { (el archivo XML MSPDI contiene fechas locales sin desplazamiento horario explícito). }
              </span>
            </label>
            @if (target()) {
              <p class="import-sources"><strong>Atención:</strong> reemplazar un proyecto existente conserva su identidad y requiere que no haya sido modificado en paralelo.</p>
            }

            <details open>
              <summary>
                Informe de compatibilidad y conversiones ·
                Exacto: {{ xml.compatibility.summary.exact }} ·
                Convertido: {{ xml.compatibility.summary.converted }} ·
                Parcial: {{ xml.compatibility.summary.partial }} ·
                No representable: {{ xml.compatibility.summary.unrepresentable }} ·
                Pendiente externo: {{ xml.compatibility.summary.pendingExternal }}
              </summary>
              <div class="mapping-body">
                @if (xml.warnings.length) {
                  <ul>@for (warning of xml.warnings; track $index) { <li>{{ warning }}</li> }</ul>
                }
                <div style="overflow-x:auto;">
                  <table class="data-table">
                    <thead><tr><th>Bloque</th><th>Concepto</th><th>Estado</th><th>Detalle</th></tr></thead>
                    <tbody>
                      @for (item of xml.compatibility.items; track $index) {
                        <tr>
                          <td>{{ item.category }}</td>
                          <td>{{ item.field }}</td>
                          <td><strong>{{ compatLabel(item.status) }}</strong></td>
                          <td>{{ item.detail }}</td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              </div>
            </details>

            <div class="import-actions">
              <button type="button" class="btn btn-primary" [disabled]="saving() || staleBase()" (click)="validateMspdi()">Validar propuesta XML</button>
              <button type="button" class="btn" [disabled]="saving()" (click)="reset()">Cancelar importación</button>
            </div>

            @if (mspdiReady(); as ready) {
              <section class="card import-section" aria-labelledby="mspdi-confirm-heading">
                <h3 id="mspdi-confirm-heading">Propuesta XML validada y lista</h3>
                <p>{{ ready.result.project.name }} · {{ ready.result.project.professionalPlan?.tasks?.length ?? 0 }} tareas · Inicio {{ xml.startDateRaw }} · Zona {{ ready.result.project.professionalPlan?.timeZone }}</p>
                <button type="button" class="btn btn-primary" [disabled]="saving()" (click)="confirmMspdi()">Confirmar e importar XML</button>
              </section>
            }
          </section>
        }

        @if (portable()) {
          <section class="card import-section">
            <h2>Archivo portátil</h2>
            <p>{{ portableName() }}</p>
            <button type="button" class="btn btn-primary" [disabled]="saving()" (click)="confirmPortable()">Confirmar apertura</button>
          </section>
        }
        @if (documents().length) {
          <section class="card import-section" aria-labelledby="mapping-heading">
            <h2 id="mapping-heading">Elegir hojas y asignar columnas</h2>
            <p>Selecciona las tablas con tareas o recursos. Revisa las cabeceras propuestas y marca las columnas que quieras omitir.</p>
            @for (selection of selections(); track $index; let i = $index) {
              <details [open]="selections().length === 1">
                <summary>{{ selection.table.name }} · {{ selection.table.rows.length }} filas{{ selection.enabled ? ' · incluida' : '' }}</summary>
                <div class="mapping-body">
                  <label><input type="checkbox" [checked]="selection.enabled" (change)="enableTable(i, $event)" /> Incluir tabla</label>
                  @if (selection.enabled) {
                    <label class="field">
                      Fila de encabezados
                      <select class="input" [value]="selection.header" (change)="setHeader(i, $event)">
                        <option value="-1" [selected]="selection.header === -1">Sin cabecera</option>
                        @for (row of selection.table.rows.slice(0, 25); track $index) {
                          <option [value]="$index" [selected]="selection.header === $index">{{ row.source }} · {{ row.cells[0]?.value || 'Primera celda vacía' }}</option>
                        }
                      </select>
                    </label>
                    <div class="mapping-grid">
                      @for (field of selection.mapping; track $index; let column = $index) {
                        <div class="field mapping-column">
                          <label [for]="'import-column-' + i + '-' + column">{{ columnLetter(column) }} · {{ columnLabel(selection, column) }}</label>
                          <select class="input" [id]="'import-column-' + i + '-' + column" [value]="field" (change)="setMapping(i, column, $event)">
                            <option value="" [selected]="field === ''">Por asignar</option>
                            <option value="ignore" [selected]="field === 'ignore'">Omitir columna</option>
                            @for (option of fields; track option) { <option [value]="option" [selected]="field === option">{{ labels[option] }}</option> }
                          </select>
                          <small>{{ sample(selection, column) }}</small>
                        </div>
                      }
                    </div>
                  }
                </div>
              </details>
            }
            @for (document of documents(); track $index; let index = $index) {
              @if (document.fragments.length) {
                <details>
                  <summary>{{ document.name }} · {{ document.fragments.length }} fragmentos · {{ document.proposals.length }} tareas propuestas</summary>
                  <div class="mapping-body">
                    @if (document.proposals.length) {
                      <label><input type="checkbox" [checked]="!withoutProse()[index]" (change)="toggleProse(index, $event)" /> Incluir propuestas de tareas del texto</label>
                    }
                    <p>Elige los fragmentos que quieras conservar en la descripción del proyecto.</p>
                    @let offset = fragmentOffsets()[index] || 0;
                    @for (fragment of document.fragments.slice(offset, offset + 20); track fragment.source; let i = $index) {
                      <label class="import-fragment">
                        <input type="checkbox" [checked]="fragmentSelection()[index + ':' + (offset + i)]"
                          (change)="toggleFragment(index, offset + i, $event)" />
                        <span><small>{{ fragment.source }} · {{ fragmentKinds[fragment.kind] }}{{ fragment.topic ? ' · ' + fragment.topic : '' }}</small><br />{{ fragment.text }}</span>
                      </label>
                    }
                    @if (document.fragments.length > 20) {
                      <div class="import-actions">
                        <button class="btn btn-sm" type="button" [disabled]="offset === 0" (click)="moveFragments(index, -20)">Fragmentos anteriores</button>
                        <button class="btn btn-sm" type="button" [disabled]="offset + 20 >= document.fragments.length" (click)="moveFragments(index, 20)">Más fragmentos</button>
                      </div>
                    }
                  </div>
                </details>
              }
            }
          </section>
          <section class="card import-section" aria-labelledby="target-heading">
            <h2 id="target-heading">Proyecto de destino</h2>
            <div class="field">
              <label for="import-target">Destino</label>
              <select id="import-target" class="input" [value]="target()" (change)="target.set(eventValue($event))">
                <option value="" [selected]="!target()">Crear proyecto</option>
                @for (project of store.projects(); track project.id) {
                  <option [value]="project.id" [selected]="target() === project.id">Añadir a {{ project.name }}</option>
                }
              </select>
            </div>
            @if (!target()) {
              <div class="mapping-grid">
                <label class="field">Nombre del proyecto
                  <input class="input" maxlength="200" [value]="name()" (input)="name.set(eventValue($event))" />
                </label>
                <label class="field">Fecha de inicio
                  <input class="input" type="date" min="1900-01-01" max="2399-12-31" [value]="startDate()" (input)="startDate.set(eventValue($event))" />
                </label>
                <label class="field">Tipo de proyecto
                  <select class="input" [value]="category()" (change)="setCategory($event)">
                    <option value="professional">Profesional por días</option><option value="minutes">Profesional por horas</option>
                    <option value="simulation">Simulación</option><option value="academic">Académico</option>
                  </select>
                </label>
              </div>
              @if (category() === 'minutes') {
                <div class="mapping-grid">
                  <label class="field">Hora inicial<input class="input" type="time" [value]="startTime()" (input)="startTime.set(eventValue($event))" /></label>
                  <label class="field">Zona horaria<input class="input" [value]="zone()" (input)="zone.set(eventValue($event))" /></label>
                </div>
              }
            }
            <button class="btn btn-primary" type="button" (click)="prepareReview()">Revisar propuesta</button>
          </section>
        }
      } @else {
        <section class="card import-section" aria-labelledby="review-heading">
          <h2 id="review-heading">Revisar propuesta</h2>
          <p>{{ review().length }} filas para {{ base()?.name }}. Abre una fila para editar valores y ver sus referencias. Los códigos existentes se conservan. Puedes omitir esas filas o asignarles un código nuevo.</p>
          @for (row of visibleRows(); track row.id) {
            <details>
              <summary>{{ row.initial.code || 'Recurso' }} · {{ row.initial.title || row.initial.resource || 'Nombre por revisar' }} · {{ rowState(row) }}</summary>
                <div class="mapping-body">
                  <label>
                    <input type="checkbox" [checked]="edits()[row.id]?.include ?? true" (change)="includeRow(row, $event)" />
                    Incluir {{ row.management ? 'registro' : row.resource ? 'recurso' : 'tarea' }}
                  </label>
                  <p class="import-sources">{{ row.sources.join(' · ') }}</p>
                  <div class="mapping-grid">
                    @for (field of row.fields; track field) {
                      @let options = row.options[field] || [];
                      <div class="field mapping-column">
                        <label [for]="row.id + '-' + field">{{ labels[field] }}</label>
                        <input class="input" [id]="row.id + '-' + field" [value]="fieldValue(row, field)" (input)="editField(row, field, eventValue($event))" />
                        @if (!options.length) { <small>Ausente en las fuentes.</small> }
                        @if (options.length && row.initial[field] === undefined) { <small>Revisión requerida. Elige un valor o introduce el correcto.</small> }
                        @for (option of options; track $index) {
                          <small>{{ option.inferred ? 'Inferido' : 'Explícito' }} · {{ option.value || 'Sin valor utilizable' }} · {{ option.source }}{{ option.notice ? ' · ' + option.notice : '' }}</small>
                          @if (row.initial[field] === undefined) {
                            <button type="button" class="btn btn-sm" (click)="editField(row, field, option.value)">Usar {{ option.value || 'campo vacío' }}</button>
                          }
                        }
                      </div>
                    }
                  </div>
                </div>
            </details>
          }
          @if (review().length > 20) {
            <div class="import-actions">
              <button type="button" class="btn btn-sm" [disabled]="reviewOffset() < 20" (click)="reviewOffset.update(previousPage)">Filas anteriores</button>
              <span>{{ reviewOffset() + 1 }}–{{ reviewOffset() + visibleRows().length }} de {{ review().length }}</span>
              <button type="button" class="btn btn-sm" [disabled]="reviewOffset() + 20 >= review().length" (click)="reviewOffset.update(nextPage)">Más filas</button>
            </div>
          }
          <div class="import-actions">
            <button type="button" class="btn" [disabled]="saving()" (click)="back()">Volver a documentos</button>
            <button type="button" class="btn btn-primary" [disabled]="saving() || staleBase()" (click)="validate()">Validar propuesta</button>
          </div>
        </section>
        @if (confirmation(); as ready) {
          <section class="card import-section" aria-labelledby="confirmation-heading">
            <h2 id="confirmation-heading">Confirmar importación</h2>
            <p>{{ (ready.project.professionalPlan?.tasks ?? ready.project.tasks).length }} tareas,
              {{ (ready.project.professionalPlan?.dependencies ?? ready.project.dependencies).length }} dependencias y
              {{ (ready.project.professionalPlan?.resources ?? ready.project.resources).length }} recursos en el proyecto resultante.</p>
            @if (ready.warnings.length) {
              <ul>@for (warning of ready.warnings.slice(0, 20); track $index) { <li>{{ warning }}</li> }</ul>
            }
            <button class="btn btn-primary" type="button" [disabled]="saving()" (click)="confirm()">Guardar y abrir cronograma</button>
          </section>
        }
      }
    </div>
  `,
  styles: `
    .import-workspace { max-width: 1160px; }
    .import-workspace h2 { margin: 0; font-size: 1.25rem; }
    .import-section, .import-alert { margin-block: 1rem; }
    .import-section { display: grid; gap: .8rem; }
    .import-section p { margin: 0; }
    .import-section > .btn { justify-self: start; }
    .import-alert { border-inline-start: 4px solid var(--accent-burgundy); }
    details { border: 1px solid var(--border-subtle); border-radius: .45rem; }
    summary { cursor: pointer; padding: .65rem .8rem; font-weight: 600; overflow-wrap: anywhere; }
    .mapping-body { display: grid; gap: .8rem; padding: .8rem; border-top: 1px solid var(--border-subtle); }
    .mapping-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: .7rem; }
    .mapping-column { overflow-wrap: anywhere; align-content: start; }
    .import-sources, small { color: var(--ink-secondary); overflow-wrap: anywhere; }
    .import-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
    .import-fragment { display: flex; align-items: start; gap: .55rem; overflow-wrap: anywhere; }
  `,
})
export class ImportPage implements OnDestroy {
  readonly store = inject(WorkspaceStore);
  private readonly importer = inject(ImportService);
  private readonly router = inject(Router);
  private controller?: AbortController;
  private destroyed = false;
  private captured?: ChronosProject;
  readonly documents = signal<ExtractedDocument[]>([]);
  readonly selections = signal<TableSelection[]>([]);
  readonly portable = signal<Portable | null>(null);
  readonly portableName = signal('');
  readonly mspdiPreview = signal<MspdiImportPreview | null>(null);
  readonly legacyCosts = signal(false);
  readonly mspdiZoneConfirmed = signal(false);
  readonly mspdiReady = signal<{ result: MspdiImportResult; operation: string } | null>(null);
  readonly stage = signal<'read' | 'review'>('read');
  readonly reading = signal(false);
  readonly saving = signal(false);
  readonly errors = signal<string[]>([]);
  readonly status = signal('');
  readonly name = signal('');
  readonly startDate = signal('');
  readonly startTime = signal('08:00');
  readonly zone = signal('Europe/Madrid');
  readonly target = signal('');
  readonly category = signal<ImportCategory>('professional');
  readonly withoutProse = signal<Record<number, boolean>>({});
  readonly fragmentSelection = signal<Record<string, boolean>>({});
  readonly review = signal<ReviewRow[]>([]);
  readonly edits = signal<Record<string, ReviewEdit>>({});
  readonly reviewOffset = signal(0);
  readonly fragmentOffsets = signal<Record<number, number>>({});
  readonly staleBase = signal(false);
  readonly visibleRows = computed(() => this.review().slice(this.reviewOffset(), this.reviewOffset() + 20));
  readonly base = signal<ChronosProject | null>(null);
  readonly confirmation = signal<{ project: ChronosProject; warnings: string[]; operation: string } | null>(null);
  readonly labels = IMPORT_FIELDS;
  readonly fields = Object.keys(IMPORT_FIELDS) as ImportField[];
  readonly columnLetter = colLetter;
  readonly fragmentKinds = { heading: 'Título', paragraph: 'Párrafo', list: 'Lista' };
  readonly previousPage = (offset: number) => Math.max(0, offset - 20);
  readonly nextPage = (offset: number) => offset + 20;

  ngOnDestroy(): void { this.destroyed = true; this.controller?.abort(); }

  eventValue(event: Event): string { return (event.target as HTMLInputElement).value; }
  eventChecked(event: Event): boolean { return (event.target as HTMLInputElement).checked; }
  setCategory(event: Event): void { this.category.set(this.eventValue(event) as ImportCategory); }

  compatLabel(status: MspdiCompatibilityStatus): string {
    return {
      exact: 'Conservado exactamente',
      converted: 'Convertido',
      partial: 'Parcialmente conservado',
      unrepresentable: 'No representable',
      'pending-external': 'Pendiente de comprobación externa',
    }[status];
  }

  reset(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.stage.set('read');
    this.documents.set([]);
    this.selections.set([]);
    this.portable.set(null);
    this.mspdiPreview.set(null);
    this.legacyCosts.set(false);
    this.mspdiZoneConfirmed.set(false);
    this.mspdiReady.set(null);
    this.captured = undefined;
    this.name.set('');
    this.startDate.set('');
    this.target.set('');
    this.category.set('professional');
    this.withoutProse.set({});
    this.fragmentSelection.set({});
    this.fragmentOffsets.set({});
    this.staleBase.set(false);
    this.review.set([]);
    this.edits.set({});
    this.confirmation.set(null);
    this.errors.set([]);
    this.status.set('Importación cancelada.');
    this.reading.set(false);
  }

  async read(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    this.reset();
    if (files.length > 8 || (files.length > 1 && files.reduce((total, file) => total + file.size, 0) > 16 * 1024 * 1024)) {
      this.errors.set(['Selecciona hasta ocho documentos y un máximo de 16 MiB en total.']);
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.reading.set(true);
    try {
      const documents: ExtractedDocument[] = [];
      let totalCells = 0;
      for (const [index, file] of files.entries()) {
        this.status.set(`Leyendo ${index + 1} de ${files.length} · ${file.name}`);
        const result = await this.importer.inspect(file, controller.signal);
        controller.signal.throwIfAborted();
        if (result.kind === 'mspdi') {
          if (files.length > 1) throw new Error('Selecciona los archivos XML de proyecto (MSPDI) de uno en uno.');
          this.mspdiPreview.set(result.preview);
          this.name.set(result.preview.projectName);
          this.zone.set(result.preview.proposedTimeZone);
          this.mspdiZoneConfirmed.set(!result.preview.timezoneAmbiguous);
          continue;
        }
        if (result.kind !== 'document') {
          if (files.length > 1) throw new Error('Selecciona los archivos portátiles de Chronos de uno en uno.');
          this.portable.set(result);
          this.portableName.set(file.name);
          continue;
        }
        totalCells += result.document.tables.reduce((total, table) =>
          total + table.rows.reduce((count, row) => count + row.cells.length, 0), 0);
        if (totalCells > 200_000) throw new Error('Los documentos superan el límite conjunto de 200.000 celdas.');
        documents.push(result.document);
      }
      this.documents.set(documents);
      this.selections.set(documents.flatMap((document) => document.tables.map((table) => {
        const header = suggestHeader(table);
        return { table, enabled: table.defaultEnabled !== false && (header >= 0 || document.tables.length === 1),
          header, mapping: suggestMapping(table, header) };
      })));
      if (documents.length) this.name.set(documents[0]!.name.replace(/\.[^.]+$/, '').slice(0, 200));
      this.status.set(`${files.length} archivo(s) leído(s).`);
    } catch (error) {
      if (!controller.signal.aborted) {
        this.errors.set([this.message(error)]);
        this.status.set('Lectura interrumpida.');
      }
    } finally { if (this.controller === controller) this.reading.set(false); }
  }

  enableTable(index: number, event: Event): void {
    this.updateSelection(index, { enabled: (event.target as HTMLInputElement).checked });
  }

  setHeader(index: number, event: Event): void {
    const header = Number(this.eventValue(event));
    this.updateSelection(index, { header, mapping: suggestMapping(this.selections()[index]!.table, header) });
  }

  setMapping(index: number, column: number, event: Event): void {
    const mapping = [...this.selections()[index]!.mapping];
    mapping[column] = this.eventValue(event) as Mapping[number];
    this.updateSelection(index, { mapping });
  }

  private updateSelection(index: number, patch: Partial<TableSelection>): void {
    this.selections.update((selections) => selections.map((entry, i) => i === index ? { ...entry, ...patch } : entry));
  }

  columnLabel(selection: TableSelection, column: number): string {
    return selection.table.rows[selection.header]?.cells[column]?.value.slice(0, 100) || 'Columna';
  }

  sample(selection: TableSelection, column: number): string {
    return selection.table.rows.slice(selection.header + 1, selection.header + 4)
      .map((row) => row.cells[column]?.value.slice(0, 70) || row.cells[column]?.notice).filter(Boolean).join(' · ');
  }

  moveFragments(index: number, delta: number): void {
    this.fragmentOffsets.update((offsets) => ({ ...offsets, [index]: Math.max(0, (offsets[index] ?? 0) + delta) }));
  }

  toggleProse(index: number, event: Event): void {
    this.withoutProse.update((value) => ({ ...value, [index]: !(event.target as HTMLInputElement).checked }));
  }

  toggleFragment(document: number, index: number, event: Event): void {
    this.fragmentSelection.update((value) => ({ ...value, [`${document}:${index}`]: (event.target as HTMLInputElement).checked }));
  }

  prepareReview(): void {
    this.captured = this.store.projects().find((project) => project.id === this.target());
    const category = this.category();
    const minuteMode = this.captured ? Boolean(this.captured.professionalPlan) : category === 'minutes';
    const mapped = this.selections().filter((entry) => entry.enabled)
      .map(({ table, header, mapping }) => mapDocumentTable(table, header, mapping, minuteMode));
    const errors = mapped.flatMap((entry) => entry.errors);
    if (this.target() && !this.captured) errors.push('Vuelve a elegir el proyecto de destino.');
    if (!this.target() && (!this.name().trim() || !isValidIsoDate(this.startDate()))) errors.push('Indica el nombre y la fecha de inicio del nuevo proyecto.');
    let rows: ReviewRow[];
    let destination: ChronosProject;
    try {
      destination = this.captured ?? (category === 'minutes'
        ? createMinuteProject(this.name().trim(), `${this.startDate()}T${this.startTime()}`, this.zone().trim())
        : blankImportProject(this.name().trim(), this.startDate(), category));
      rows = combineEvidence([
        ...mapped.map((entry) => entry.evidence),
        ...this.documents().filter((_, index) => !this.withoutProse()[index]).map((document) => document.proposals),
      ], destination);
    } catch (error) { this.errors.set([...errors, this.message(error)]); return; }
    if (!rows.length) errors.push('Selecciona una tabla de tareas o recursos, o incluye las propuestas del texto.');
    this.errors.set(errors);
    if (errors.length) return;
    this.base.set(destination);
    this.review.set(rows);
    this.reviewOffset.set(0);
    this.edits.set({});
    this.stage.set('review');
    this.status.set(`${rows.length} filas listas para revisión.`);
  }

  back(): void { this.errors.set([]); this.confirmation.set(null); this.staleBase.set(false); this.status.set(''); this.stage.set('read'); }

  rowState(row: ReviewRow): string {
    const edit = this.edits()[row.id];
    if (edit?.include === false) return 'Omitida';
    const fields = { ...row.initial, ...edit?.values };
    if (row.sources[0]?.startsWith('Proyecto actual ·')) return 'Código del proyecto';
    if (row.fields.some((field) => fields[field] === undefined)) return 'Conflicto o dato por revisar';
    const minutes = Boolean(this.base()?.professionalPlan);
    if (row.management ? !fields.recordKey || !fields.recordType : row.resource ? !fields.resource || (minutes ? !(fields.hours && fields.workdays) && !fields.capacityPercent : !fields.capacity) :
      !fields.title || (!fields.duration && (minutes || !(fields.pertO && fields.pertM && fields.pertP)))) return 'Faltan datos';
    return 'Lista para validar';
  }

  fieldValue(row: ReviewRow, field: ImportField): string { return this.edits()[row.id]?.values[field] ?? row.initial[field] ?? ''; }
  includeRow(row: ReviewRow, event: Event): void { this.changeRow(row, { include: (event.target as HTMLInputElement).checked }); }
  editField(row: ReviewRow, field: ImportField, value: string): void {
    this.changeRow(row, { values: { ...this.edits()[row.id]?.values, [field]: value.trim() } });
  }

  private changeRow(row: ReviewRow, patch: Partial<ReviewEdit>): void {
    this.edits.update((edits) => ({ ...edits, [row.id]: { ...(edits[row.id] ?? { include: true, values: {} }), ...patch } }));
    this.confirmation.set(null);
  }

  validate(): void {
    const base = this.base();
    if (!base || this.staleBase()) return;
    const selected = this.fragmentSelection();
    const fragments = this.documents().flatMap((doc, index) => doc.fragments
      .filter((_, i) => selected[`${index}:${i}`]).map((fragment) => `${fragment.source}\n${fragment.text}`));
    this.confirmation.set(null);
    try {
      const result = base.professionalPlan ? buildManagedDocumentProject(base, this.review(), this.edits(), fragments) :
        buildDocumentProject(base, this.review(), this.edits(), fragments);
      if ('errors' in result) this.errors.set(result.errors);
      else {
        this.errors.set([]);
        this.confirmation.set({ ...result, operation: `op-${crypto.randomUUID()}` });
        this.status.set('Propuesta validada. Ya puedes confirmarla.');
      }
    } catch (error) { this.errors.set([this.message(error)]); }
  }

  async confirm(): Promise<void> {
    const ready = this.confirmation();
    if (!ready || this.saving()) return;
    this.saving.set(true);
    this.errors.set([]);
    try {
      await this.store.confirmReviewedProject(ready.project, ready.operation, this.captured);
      this.store.notify('Importación documental guardada.');
      if (!this.destroyed) void this.router.navigateByUrl(ready.project.professionalPlan ? '/plan' : '/gantt');
    } catch (error) {
      if (this.captured && error instanceof ApiError && error.status === 409) {
        this.confirmation.set(null);
        this.staleBase.set(true);
        this.errors.set(['El proyecto cambió después de la revisión. Carga la versión actual y valida la propuesta de nuevo.']);
      } else this.errors.set([this.message(error)]);
    }
    finally { this.saving.set(false); }
  }

  validateMspdi(): void {
    const preview = this.mspdiPreview();
    if (!preview || this.staleBase()) return;
    this.mspdiReady.set(null);
    this.errors.set([]);
    this.captured = this.target() ? this.store.projects().find((p) => p.id === this.target()) : undefined;
    if (this.target() && !this.captured) {
      this.errors.set(['El proyecto de destino elegido ya no está disponible. Vuelve a seleccionarlo.']);
      return;
    }
    try {
      const result = importMspdiProject(preview.rawXml, {
        timeZone: this.zone().trim(),
        confirmedTimeZone: this.mspdiZoneConfirmed(),
        costEncoding: this.legacyCosts() ? 'chronos-legacy' : 'mspdi',
        projectName: this.name().trim() || preview.projectName,
        targetProject: this.captured,
      }, preview.fileName);
      this.mspdiReady.set({ result, operation: `op-${crypto.randomUUID()}` });
      this.status.set('Propuesta XML validada. Confirma la importación para guardarla.');
    } catch (error) {
      this.errors.set([this.message(error)]);
    }
  }

  async confirmMspdi(): Promise<void> {
    const ready = this.mspdiReady();
    if (!ready || this.saving()) return;
    this.saving.set(true);
    this.errors.set([]);
    try {
      await this.store.confirmReviewedProject(ready.result.project, ready.operation, this.captured);
      this.store.notify(`Proyecto XML "${ready.result.project.name}" importado.`);
      if (!this.destroyed) void this.router.navigateByUrl('/plan');
    } catch (error) {
      if (this.captured && error instanceof ApiError && error.status === 409) {
        this.mspdiReady.set(null);
        this.staleBase.set(true);
        this.errors.set(['El proyecto de destino cambió después de preparar la importación. Recarga la última revisión y vuelve a validar.']);
      } else {
        this.errors.set([this.message(error)]);
      }
    } finally {
      this.saving.set(false);
    }
  }

  async refreshBase(): Promise<void> {
    if (!this.captured || this.saving()) return;
    this.saving.set(true);
    try {
      const current = await this.store.refreshDocumentBase(this.captured);
      this.captured = current;
      this.base.set(current);
      this.errors.set([]);
      this.staleBase.set(false);
      this.status.set('Destino actualizado. Valida la propuesta antes de confirmar.');
    } catch (error) { this.errors.set([this.message(error)]); }
    finally { this.saving.set(false); }
  }

  async confirmPortable(): Promise<void> {
    const result = this.portable();
    if (!result || this.saving()) return;
    this.saving.set(true);
    this.errors.set([]);
    try {
      const outcome = await this.importer.importPortable(result);
      this.store.notify(outcome.message);
      if (!this.destroyed && outcome.count && outcome.kind !== 'draft') {
        void this.router.navigateByUrl(this.store.activeProject()?.professionalPlan ? '/plan' : '/gantt');
      }
    } catch (error) { this.errors.set([this.message(error)]); }
    finally { this.saving.set(false); }
  }

  private message(error: unknown): string { return error instanceof Error ? error.message : 'La operación no se pudo completar.'; }
}
