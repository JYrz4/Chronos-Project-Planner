import { Component, OnDestroy, OnInit, computed, inject, input, output, signal } from '@angular/core';
import type { SharedPoolAnalyticsResult } from '../../../engine/pool-capacity.js';
import type {
  PoolResourceGroupRecord,
  ResourceLinkRecord,
  ResourcePoolRecord,
  SharedResourceRecord,
} from '../../../engine/pool-types.js';
import type { PortfolioRecord } from '../../../engine/portfolio-types.js';
import type { MinuteCalendar } from '../../../engine/professional-types.js';
import type { ChronosProject } from '../../../engine/types.js';
import {
  ApiError,
  ApiService,
  type GlobalLevelingJobView,
  type LevelingRevisionSnapshot,
} from '../services/api.service';
import { AsyncDraftJournal, IndexedDbDraftBackend } from '../services/async-drafts.js';
import type { EmergencyDraft } from '../services/drafts.js';

function defaultPoolCalendar(id = 'std'): MinuteCalendar {
  return {
    id,
    name: 'Jornada estándar 08–16',
    week: [
      [],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [{ start: 480, end: 960 }],
      [],
    ],
    exceptions: [],
  };
}

@Component({
  selector: 'app-portfolio-pools-panel',
  standalone: true,
  styleUrls: ['./portfolio.page.css'],
  template: `
    <div class="pf-pools" style="margin-top:0.75rem; display:grid; gap:0.85rem;">
      @if (message()) {
        <div class="pf-banner" [class.pf-banner-error]="messageKind() === 'error'" [class.pf-banner-ok]="messageKind() === 'ok'" [attr.role]="messageKind() === 'error' ? 'alert' : 'status'">
          {{ message() }}
        </div>
      }

      <section class="pf-multi-section" aria-label="Pools de recursos compartidos">
        <div class="pf-toolbar">
          <h2 class="pf-section-title">Pools de recursos compartidos</h2>
          <div class="pf-row-actions">
            <span class="pf-small">Rev. pools {{ poolsRevision() }} · Rev. enlaces {{ linksRevision() }}</span>
            <button class="btn btn-sm" type="button" (click)="reconcileLinks()" [disabled]="busy()">Reconciliar enlaces</button>
            <button class="btn btn-sm" type="button" (click)="refreshAll()" [disabled]="busy()">Actualizar</button>
          </div>
        </div>
        <p class="pf-small" style="margin:0.2rem 0 0.5rem;">
          Capacidad compartida contada una sola vez con el calendario del pool. Los enlaces son explícitos por ID permanente (nunca por nombre).
        </p>

        <form class="pf-form-grid" (submit)="$event.preventDefault(); createPool()" aria-label="Nuevo pool de recursos">
          <label class="pf-field">Cartera
            <select class="input" aria-label="Cartera del pool" [value]="newPoolPortfolioId()" (change)="newPoolPortfolioId.set(val($event))">
              @for (pf of portfolios(); track pf.id) { <option [value]="pf.id">{{ pf.name }}</option> }
            </select>
          </label>
          <label class="pf-field">Nombre del pool
            <input class="input" type="text" placeholder="Ej. Pool Ingeniería" aria-label="Nombre del pool" [value]="newPoolName()" (input)="newPoolName.set(val($event))">
          </label>
          <label class="pf-field">Zona horaria IANA
            <input class="input" type="text" aria-label="Zona horaria del pool" [value]="newPoolZone()" (input)="newPoolZone.set(val($event))">
          </label>
          <div class="pf-field" style="align-self:end;">
            <button class="btn btn-sm" type="submit" [disabled]="busy() || !newPoolName().trim() || !newPoolPortfolioId()">Crear pool</button>
          </div>
        </form>

        @if (pools().length) {
          <div class="pf-table-wrap" style="margin-top:0.6rem;">
            <table class="pf-table" aria-label="Listado de pools">
              <thead>
                <tr><th>Pool</th><th>Zona</th><th>Grupos RBS</th><th>Recursos</th><th>Enlaces</th><th>Rev.</th><th>Acciones</th></tr>
              </thead>
              <tbody>
                @for (pool of pools(); track pool.id) {
                  <tr>
                    <td><strong>{{ pool.name }}</strong><div class="pf-small">{{ pool.id }}</div></td>
                    <td>{{ pool.timeZone }}</td>
                    <td>{{ groupsFor(pool.id).length }}</td>
                    <td>{{ resourcesFor(pool.id).length }}</td>
                    <td>{{ linksForPool(pool.id).length }}</td>
                    <td>{{ pool.revision }}</td>
                    <td class="pf-row-actions">
                      <button class="btn btn-sm" type="button" (click)="selectedPoolId.set(pool.id)">Gestionar</button>
                      <button class="btn btn-sm" type="button" (click)="removePool(pool)" [disabled]="busy()">Eliminar</button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <p class="pf-small" style="margin:0.5rem 0 0;">Sin pools creados todavía. Crea una cartera y añade un pool compartido.</p>
        }
      </section>

      @if (activePool(); as pool) {
        <section class="pf-multi-section" [attr.aria-label]="'Gestión de ' + pool.name">
          <div class="pf-toolbar">
            <h2 class="pf-section-title">{{ pool.name }} · Grupos RBS y recursos compartidos</h2>
            <span class="pf-small">{{ pool.timeZone }} · {{ pool.calendars.length }} calendario(s)</span>
          </div>

          <div class="pf-form-grid" style="margin-bottom:0.6rem;">
            <form class="pf-field" (submit)="$event.preventDefault(); createGroup()" style="display:flex; flex-direction:column; gap:0.35rem;">
              <strong>Nuevo grupo RBS</strong>
              <input class="input" type="text" placeholder="Ej. Arquitectura" aria-label="Nombre de grupo RBS" [value]="newGroupName()" (input)="newGroupName.set(val($event))">
              <button class="btn btn-sm" type="submit" [disabled]="busy() || !newGroupName().trim()">Añadir grupo RBS</button>
            </form>

            <form class="pf-form-grid" (submit)="$event.preventDefault(); createSharedResource()" style="grid-column: span 2;">
              <label class="pf-field">Nombre del recurso
                <input class="input" type="text" placeholder="Ej. Ana Arquitecta" aria-label="Nombre de recurso compartido" [value]="newResName()" (input)="newResName.set(val($event))">
              </label>
              <label class="pf-field">Tipo
                <select class="input" aria-label="Tipo de recurso compartido" [value]="newResKind()" (change)="newResKind.set(val($event))">
                  <option value="person">Persona</option>
                  <option value="equipment">Equipo</option>
                  <option value="facility">Instalación</option>
                  <option value="service">Servicio</option>
                  <option value="material">Material</option>
                </select>
              </label>
              <label class="pf-field">Grupo RBS
                <select class="input" aria-label="Grupo RBS del recurso" [value]="newResGroupId()" (change)="newResGroupId.set(val($event))">
                  <option value="">Sin grupo</option>
                  @for (g of groupsFor(pool.id); track g.id) { <option [value]="g.id">{{ g.name }}</option> }
                </select>
              </label>
              <label class="pf-field">Capacidad (%)
                <input class="input" type="number" min="0" max="10000" aria-label="Capacidad porcentual" [disabled]="newResKind() === 'material'" [value]="newResCap()" (input)="newResCap.set(numVal($event))">
              </label>
              <label class="pf-field">Tarifa (opcional)
                <input class="input" type="number" min="0" step="0.01" aria-label="Tarifa compartida" [value]="newResRate()" (input)="newResRate.set(val($event))">
              </label>
              <div class="pf-field" style="align-self:end;">
                <button class="btn btn-sm" type="submit" [disabled]="busy() || !newResName().trim()">Crear recurso compartido</button>
              </div>
            </form>
          </div>

          @if (groupsFor(pool.id).length) {
            <p class="pf-small" style="margin:0 0 0.45rem;">
              Grupos RBS:
              @for (g of groupsFor(pool.id); track g.id) {
                <span class="pf-pill" style="margin-right:0.35rem;">{{ g.name }}</span>
              }
            </p>
          }

          @if (resourcesFor(pool.id).length) {
            <div class="pf-table-wrap">
              <table class="pf-table" aria-label="Recursos compartidos del pool">
                <thead>
                  <tr><th>Recurso</th><th>Tipo</th><th>RBS</th><th>Capacidad</th><th>Tarifa</th><th>Estado</th><th>Acciones</th></tr>
                </thead>
                <tbody>
                  @for (r of resourcesFor(pool.id); track r.id) {
                    <tr>
                      <td><strong>{{ r.name }}</strong><div class="pf-small">{{ r.id }}</div></td>
                      <td>{{ r.kind }}</td>
                      <td>{{ groupName(r.groupId) }}</td>
                      <td>{{ r.kind === 'material' ? ('Inv. ' + (r.unit || 'u.')) : ((r.capacityPct ?? 0) + ' %') }}</td>
                      <td>{{ r.rate === null ? 'Desconocida' : (r.rate + (r.currency ? ' ' + r.currency : '')) }}</td>
                      <td><span class="pf-pill" [class.pf-pill-ok]="r.status === 'active'" [class.pf-pill-warn]="r.status !== 'active'">{{ r.status }}</span></td>
                      <td class="pf-row-actions">
                        @if (r.status === 'active') {
                          <button class="btn btn-sm" type="button" (click)="toggleResourceStatus(r, 'suspended')" [disabled]="busy()">Suspender</button>
                        } @else if (r.status === 'suspended') {
                          <button class="btn btn-sm" type="button" (click)="toggleResourceStatus(r, 'active')" [disabled]="busy()">Reactivar</button>
                        }
                        <button class="btn btn-sm" type="button" (click)="removeSharedResource(r)" [disabled]="busy()">Eliminar</button>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }

          <h3 class="pf-section-subtitle" style="margin-top:0.8rem;">Enlazar recurso local de un proyecto</h3>
          <form class="pf-form-grid" (submit)="$event.preventDefault(); createLink()" aria-label="Enlazar recurso local">
            <label class="pf-field">Proyecto
              <select class="input" aria-label="Proyecto a enlazar" [value]="linkProjectId()" (change)="onLinkProjectChange(val($event))">
                <option value="">Selecciona…</option>
                @for (p of planProjects(); track p.id) { <option [value]="p.id">{{ p.name }}</option> }
              </select>
            </label>
            <label class="pf-field">Recurso local
              <select class="input" aria-label="Recurso local" [value]="linkLocalResourceId()" (change)="linkLocalResourceId.set(val($event))">
                <option value="">Selecciona…</option>
                @for (lr of localResourcesFor(linkProjectId()); track lr.id) {
                  <option [value]="lr.id">{{ lr.name }} ({{ lr.kind }})</option>
                }
              </select>
            </label>
            <label class="pf-field">Recurso compartido
              <select class="input" aria-label="Recurso compartido destino" [value]="linkSharedResourceId()" (change)="linkSharedResourceId.set(val($event))">
                <option value="">Selecciona…</option>
                @for (sr of resourcesFor(pool.id); track sr.id) {
                  <option [value]="sr.id">{{ sr.name }} ({{ sr.kind }})</option>
                }
              </select>
            </label>
            <div class="pf-field" style="align-self:end; display:flex; flex-direction:row; gap:0.35rem;">
              <button class="btn btn-sm" type="submit" [disabled]="busy() || !linkProjectId() || !linkLocalResourceId() || !linkSharedResourceId()">Enlazar</button>
              <button class="btn btn-sm" type="button" (click)="promoteResource()" [disabled]="busy() || !linkProjectId() || !linkLocalResourceId()">Promover local</button>
            </div>
          </form>

          @if (linksForPool(pool.id).length) {
            <div class="pf-table-wrap" style="margin-top:0.55rem;">
              <table class="pf-table" aria-label="Enlaces explícitos de recursos">
                <thead>
                  <tr><th>Proyecto</th><th>Recurso local</th><th>Recurso compartido</th><th>Estado</th><th>Motivo</th><th>Acciones</th></tr>
                </thead>
                <tbody>
                  @for (l of linksForPool(pool.id); track l.id) {
                    <tr>
                      <td>{{ projectName(l.projectId) }}</td>
                      <td>{{ l.localLabel || l.localResourceId }} <span class="pf-small">({{ l.localResourceId }})</span></td>
                      <td>{{ sharedResourceName(l.sharedResourceId) }}</td>
                      <td><span class="pf-pill" [class.pf-pill-ok]="l.status === 'valid'" [class.pf-pill-warn]="l.status === 'suspended' || l.status === 'stale'" [class.pf-pill-error]="l.status === 'broken'">{{ l.status }}</span></td>
                      <td class="pf-small">{{ l.statusReason || '—' }}</td>
                      <td class="pf-row-actions">
                        @if (l.status === 'valid') {
                          <button class="btn btn-sm" type="button" (click)="setLinkStatus(l, 'suspended')" [disabled]="busy()">Suspender</button>
                        } @else if (l.status === 'suspended') {
                          <button class="btn btn-sm" type="button" (click)="setLinkStatus(l, 'valid')" [disabled]="busy()">Reactivar</button>
                        } @else if (l.status === 'stale') {
                          <button class="btn btn-sm" type="button" (click)="setLinkStatus(l, 'valid', true)" [disabled]="busy()">Reconfirmar linaje</button>
                        }
                        <button class="btn btn-sm" type="button" (click)="removeLink(l)" [disabled]="busy()">Desenlazar</button>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </section>
      }

      <section class="pf-multi-section" aria-label="Capacidad compartida global y conflictos">
        <div class="pf-toolbar">
          <h2 class="pf-section-title">Analítica global de capacidad compartida</h2>
          <div class="pf-row-actions">
            <select class="input" aria-label="Escala del histograma" [value]="analyticsScale()" (change)="onScaleChange(val($event))">
              <option value="hour">Hora</option>
              <option value="day">Día</option>
              <option value="week">Semana</option>
              <option value="month">Mes</option>
            </select>
            <button class="btn btn-sm" type="button" (click)="loadAnalytics()" [disabled]="busy()">Calcular capacidad global</button>
          </div>
        </div>

        @if (analytics(); as a) {
          <div class="pf-multi-summary" style="margin-top:0.45rem;">
            <span class="pf-pill" [class.pf-pill-ok]="a.totals.excessUnitMinutes === 0" [class.pf-pill-error]="a.totals.excessUnitMinutes > 0">
              {{ a.totals.excessUnitMinutes === 0 ? 'Sin sobreasignación compartida' : 'Sobreasignación detectada' }}
            </span>
            <span class="pf-small">
              Exceso total: {{ (a.totals.excessUnitMinutes / 60).toFixed(2) }} h·u · Reloj sobrecargado: {{ (a.totals.overloadedClockMinutes / 60).toFixed(2) }} h · Pico: {{ a.totals.peakExcessPct.toFixed(1) }} % · Incompatibles: {{ a.incompatibleRefs.length }}
            </span>
          </div>

          @if (a.resources.length) {
            <div class="pf-table-wrap" style="margin-top:0.5rem;">
              <table class="pf-table" aria-label="Carga global por recurso compartido">
                <thead>
                  <tr><th>Recurso</th><th>Estado</th><th>Demanda (h·u)</th><th>Capacidad (h·u)</th><th>Exceso (h·u)</th><th>Pico</th><th>Conflictos</th></tr>
                </thead>
                <tbody>
                  @for (row of a.resources; track row.resourceId) {
                    <tr>
                      <td><strong>{{ row.resourceName }}</strong></td>
                      <td><span class="pf-pill" [class.pf-pill-ok]="row.totals.excessUnitMinutes === 0" [class.pf-pill-error]="row.totals.excessUnitMinutes > 0">{{ row.capacityStatus }}</span></td>
                      <td>{{ (row.totals.demandUnitMinutes / 60).toFixed(2) }}</td>
                      <td>{{ (row.totals.capacityUnitMinutes / 60).toFixed(2) }}</td>
                      <td>{{ (row.totals.excessUnitMinutes / 60).toFixed(2) }}</td>
                      <td>{{ row.totals.peakDemandPct.toFixed(1) }} %</td>
                      <td class="pf-small">{{ row.conflicts.length }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }

          @if (conflictRows().length) {
            <div class="pf-multi-block">
              <h3 class="pf-section-subtitle">Conflictos compartidos ({{ conflictRows().length }})</h3>
              <ul class="pf-conflict-list" aria-label="Lista de conflictos de capacidad compartida">
                @for (c of conflictRows().slice(0, 20); track $index) {
                  <li class="pf-conflict-item pf-conflict-error">
                    <span class="pf-pill pf-pill-error">{{ c.resourceName }} +{{ c.excessPct.toFixed(1) }} %</span>
                    <span class="pf-small">{{ c.summary }}</span>
                  </li>
                }
              </ul>
            </div>
          }

          @if (a.groups.length) {
            <div class="pf-multi-block">
              <h3 class="pf-section-subtitle">Agregados RBS sin doble conteo</h3>
              <div class="pf-table-wrap">
                <table class="pf-table" aria-label="Agregados RBS del pool">
                  <thead><tr><th>Grupo RBS</th><th>Recursos únicos</th><th>Demanda (h·u)</th><th>Capacidad (h·u)</th><th>Exceso (h·u)</th><th>Conflictos ocultos</th></tr></thead>
                  <tbody>
                    @for (g of a.groups; track g.groupId) {
                      <tr>
                        <td>{{ g.groupName }}</td>
                        <td>{{ g.memberResourceIds.length }}</td>
                        <td>{{ (g.demandUnitMinutes / 60).toFixed(2) }}</td>
                        <td>{{ (g.capacityUnitMinutes / 60).toFixed(2) }}</td>
                        <td>{{ (g.excessUnitMinutes / 60).toFixed(2) }}</td>
                        <td>{{ g.hiddenIndividualConflicts ? 'Sí' : 'No' }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            </div>
          }

          @if (a.materials.length) {
            <p class="pf-small" style="margin-top:0.45rem;">
              Inventario no renovable (materiales):
              @for (m of a.materials; track m.resourceId) {
                · {{ m.resourceName }}: {{ m.totalQuantity }} {{ m.unit }}
              }
            </p>
          }
        }
      </section>

      <section class="pf-multi-section" aria-label="Nivelación global multiproyecto">
        <div class="pf-toolbar">
          <h2 class="pf-section-title">Nivelación global multiproyecto</h2>
          <div class="pf-row-actions">
            @if (jobRunning()) {
              <button class="btn btn-sm" type="button" (click)="cancelJob()">Cancelar búsqueda</button>
            } @else {
              <button class="btn btn-primary btn-sm" type="button" (click)="startLevelingJob()" [disabled]="busy() || !pools().length">Nivelar recursos compartidos</button>
            }
          </div>
        </div>
        <p class="pf-small" style="margin:0.2rem 0 0.5rem;">
          Ejecución asíncrona en hilo de servidor con cancelación cooperativa, políticas configurables, verificación independiente y aplicación atómica coordinada.
        </p>

        <div class="pf-toolbar" style="margin-bottom:0.45rem;">
          <label class="check"><input type="checkbox" [checked]="polRespectPriority()" (change)="polRespectPriority.set(!polRespectPriority())"> Respetar prioridades</label>
          <label class="check"><input type="checkbox" [checked]="polAllowSplits()" (change)="polAllowSplits.set(!polAllowSplits())"> Permitir cortes</label>
          <label class="check"><input type="checkbox" [checked]="polEvaluateAlternatives()" (change)="polEvaluateAlternatives.set(!polEvaluateAlternatives())"> Comparar alternativas</label>
          <label class="pf-small">Presupuesto (ms) <input class="input" type="number" min="500" max="30000" style="width:90px; display:inline-block;" [value]="polBudgetMs()" (input)="polBudgetMs.set(numVal($event) || 6000)"></label>
        </div>

        @if (levelJob(); as job) {
          @if (job.status === 'running') {
            <div class="pf-progress" role="status" aria-live="polite">
              <span class="pf-small">Nivelando ({{ job.phase }}) · {{ job.pct }} %</span>
              <div class="pf-progress-track" role="progressbar" [attr.aria-valuenow]="job.pct" aria-valuemin="0" aria-valuemax="100" aria-label="Progreso de nivelación global">
                <div class="pf-progress-fill" [style.width.%]="job.pct"></div>
              </div>
            </div>
          }
          @if (job.stale) {
            <div class="pf-banner pf-banner-error" role="alert">{{ job.staleReason || 'Propuesta obsoleta; vuelve a calcular.' }}</div>
          }
          @if (job.status === 'failed' || job.status === 'cancelled') {
            <div class="pf-banner" [class.pf-banner-error]="job.status === 'failed'">
              {{ job.status === 'cancelled' ? 'Nivelación cancelada por el usuario.' : ('Error en nivelación: ' + (job.error || 'fallo desconocido')) }}
            </div>
          }
          @if (job.result; as res) {
            <div class="pf-multi-block pf-proposal" role="region" aria-label="Resultado de nivelación global">
              <div class="pf-multi-summary">
                <span class="pf-pill" [class.pf-pill-ok]="res.status === 'verified-feasible'" [class.pf-pill-warn]="res.status !== 'verified-feasible'">{{ res.status }}</span>
                <span class="pf-small">
                  Heurística determinista · Exceso compartido: {{ (res.before.sharedExcessUnitMinutes / 60).toFixed(2) }} → {{ ((res.after?.sharedExcessUnitMinutes ?? res.before.sharedExcessUnitMinutes) / 60).toFixed(2) }} h·u
                  · Movidas: {{ res.decisions.length }} · Proyectos afectados: {{ res.proposedUpdates.length }}
                </span>
              </div>

              @if (res.alternatives.length > 1) {
                <div class="pf-table-wrap" style="margin-top:0.5rem;">
                  <table class="pf-table" aria-label="Comparativa de alternativas de nivelación">
                    <thead><tr><th>Alternativa</th><th>Estado</th><th>Exceso comp. (h·u)</th><th>Decisiones</th><th>Factible</th></tr></thead>
                    <tbody>
                      @for (alt of res.alternatives; track alt.id) {
                        <tr>
                          <td>{{ alt.label || alt.id }}</td>
                          <td>{{ alt.status }}</td>
                          <td>{{ (alt.metrics.sharedExcessUnitMinutes / 60).toFixed(2) }}</td>
                          <td>{{ alt.decisions.length }}</td>
                          <td>{{ alt.feasible ? 'Sí' : 'No' }}</td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              }

              <div class="pf-row-actions" style="margin-top:0.6rem;">
                <button class="btn btn-primary btn-sm" type="button" (click)="applyLevelingResult()" [disabled]="applying() || job.stale || !res.proposedUpdates.length">Aplicar nivelación coordinadamente</button>
                <span class="pf-small">Incluye verificación independiente en servidor y rollback atómico si cualquier revisión cambió.</span>
              </div>
            </div>
          }
        }
      </section>
    </div>
  `,
})
export class PortfolioPoolsPanelComponent implements OnInit, OnDestroy {
  private readonly api = inject(ApiService);
  private readonly applyJournal = new AsyncDraftJournal(new IndexedDbDraftBackend(), localStorage);

