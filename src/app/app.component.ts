import { CommonModule } from '@angular/common';
import { Component, HostListener, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { renderGanttSvg, renderPertSvg, renderSCurveSvg, renderWbsSvg } from '../../engine/exporters.js';
import { CHRONOS_VERSION } from '../../engine/version.js';
import { WorkspaceStore, type PresentationDiagramKind } from './services/workspace.store';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterOutlet, RouterLink, RouterLinkActive],
  template: `
    <a class="skip-link" href="#main-content">Saltar al contenido principal</a>
    <header class="chronos-header">
      <div class="header-inner">
        <a class="brand" routerLink="/workspaces" aria-label="Chronos Inicio">
          <span class="brand-name">Chronos</span>
          <span class="brand-tag">2.0 en desarrollo</span>
        </a>

        <nav class="nav-strip" aria-label="Vistas principales">
          <a routerLink="/workspaces" routerLinkActive="active" ariaCurrentWhenActive="page">Inicio</a>
          @if (store.activeProject()?.professionalPlan) {
            <a routerLink="/plan" routerLinkActive="active" ariaCurrentWhenActive="page">Plan por horas</a>
            <a routerLink="/gestion" routerLinkActive="active" ariaCurrentWhenActive="page">Seguimiento</a>
          } @else {
            <a routerLink="/table" routerLinkActive="active" ariaCurrentWhenActive="page">Tareas</a>
            <a routerLink="/gantt" routerLinkActive="active" ariaCurrentWhenActive="page">Cronograma</a>
          }
          <a routerLink="/importar" routerLinkActive="active" ariaCurrentWhenActive="page">Importar</a>
          @if (store.interfaceLevel() === 'professional' && !store.activeProject()?.professionalPlan) {
            <a routerLink="/network" routerLinkActive="active" ariaCurrentWhenActive="page">PERT / EDT</a>
            <a routerLink="/resources" routerLinkActive="active" ariaCurrentWhenActive="page">Recursos</a>
            <a routerLink="/tracking" routerLinkActive="active" ariaCurrentWhenActive="page">Seguimiento</a>
          }
        </nav>

        <div class="header-tools">
          <select
            class="header-select"
            [value]="store.activeProjectId()"
            (change)="switchProject($event)"
            aria-label="Proyecto activo"
          >
            @if (store.projects().length === 0) {
              <option value="">Sin proyectos</option>
            } @else {
              @for (p of store.projects(); track p.id) {
                <option [value]="p.id" [selected]="p.id === store.activeProjectId()">{{ p.name }}{{ pendingMark(p.id) }}</option>
              }
            }
          </select>
          @if (store.activeProject()?.category === 'simulation') { <span class="simulation-marker">Simulación</span> }

          <span
            id="save-status-indicator"
            class="save-pill"
            role="status"
            aria-live="polite"
            [attr.data-state]="store.saveState()"
            [title]="store.saveError() || 'Estado del guardado en SQLite del proyecto activo'"
          >
            @switch (store.saveState()) {
              @case ('saving') { ● Guardando en SQLite… }
              @case ('saved') { ✓ Guardado en SQLite }
              @case ('dirty') { ○ Cambios pendientes }
              @case ('protecting') { ◌ Protegiendo borrador… }
              @case ('local') { ◇ Borrador local (sin SQLite) }
              @case ('conflict') { ⚠ Conflicto }
              @case ('error') { ⚠ Error al guardar }
              @default { · Sin cambios }
            }
          </span>
          @if (store.otherPending().length) {
            <span class="save-pill" data-state="local" role="status" [title]="'Proyectos con cambios no confirmados: ' + store.otherPending().length">
              ◇ {{ store.otherPending().length }} otro(s) pendiente(s)
            </span>
          }

          <button
            id="manual-save-btn"
            type="button"
            class="btn btn-sm btn-primary desktop-only-tool"
            (click)="store.manualSave()"
            title="Guardar proyecto ahora (Ctrl+S)"
          >
            Guardar
          </button>
          @if (store.saveState() === 'dirty' || store.saveState() === 'local' || store.saveState() === 'conflict' || store.otherPending().length) {
            <button type="button" class="btn btn-sm btn-dark desktop-only-tool" (click)="store.offerDraftRecovery()">Borradores</button>
          }

          <button type="button" class="btn btn-sm btn-dark desktop-only-tool" (click)="openSearch()" title="Buscar (Ctrl+K)">
            Buscar
          </button>
          <button
            type="button"
            class="btn btn-sm btn-dark desktop-only-tool"
            [disabled]="!store.activeProject() || !!store.activeProject()?.professionalPlan"
            (click)="store.presentationMode.set('gantt')"
            title="Modo presentación a pantalla completa (P)"
          >
            Presentar
          </button>
          <button
            id="theme-toggle-btn"
            type="button"
            class="btn btn-sm btn-dark desktop-only-tool"
            (click)="store.toggleTheme()"
            aria-label="Alternar tema claro y oscuro"
          >
            {{ store.theme() === 'dark' ? 'Claro' : 'Oscuro' }}
          </button>
          <button type="button" class="btn btn-sm btn-dark desktop-only-tool" (click)="showHelp.set(true)" aria-label="Atajos de teclado">
            ?
          </button>
          <button
            type="button"
            class="btn btn-sm btn-dark mobile-menu-btn"
            (click)="mobileMenuOpen.set(!mobileMenuOpen())"
            [attr.aria-expanded]="mobileMenuOpen()"
            aria-controls="chronos-tools"
          >
            Herramientas
          </button>
        </div>
      </div>

      <nav id="chronos-tools" class="mobile-drawer" aria-label="Herramientas y preferencias" [class.open]="mobileMenuOpen()">
        <a routerLink="/workspaces" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Espacios y Bienvenida</a>
        <a routerLink="/plan" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Plan por horas</a>
        <a routerLink="/cartera" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Cartera</a>
        @if (store.activeProject()?.professionalPlan) {
          <a routerLink="/gestion" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Seguimiento profesional</a>
        }
        @if (!store.activeProject()?.professionalPlan) {
        <a routerLink="/table" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Tabla rápida (Excel / Clase)</a>
        <a routerLink="/gantt" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Cronograma Gantt</a>
        <a routerLink="/network" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">PERT / EDT</a>
        <a routerLink="/kanban" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Tablero Kanban</a>
        <a routerLink="/academic" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Académico y RACI</a>
        <a routerLink="/resources" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Recursos y Carga</a>
        <a routerLink="/calendar" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Calendario</a>
        <a routerLink="/tracking" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Seguimiento y Curva S</a>
        }
        <a routerLink="/reports" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Informes y Copias</a>
        <a routerLink="/importar" routerLinkActive="active" (click)="mobileMenuOpen.set(false)">Centro de importación</a>
        <label class="interface-choice">
          Nivel de interfaz
          <select class="header-select" [value]="store.interfaceLevel()" (change)="changeInterfaceLevel($event)">
            <option value="simple">Sencillo</option>
            <option value="professional">Profesional</option>
          </select>
        </label>
        <div style="display:flex; flex-wrap:wrap; gap:0.5rem; padding-top:0.5rem; border-top:1px solid rgba(247,244,236,0.14);">
          <button type="button" class="btn btn-sm btn-primary" (click)="store.manualSave(); mobileMenuOpen.set(false)">Guardar (Ctrl+S)</button>
          <button type="button" class="btn btn-sm btn-dark" (click)="store.offerDraftRecovery(); mobileMenuOpen.set(false)">Borradores</button>
          <button type="button" class="btn btn-sm btn-dark" (click)="openSearch(); mobileMenuOpen.set(false)">Buscar</button>
          <button type="button" class="btn btn-sm btn-dark" [disabled]="!store.activeProject() || !!store.activeProject()?.professionalPlan"
            (click)="store.presentationMode.set('gantt'); mobileMenuOpen.set(false)">Presentar</button>
          <button type="button" class="btn btn-sm btn-dark" (click)="store.toggleTheme()">{{ store.theme() === 'dark' ? 'Tema claro' : 'Tema oscuro' }}</button>
          <span class="development-version">Chronos {{ version }}</span>
        </div>
      </nav>
    </header>

    @if (store.unsavedFallback(); as fallback) {
      <div class="container" role="alert" style="padding-top:0.6rem;">
        <div class="card" style="border-left:4px solid var(--accent-burgundy); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem;">
          <div style="font-size:0.86rem;">
            <strong>Cambios sin confirmar ni respaldo local en el navegador</strong> · {{ fallback.table?.name || fallback.project.name }}
            <div>{{ fallback.reason }}</div>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:0.45rem;">
            <button id="download-unsaved-fallback-btn" type="button" class="btn btn-sm btn-primary" (click)="store.downloadUnsavedFallback()">Descargar copia JSON ahora</button>
            <button type="button" class="btn btn-sm" (click)="store.manualSave()">Reintentar guardar en SQLite</button>
          </div>
        </div>
      </div>
    } @else if (store.saveError(); as error) {
      <div class="container" role="alert" style="padding-top:0.5rem;">
        <div class="card" style="border-left:4px solid var(--accent-burgundy); font-size:0.86rem;">{{ error }}</div>
      </div>
    }
    @if (store.scheduleError(); as calcError) {
      <div class="container" role="alert" style="padding-top:0.5rem;">
        <div class="card" style="border-left:4px solid var(--accent-burgundy);">
          <strong>El cronograma de este proyecto no se puede calcular:</strong> {{ calcError }}
          Corrija el dato en la Tabla o deshaga el último cambio (Ctrl+Z).
        </div>
      </div>
    }
    @if (store.remoteRevisionNotice(); as notice) {
      <div class="container" role="status" style="padding-top:0.5rem;">{{ notice }}</div>
    }

    @if (store.recoveryDraft(); as draft) {
      <div class="container" style="padding-top:0.75rem;">
        <div class="card" style="border-left:4px solid var(--accent-copper); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem;">
          <div style="font-size:0.86rem;">
            <strong>Borrador local disponible</strong> · {{ draft.table?.name || draft.project.name }}
            <div>Los borradores del navegador dependen de la dirección y el puerto. Descárguelo para conservarlo al cambiar de dirección.</div>
          </div>
          <div style="display:flex; gap:0.45rem;">
            <button type="button" class="btn btn-sm btn-primary" (click)="store.recoverEmergencyDraft()">Recuperar cambios</button>
            <button type="button" class="btn btn-sm" (click)="store.compareEmergencyDraft()">Comparar con SQLite</button>
            <button type="button" class="btn btn-sm" (click)="store.saveEmergencyDraftAsCopy()">Guardar como copia</button>
            <button type="button" class="btn btn-sm" (click)="store.downloadEmergencyDraft()">Descargar borrador</button>
            <button type="button" class="btn btn-sm" (click)="store.dismissEmergencyDraft()">Descartar</button>
          </div>
        </div>
      </div>
    }
    @if (store.comparison(); as versions) {
      <section class="container card" aria-label="Comparación de versiones">
        <button type="button" class="btn btn-sm" (click)="store.comparison.set(null)">Cerrar comparación</button>
        <div class="grid-2">
          <div><h2>Versión SQLite</h2><pre style="overflow:auto;max-height:22rem">{{ versions.server }}</pre></div>
          <div><h2>Borrador</h2><pre style="overflow:auto;max-height:22rem">{{ versions.local }}</pre></div>
        </div>
      </section>
    }

    <main id="main-content" tabindex="-1">
      <router-outlet />
    </main>

    <!-- Global Search Modal -->
    @if (searchOpen()) {
      <div class="modal-backdrop" (click)="searchOpen.set(false)">
        <div class="modal-card" (click)="$event.stopPropagation()" role="dialog" aria-modal="true" aria-label="Búsqueda global">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem;">
            <strong class="serif" style="font-size:1.25rem;">Búsqueda global en proyectos, tareas y recursos</strong>
            <button type="button" class="btn btn-sm" (click)="searchOpen.set(false)">Cerrar (Esc)</button>
          </div>
          <input
            id="global-search-input"
            class="input"
            type="search"
            placeholder="Buscar tarea, código, responsable, asignatura o recurso..."
            aria-label="Buscar en proyectos, tareas y recursos"
            [ngModel]="searchQuery()"
            (ngModelChange)="searchQuery.set($event)"
            autofocus
          />
          <div style="display:grid; gap:0.45rem; margin-top:0.85rem;">
            @for (hit of searchResults(); track hit.label + hit.sublabel) {
              <button
                type="button"
                class="btn"
                style="justify-content:space-between; text-align:left;"
                (click)="jumpToHit(hit)"
              >
                <span>
                  <strong>{{ hit.label }}</strong>
                  <span style="display:block; font-size:0.76rem; color:var(--ink-muted);">{{ hit.sublabel }}</span>
                </span>
                <span class="badge">{{ hit.kind }}</span>
              </button>
            } @empty {
              @if (searchQuery().trim()) {
                <p style="color:var(--ink-muted); font-size:0.85rem; margin:0.5rem 0;">Sin coincidencias.</p>
              }
            }
          </div>
        </div>
      </div>
    }

    <!-- Keyboard Shortcuts Help -->
    @if (showHelp()) {
      <div class="modal-backdrop" (click)="showHelp.set(false)">
        <div class="modal-card" (click)="$event.stopPropagation()" role="dialog" aria-modal="true" aria-label="Atajos de teclado">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem;">
            <strong class="serif" style="font-size:1.25rem;">Atajos de teclado</strong>
            <button id="help-close-btn" type="button" class="btn btn-sm" (click)="showHelp.set(false)">Cerrar (Esc)</button>
          </div>
          <table class="data-table">
            <tbody>
              <tr><td><kbd class="mono">Ctrl + S</kbd></td><td>Guardar proyecto manualmente en SQLite</td></tr>
              <tr><td><kbd class="mono">Ctrl + K</kbd></td><td>Abrir búsqueda global</td></tr>
              <tr><td><kbd class="mono">Ctrl + Z / Ctrl + Y</kbd></td><td>Deshacer / Rehacer cambios en el proyecto</td></tr>
              <tr><td><kbd class="mono">Alt + 0 – 9</kbd></td><td>Cambiar entre vistas principales (0 = Tabla rápida)</td></tr>
              <tr><td><kbd class="mono">Alt + P</kbd></td><td>Activar o cerrar Modo Presentación a pantalla completa</td></tr>
              <tr><td><kbd class="mono">Esc</kbd></td><td>Cerrar modales o salir del Modo Presentación</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    }

    <!-- Fullscreen Presentation Mode -->
    @if (store.presentationMode(); as mode) {
      <div class="presentation-overlay" role="dialog" aria-label="Modo presentación a pantalla completa">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem;">
          <div>
            <span class="eyebrow">Modo Presentación · {{ store.activeProject()?.code }}</span>
            <h2 class="serif" style="margin:0; font-size:1.55rem;">{{ store.activeProject()?.name }}</h2>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:0.45rem; align-items:center;">
            <button type="button" class="btn btn-sm" [class.btn-primary]="mode === 'gantt'" (click)="store.presentationMode.set('gantt')">Gantt</button>
            <button type="button" class="btn btn-sm" [class.btn-primary]="mode === 'pert'" (click)="store.presentationMode.set('pert')">PERT / Red</button>
            <button type="button" class="btn btn-sm" [class.btn-primary]="mode === 'wbs'" (click)="store.presentationMode.set('wbs')">EDT / WBS</button>
            <button type="button" class="btn btn-sm" [class.btn-primary]="mode === 'scurve'" (click)="store.presentationMode.set('scurve')">Curva S</button>
            <button type="button" class="btn btn-sm btn-burgundy" (click)="store.presentationMode.set(null)">Salir (Esc)</button>
          </div>
        </div>
        <div class="presentation-stage">
          @if (mode === 'scurve') {
            <div style="width:min(960px, 100%);">
              <h3 class="serif">Curva S de progreso acumulado ({{ store.tracking()?.overallActualPct }}% real / {{ store.tracking()?.overallPlannedPct }}% planificado)</h3>
              <div [innerHTML]="presentationSvgSafe()"></div>
            </div>
          } @else {
            <div [innerHTML]="presentationSvgSafe()"></div>
          }
        </div>
      </div>
    }

    @if (store.toastMessage(); as toast) {
      <div class="toast-banner" [attr.role]="store.toastKind() === 'error' ? 'alert' : 'status'" aria-live="polite"
           [style.border-left]="store.toastKind() === 'error' ? '4px solid var(--accent-burgundy)' : null">{{ toast }}</div>
    }
  `,
})
export class AppComponent {
  readonly store = inject(WorkspaceStore);
  readonly version = CHRONOS_VERSION;
  private router = inject(Router);
  private sanitizer = inject(DomSanitizer);
  private readonly routeUrl = toSignal(this.router.events.pipe(
    filter((event): event is NavigationEnd => event instanceof NavigationEnd),
    map((event) => event.urlAfterRedirects)), { initialValue: this.router.url });

