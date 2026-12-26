import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { ImportService } from '../services/import.service';
import { WorkspaceStore } from '../services/workspace.store';

@Component({
  selector: 'app-empty-welcome',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="container page-shell">
      <section class="welcome-hero card">
        <span class="eyebrow">Chronos v1.3 · Espacio limpio sin proyectos de demostración</span>
        <h1 class="serif" style="margin:0.35rem 0 0.55rem; font-size:clamp(1.7rem, 3vw, 2.3rem); line-height:1.15;">
          Empieza tu planificación desde cero o con una plantilla
        </h1>
        <p style="max-width:720px; color:var(--ink-secondary); margin:0 0 1.25rem; font-size:0.94rem;">
          Tu base de datos local SQLite está vacía y lista para trabajar. Elige cómo quieres empezar: introducir actividades en una tabla estilo Excel (ideal para clase), generar un Gantt rápido en 3 pasos, importar un archivo existente o partir de una plantilla académica.
        </p>

        @if (importError()) {
          <div class="card" role="alert" style="border-left:4px solid var(--accent-burgundy); margin-bottom:1rem; background:var(--bg-elevated);">
            <strong>Error de importación:</strong> {{ importError() }}
          </div>
        }

        <div class="grid-4" style="margin-bottom:1.25rem;">
          <article class="card" style="display:grid; gap:0.55rem; align-content:space-between; border-top:3px solid var(--accent-copper);">
            <div>
              <span class="eyebrow">Recomendado para clase</span>
              <h2 class="serif" style="margin:0.25rem 0; font-size:1.15rem;">Crear proyecto en tabla</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0;">
                Introduce códigos, duraciones, predecesoras o pega desde Excel. Modo sencillo o completo con PERT/CPM.
              </p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" (click)="openNewTable()">Abrir tabla vacía →</button>
          </article>

          <article class="card" style="display:grid; gap:0.55rem; align-content:space-between; border-top:3px solid var(--accent-ink-blue);">
            <div>
              <span class="eyebrow">Sin configuración previa</span>
              <h2 class="serif" style="margin:0.25rem 0; font-size:1.15rem;">Gantt rápido (3 pasos)</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0;">
                Escribe nombre, fecha de inicio y tareas en días laborables o naturales para generar el cronograma al instante.
              </p>
            </div>
            <button type="button" class="btn btn-sm" (click)="triggerQuickGantt()">Crear Gantt rápido →</button>
          </article>

          <article class="card" style="display:grid; gap:0.55rem; align-content:space-between; border-top:3px solid var(--accent-burgundy);">
            <div>
              <span class="eyebrow">Copia o libro existente</span>
              <h2 class="serif" style="margin:0.25rem 0; font-size:1.15rem;">Importar JSON o Excel</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0;">
                Proyecto o copia de seguridad <span class="mono">.json</span> (v1 o v2), borrador portátil o libro <span class="mono">.xlsx</span>.
              </p>
            </div>
            <label class="btn btn-sm file-button" style="cursor:pointer; justify-content:center;">
              {{ importing() ? 'Importando…' : 'Seleccionar archivo' }}
              <input type="file" class="visually-hidden" accept=".json,.xlsx,application/json" aria-label="Importar proyecto, copia o libro Excel" [disabled]="importing()" (change)="onImportFile($event)" />
            </label>
          </article>

          <article class="card" style="display:grid; gap:0.55rem; align-content:space-between; border-top:3px solid var(--success);">
            <div>
              <span class="eyebrow">TFG, prácticas y exámenes</span>
              <h2 class="serif" style="margin:0.25rem 0; font-size:1.15rem;">Usar una plantilla</h2>
              <p style="font-size:0.82rem; color:var(--ink-secondary); margin:0;">
                Elige entre 7 plantillas académicas y profesionales listas para adaptar a tu proyecto o asignatura.
              </p>
            </div>
            <button type="button" class="btn btn-sm" (click)="goToTemplates()">Ver 7 plantillas →</button>
          </article>
        </div>

        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:0.75rem; padding-top:0.85rem; border-top:1px solid var(--border-subtle);">
          <div style="font-size:0.83rem; color:var(--ink-secondary);">
            <strong>¿Prefieres explorar proyectos de demostración?</strong> Son opcionales, no se cargan solos al reiniciar y puedes retirarlos en cualquier momento sin afectar a tus proyectos reales.
          </div>
          <button
            id="load-optional-demos-btn"
            type="button"
            class="btn btn-sm"
            (click)="loadDemos()"
          >
            Cargar ejemplos (opcional)
          </button>
        </div>
      </section>
    </div>
  `,
})
export class EmptyWelcomeComponent {
  readonly store = inject(WorkspaceStore);
  private router = inject(Router);
  private importer = inject(ImportService);
  readonly importing = signal(false);

  @Input() onQuickGanttCallback?: () => void;
  @Input() onTemplatesCallback?: () => void;
  @Output() imported = new EventEmitter<void>();

  readonly importError = signal<string | null>(null);

  openNewTable(): void {
    void this.router.navigate(['/table'], { queryParams: { new: '1' } });
  }

  triggerQuickGantt(): void {
    if (this.onQuickGanttCallback) {
      this.onQuickGanttCallback();
    } else {
      void this.router.navigate(['/workspaces'], { queryParams: { quick: '1' } });
    }
  }

  goToTemplates(): void {
    if (this.onTemplatesCallback) {
      this.onTemplatesCallback();
    } else {
      void this.router.navigateByUrl('/workspaces#plantillas');
    }
  }

  async loadDemos(): Promise<void> {
    await this.store.loadOptionalDemos();
  }

  async onImportFile(ev: Event): Promise<void> {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.importError.set(null);
    this.importing.set(true);
    try {
      const outcome = await this.importer.importFile(file);
      this.store.notify(outcome.message);
      if (outcome.count > 0) {
        this.imported.emit();
        if (outcome.kind !== 'draft') void this.router.navigateByUrl('/gantt');
      }
    } catch (err) {
      this.importError.set(err instanceof Error ? err.message : 'Error al importar archivo.');
    } finally {
      this.importing.set(false);
    }
  }
}