  readonly portfolios = input.required<PortfolioRecord[]>();
  readonly projects = input.required<ChronosProject[]>();
  readonly changed = output<void>();

  readonly pools = signal<ResourcePoolRecord[]>([]);
  readonly groups = signal<PoolResourceGroupRecord[]>([]);
  readonly sharedResources = signal<SharedResourceRecord[]>([]);
  readonly links = signal<ResourceLinkRecord[]>([]);
  readonly poolsRevision = signal(0);
  readonly linksRevision = signal(0);
  readonly selectedPoolId = signal('');

  readonly analytics = signal<SharedPoolAnalyticsResult | null>(null);
  readonly analyticsScale = signal<'hour' | 'day' | 'week' | 'month'>('day');

  readonly levelJob = signal<GlobalLevelingJobView | null>(null);
  readonly levelRevisions = signal<LevelingRevisionSnapshot | null>(null);
  readonly jobRunning = computed(() => this.levelJob()?.status === 'running');

  readonly busy = signal(false);
  readonly applying = signal(false);
  readonly message = signal('');
  readonly messageKind = signal<'ok' | 'error' | 'info'>('info');

  // Forms
  readonly newPoolPortfolioId = signal('');
  readonly newPoolName = signal('');
  readonly newPoolZone = signal('UTC');
  readonly newGroupName = signal('');
  readonly newResName = signal('');
  readonly newResKind = signal('person');
  readonly newResGroupId = signal('');
  readonly newResCap = signal(100);
  readonly newResRate = signal('');