  constructor() {
    effect(() => {
      const url = this.routeUrl();
      const project = this.store.activeProject();
      const tree = this.router.parseUrl(url);
      const section = tree.root.children['primary']?.segments[0]?.path;
      if (project?.professionalPlan && section &&
          ['table', 'gantt', 'network', 'kanban', 'academic', 'resources', 'calendar', 'tracking'].includes(section) &&
          !(section === 'table' && tree.queryParams['new'] === '1')) {
        void this.router.navigateByUrl('/plan', { replaceUrl: true });
      }
    });
  }

  readonly mobileMenuOpen = signal(false);
  readonly searchOpen = signal(false);
  readonly searchQuery = signal('');
  readonly showHelp = signal(false);

  changeInterfaceLevel(event: Event): void {
    this.store.setInterfaceLevel((event.target as HTMLSelectElement).value === 'professional' ? 'professional' : 'simple');
  }

  readonly searchResults = computed(() => this.store.searchGlobal(this.searchQuery()));

  readonly presentationSvgSafe = computed<SafeHtml>(() => {
    const mode = this.store.presentationMode();
    const proj = this.store.activeProject();
    const sched = this.store.schedule();
    const track = this.store.tracking();
    if (!mode || !proj || !sched) return '';

    let svg = '';
    if (mode === 'gantt') svg = renderGanttSvg(proj, sched);
    else if (mode === 'pert') svg = renderPertSvg(proj, sched);
    else if (mode === 'wbs') svg = renderWbsSvg(proj, sched);
    else if (mode === 'scurve' && track) {
      svg = renderSCurveSvg(track.sCurve);
    }
    return this.sanitizer.bypassSecurityTrustHtml(svg);
  });