  readonly linkProjectId = signal('');
  readonly linkLocalResourceId = signal('');
  readonly linkSharedResourceId = signal('');

  // Policies
  readonly polRespectPriority = signal(true);
  readonly polAllowSplits = signal(false);
  readonly polEvaluateAlternatives = signal(true);
  readonly polBudgetMs = signal(6000);

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  readonly planProjects = computed(() => this.projects().filter((p) => Boolean(p.professionalPlan)));
  readonly activePool = computed(() => this.pools().find((p) => p.id === this.selectedPoolId()) ?? this.pools()[0] ?? null);

  readonly conflictRows = computed(() => {
    const a = this.analytics();
    if (!a) return [];
    const out: Array<{ resourceName: string; excessPct: number; summary: string }> = [];
    for (const r of a.resources) {
      for (const c of r.conflicts) {
        const who = c.contributors.flatMap((k) =>
          k.taskRefs.map((tr) => `${k.projectName}:${tr.taskTitle} (${tr.amountPct.toFixed(0)}%)`),
        ).join(', ');
        out.push({
          resourceName: r.resourceName,
          excessPct: c.excessPct,
          summary: `${c.demandPct.toFixed(0)}% / ${c.capacityPct.toFixed(0)}% · ${who}`,
        });
      }
    }
    return out;
  });