  openSearch(): void {
    this.searchQuery.set('');
    this.searchOpen.set(true);
    setTimeout(() => document.getElementById('global-search-input')?.focus(), 40);
  }

  async jumpToHit(hit: ReturnType<WorkspaceStore['searchGlobal']>[number]): Promise<void> {
    this.searchOpen.set(false);
    if (!(await this.store.requestProjectSwitch(hit.projectId))) return;
    if (hit.taskId) this.store.selectedTaskId.set(hit.taskId);
    void this.router.navigateByUrl(hit.route);
  }

  /** The selector asks the store, which protects pending edits; a refused switch restores the selection. */
  async switchProject(event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    const wanted = select.value;
    if (!(await this.store.requestProjectSwitch(wanted))) select.value = this.store.activeProjectId();
  }

  pendingMark(id: string): string {
    const state = this.store.saveStates()[id]?.state;
    return state && ['dirty', 'protecting', 'local', 'saving', 'conflict', 'error'].includes(state) ? ' (cambios sin confirmar)' : '';
  }

  /** Warns while ANY project or editor has work not confirmed by SQLite (A-24). */
  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(e: BeforeUnloadEvent): void {
    if (this.store.hasUnsavedWork()) {
      e.preventDefault();
      e.returnValue = '';
    }
  }

  @HostListener('window:keydown', ['$event'])
  onKeyDown(e: KeyboardEvent): void {
    const tag = (e.target as HTMLElement | null)?.tagName;
    const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void this.store.manualSave();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      this.openSearch();
      return;
    }

    if (e.key === 'Escape') {
      this.searchOpen.set(false);
      this.showHelp.set(false);
      this.store.presentationMode.set(null);
      return;
    }

    if (isInput) return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) void this.store.redo();
      else void this.store.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      void this.store.redo();
      return;
    }

    if (e.key === '?') {
      this.showHelp.set(!this.showHelp());
      if (this.showHelp()) setTimeout(() => document.getElementById('help-close-btn')?.focus());
      return;
    }
    // View shortcuts need Alt: plain digits typed after an input lost focus must not navigate (A-09).
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key.toLowerCase() === 'p' && this.store.schedule()) {
      e.preventDefault();
      const cur: PresentationDiagramKind | null = this.store.presentationMode();
      this.store.presentationMode.set(cur ? null : 'gantt');
      return;
    }

    const routesByKey: Record<string, string> = {
      '0': '/table',
      '1': '/workspaces',
      '2': '/gantt',
      '3': '/network',
      '4': '/kanban',
      '5': '/academic',
      '6': '/resources',
      '7': '/calendar',
      '8': '/tracking',
      '9': '/reports',
    };
    const digit = /^Digit(\d)$/.exec(e.code)?.[1] ?? e.key;
    if (routesByKey[digit]) {
      e.preventDefault();
      void this.router.navigateByUrl(routesByKey[digit]!);
    }
  }
}