  ngOnInit(): void {
    const pf = this.portfolios()[0];
    if (pf) this.newPoolPortfolioId.set(pf.id);
    void this.refreshAll();
  }

  ngOnDestroy(): void {
    this.disposed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
  }

  val(event: Event): string { return (event.target as HTMLInputElement).value; }
  numVal(event: Event): number {
    const n = Number((event.target as HTMLInputElement).value);
    return Number.isFinite(n) ? n : 0;
  }

  private flash(msg: string, kind: 'ok' | 'error' | 'info' = 'info'): void {
    this.message.set(msg);
    this.messageKind.set(kind);
  }

  groupsFor(poolId: string): PoolResourceGroupRecord[] { return this.groups().filter((g) => g.poolId === poolId); }
  resourcesFor(poolId: string): SharedResourceRecord[] { return this.sharedResources().filter((r) => r.poolId === poolId); }
  linksForPool(poolId: string): ResourceLinkRecord[] { return this.links().filter((l) => l.poolId === poolId); }
  groupName(groupId: string | null): string {
    if (!groupId) return '—';
    return this.groups().find((g) => g.id === groupId)?.name ?? groupId;
  }
  projectName(projectId: string): string {
    return this.projects().find((p) => p.id === projectId)?.name ?? projectId;
  }
  sharedResourceName(id: string): string {
    return this.sharedResources().find((r) => r.id === id)?.name ?? id;
  }
  localResourcesFor(projectId: string) {
    return this.planProjects().find((p) => p.id === projectId)?.professionalPlan?.resources ?? [];
  }

  onLinkProjectChange(projectId: string): void {
    this.linkProjectId.set(projectId);
    const first = this.localResourcesFor(projectId)[0];
    this.linkLocalResourceId.set(first?.id ?? '');
  }

  onScaleChange(value: string): void {
    if (value === 'hour' || value === 'day' || value === 'week' || value === 'month') {
      this.analyticsScale.set(value);
      void this.loadAnalytics();
    }
  }

  async refreshAll(): Promise<void> {
    this.busy.set(true);
    try {
      const tree = await this.api.getPoolTree();
      this.pools.set(tree.pools);
      this.groups.set(tree.groups);
      this.sharedResources.set(tree.resources);
      this.links.set(tree.links);
      this.poolsRevision.set(tree.poolsRevision);
      this.linksRevision.set(tree.resourceLinksRevision);
      if (!this.newPoolPortfolioId() && this.portfolios()[0]) {
        this.newPoolPortfolioId.set(this.portfolios()[0].id);
      }
      if (!this.selectedPoolId() && tree.pools[0]) {
        this.selectedPoolId.set(tree.pools[0].id);
      }
      if (tree.pools.length > 0) {
        await this.loadAnalyticsSilent();
      } else {
        this.analytics.set(null);
      }
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'Error al cargar pools.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async createPool(): Promise<void> {
    if (!this.newPoolName().trim() || !this.newPoolPortfolioId()) return;
    this.busy.set(true);
    try {
      const res = await this.api.createPool({
        portfolioId: this.newPoolPortfolioId(),
        name: this.newPoolName().trim(),
        timeZone: this.newPoolZone().trim() || 'UTC',
        calendarId: 'std',
        calendars: [defaultPoolCalendar('std')],
      });
      this.newPoolName.set('');
      this.selectedPoolId.set(res.pool.id);
      this.flash(`Pool «${res.pool.name}» creado.`, 'ok');
      await this.refreshAll();
      this.changed.emit();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo crear el pool.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async removePool(pool: ResourcePoolRecord): Promise<void> {
    if (!window.confirm(`¿Eliminar el pool «${pool.name}»?`)) return;
    this.busy.set(true);
    try {
      await this.api.deletePool(pool.id, true);
      if (this.selectedPoolId() === pool.id) this.selectedPoolId.set('');
      this.flash(`Pool «${pool.name}» eliminado.`, 'ok');
      await this.refreshAll();
      this.changed.emit();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo eliminar el pool.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async createGroup(): Promise<void> {
    const pool = this.activePool();
    if (!pool || !this.newGroupName().trim()) return;
    this.busy.set(true);
    try {
      const res = await this.api.createPoolGroup({ poolId: pool.id, name: this.newGroupName().trim() });
      this.newGroupName.set('');
      this.flash(`Grupo RBS «${res.group.name}» añadido.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo crear el grupo RBS.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async createSharedResource(): Promise<void> {
    const pool = this.activePool();
    if (!pool || !this.newResName().trim()) return;
    this.busy.set(true);
    try {
      const isMat = this.newResKind() === 'material';
      const rawRate = this.newResRate().trim();
      const parsedRate = rawRate === '' ? null : Number(rawRate);
      const res = await this.api.createSharedResource({
        poolId: pool.id,
        groupId: this.newResGroupId() || null,
        name: this.newResName().trim(),
        kind: this.newResKind(),
        capacityPct: isMat ? null : Math.max(0, this.newResCap()),
        rate: parsedRate !== null && Number.isFinite(parsedRate) && parsedRate >= 0 ? parsedRate : null,
        unit: isMat ? 'u' : '%',
        status: 'active',
      });
      this.newResName.set('');
      this.newResRate.set('');
      this.linkSharedResourceId.set(res.resource.id);
      this.flash(`Recurso compartido «${res.resource.name}» creado.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo crear el recurso compartido.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async toggleResourceStatus(r: SharedResourceRecord, status: 'active' | 'suspended'): Promise<void> {
    this.busy.set(true);
    try {
      await this.api.updateSharedResource(r.id, { expectedRevision: r.revision, status });
      this.flash(`Estado actualizado: ${r.name} → ${status}.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo actualizar el recurso.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async removeSharedResource(r: SharedResourceRecord): Promise<void> {
    if (!window.confirm(`¿Eliminar el recurso compartido «${r.name}»?`)) return;
    this.busy.set(true);
    try {
      await this.api.deleteSharedResource(r.id, true);
      this.flash(`Recurso compartido «${r.name}» eliminado.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo eliminar el recurso.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async createLink(): Promise<void> {
    const pool = this.activePool();
    if (!pool || !this.linkProjectId() || !this.linkLocalResourceId() || !this.linkSharedResourceId()) return;
    this.busy.set(true);
    try {
      await this.api.linkLocalResource({
        projectId: this.linkProjectId(),
        localResourceId: this.linkLocalResourceId(),
        poolId: pool.id,
        sharedResourceId: this.linkSharedResourceId(),
      });
      this.flash('Recurso local enlazado explícitamente al recurso compartido.', 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo crear el enlace.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async promoteResource(): Promise<void> {
    const pool = this.activePool();
    if (!pool || !this.linkProjectId() || !this.linkLocalResourceId()) return;
    this.busy.set(true);
    try {
      const res = await this.api.promoteLocalResource({
        projectId: this.linkProjectId(),
        localResourceId: this.linkLocalResourceId(),
        poolId: pool.id,
        groupId: this.newResGroupId() || null,
      });
      this.flash(`Recurso promovido a «${res.resource.name}» y enlazado.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo promover el recurso.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async setLinkStatus(link: ResourceLinkRecord, status: 'valid' | 'suspended', reconfirmLineage = false): Promise<void> {
    this.busy.set(true);
    try {
      await this.api.updateResourceLink(link.id, { expectedRevision: link.revision, status, reconfirmLineage });
      this.flash(`Enlace actualizado a ${status}.`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo actualizar el enlace.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async removeLink(link: ResourceLinkRecord): Promise<void> {
    this.busy.set(true);
    try {
      await this.api.unlinkResource(link.id);
      this.flash('Enlace retirado. El recurso local se conserva independiente.', 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo desenlazar.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async reconcileLinks(): Promise<void> {
    this.busy.set(true);
    try {
      const res = await this.api.reconcileResourceLinks();
      this.flash(`Reconciliación completada (${res.updated} enlaces actualizados).`, 'ok');
      await this.refreshAll();
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'Error al reconciliar enlaces.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  private async loadAnalyticsSilent(): Promise<void> {
    try {
      const res = await this.api.getPoolAnalytics({ scale: this.analyticsScale() });
      this.analytics.set(res.analytics);
    } catch {
      // Keep previous view if empty/unavailable
    }
  }

  async loadAnalytics(): Promise<void> {
    this.busy.set(true);
    try {
      const res = await this.api.getPoolAnalytics({ scale: this.analyticsScale() });
      this.analytics.set(res.analytics);
      this.flash('Capacidad compartida global recalculada.', 'ok');
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo calcular la capacidad global.', 'error');
    } finally {
      this.busy.set(false);
    }
  }

  async startLevelingJob(): Promise<void> {
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    try {
      const res = await this.api.startGlobalLevelingJob({
        policy: {
          respectPriority: this.polRespectPriority(),
          allowSplits: this.polAllowSplits(),
          evaluateAlternatives: this.polEvaluateAlternatives(),
          timeBudgetMs: Math.max(500, Math.min(30000, this.polBudgetMs())),
        },
      });
      this.levelJob.set(res.job);
      this.levelRevisions.set(res.revisions);
      this.schedulePoll(res.job.id);
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo iniciar la nivelación global.', 'error');
    }
  }

  private schedulePoll(jobId: string): void {
    if (this.disposed) return;
    this.pollTimer = setTimeout(async () => {
      if (this.disposed) return;
      try {
        const res = await this.api.getGlobalLevelingJob(jobId);
        this.levelJob.set(res.job);
        this.levelRevisions.set(res.revisions);
        if (res.job.status === 'running') {
          this.schedulePoll(jobId);
        } else if (res.job.stale) {
          this.flash(res.job.staleReason || 'El estado cambió durante la nivelación.', 'error');
        } else if (res.job.status === 'completed') {
          this.flash('Propuesta global de nivelación lista para revisar y aplicar.', 'ok');
        }
      } catch (err) {
        this.flash(err instanceof Error ? err.message : 'Error consultando el estado del cálculo.', 'error');
      }
    }, 150);
  }

  async cancelJob(): Promise<void> {
    const job = this.levelJob();
    if (!job || job.status !== 'running') return;
    try {
      const res = await this.api.cancelGlobalLevelingJob(job.id);
      this.levelJob.set(res.job);
    } catch (err) {
      this.flash(err instanceof Error ? err.message : 'No se pudo cancelar la búsqueda.', 'error');
    }
  }

  async applyLevelingResult(): Promise<void> {
    const job = this.levelJob();
    const revs = this.levelRevisions();
    if (!job?.result || !revs || job.stale) return;
    const res = job.result;
    if (!res.proposedUpdates.length) return;
    this.applying.set(true);
    const opId = `lvl-apply-${job.runId.slice(4, 24)}`;
    const staged: EmergencyDraft[] = [];
    try {
      for (const u of res.proposedUpdates) {
        if (!u.expectedLineage) continue;
        const { entry, persisted } = this.applyJournal.stage({
          ...u.project,
          revision: u.expectedRevision,
          lineage: u.expectedLineage,
        });
        staged.push(entry);
        await persisted;
      }
      const updates = res.proposedUpdates
        .filter((u): u is typeof u & { expectedLineage: string } => typeof u.expectedLineage === 'string' && u.expectedLineage.length > 0)
        .map((u) => ({
          projectId: u.projectId,
          expectedRevision: u.expectedRevision,
          expectedLineage: u.expectedLineage,
          project: u.project,
        }));
      const tx = await this.api.applyCoordinatedTransaction({
        operationId: opId,
        expectedStructureRevision: revs.structureRevision,
        expectedExternalLinksRevision: revs.externalLinksRevision,
        expectedPoolsRevision: revs.poolsRevision,
        expectedResourceLinksRevision: revs.resourceLinksRevision,
        validateGlobal: true,
        requireZeroSharedExcess: res.status === 'verified-feasible',
        recordUndo: true,
        label: `Nivelación global (${updates.length} proyectos)`,
        updates,
      });
      for (const d of staged) {
        try { await this.applyJournal.clear(d); } catch { /* best effort */ }
      }
      this.levelJob.set(null);
      this.flash(`Nivelación aplicada atómicamente en ${tx.results.length} proyecto(s) y verificada por el servidor.`, 'ok');
      await this.refreshAll();
      this.changed.emit();
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        for (const d of staged) {
          try { await this.applyJournal.clear(d); } catch { /* best effort */ }
        }
      }
      this.flash(err instanceof Error ? err.message : 'No se pudo aplicar la nivelación.', 'error');
    } finally {
      this.applying.set(false);
    }
  }
}
