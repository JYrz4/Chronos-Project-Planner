import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { formatIsoDate, parseIsoDate } from '../../../engine/calendar.js';
import { localToday } from '../../../engine/editing.js';
import { scheduleProject } from '../../../engine/scheduler.js';
import { EmptyWelcomeComponent } from '../components/empty-welcome.component';
import { WorkspaceStore } from '../services/workspace.store';

interface CalendarEvent {
  date: string;
  title: string;
  projectName: string;
  kind: 'milestone' | 'deadline' | 'task' | 'holiday';
  academicType: string;
  ownerName: string;
  isCritical: boolean;
}

@Component({
  standalone: true,
  imports: [CommonModule, FormsModule, EmptyWelcomeComponent],
  template: `
    @if (store.projects().length === 0 && !store.loading()) {
      <app-empty-welcome />
    } @else {
    <div class="container page-shell">
      <div class="page-header">
        <div>
          <span class="eyebrow">Hitos, entregas, exámenes, festivos y fechas límite</span>
          <h1 class="page-title">Calendario Temporal y Académico</h1>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:0.45rem; align-items:center;">
          <button type="button" class="btn btn-sm" [class.btn-primary]="viewMode() === 'month'" (click)="viewMode.set('month')">Mensual</button>
          <button type="button" class="btn btn-sm" [class.btn-primary]="viewMode() === 'week'" (click)="viewMode.set('week')">Semanal</button>
          <button type="button" class="btn btn-sm" [class.btn-primary]="viewMode() === 'agenda'" (click)="viewMode.set('agenda')">Agenda</button>
        </div>
      </div>

      <!-- Filters Bar -->
      <div class="card" style="margin-bottom:1.25rem; display:flex; flex-wrap:wrap; gap:0.75rem; align-items:flex-end;">
        <div class="field" style="min-width:190px;">
          <label for="cal-scope">Ámbito de proyectos</label>
          <select id="cal-scope" class="select" [ngModel]="scopeProject()" (ngModelChange)="scopeProject.set($event)">
            <option value="active">Proyecto activo ({{ store.activeProject()?.code }})</option>
            <option value="all">Todos los proyectos activos</option>
          </select>
        </div>
        <div class="field" style="min-width:170px;">
          <label for="cal-type">Filtro académico / tipo</label>
          <select id="cal-type" class="select" [ngModel]="typeFilter()" (ngModelChange)="typeFilter.set($event)">
            <option value="all">Todos los eventos</option>
            <option value="exam">Exámenes</option>
            <option value="delivery">Entregas</option>
            <option value="practice">Prácticas</option>
            <option value="group-session">Trabajo grupal</option>
            <option value="deadline">Fechas límite</option>
            <option value="milestone">Hitos</option>
          </select>
        </div>
        <div class="field" style="min-width:170px;">
          <label for="cal-owner">Responsable / recurso</label>
          <input id="cal-owner" class="input" [ngModel]="ownerFilter()" (ngModelChange)="ownerFilter.set($event)" placeholder="Filtrar persona..." />
        </div>
        <div style="display:flex; gap:0.4rem; margin-left:auto; align-items:center;">
          @if (viewMode() === 'week') {
            <button type="button" class="btn btn-sm" (click)="shiftWeek(-1)">‹ Semana anterior</button>
            <strong class="mono" style="min-width:110px; text-align:center;" aria-live="polite">Semana del {{ weekStart() }}</strong>
            <button type="button" class="btn btn-sm" (click)="shiftWeek(1)">Semana siguiente ›</button>
          } @else {
            <button type="button" class="btn btn-sm" (click)="shiftMonth(-1)">‹ Anterior</button>
            <strong class="mono" style="min-width:90px; text-align:center;" aria-live="polite">{{ currentMonth() }}</strong>
            <button type="button" class="btn btn-sm" (click)="shiftMonth(1)">Siguiente ›</button>
          }
          <button type="button" class="btn btn-sm" (click)="goToday()">Hoy</button>
        </div>
      </div>

      @if (viewMode() === 'month') {
        <div style="display:grid; grid-template-columns:repeat(7, minmax(0, 1fr)); gap:4px;">
          @for (dName of ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']; track dName) {
            <div style="text-align:center; font-size:0.74rem; font-weight:600; color:var(--ink-muted); padding:0.3rem;">{{ dName }}</div>
          }
          @for (cell of monthCells(); track cell.date) {
            <div
              class="card"
              style="padding:0.45rem; min-height:98px; display:grid; gap:0.25rem; align-content:start;"
              [style.opacity]="cell.inMonth ? 1 : 0.45"
              [style.background]="cell.isHoliday ? 'color-mix(in srgb, var(--accent-burgundy) 8%, var(--bg-surface))' : ''"
            >
              <div style="display:flex; justify-content:space-between; font-size:0.74rem;">
                <strong class="mono">{{ cell.dayNum }}</strong>
                @if (cell.isHoliday) {
                  <span style="font-size:0.65rem; color:var(--accent-burgundy);">Festivo</span>
                }
              </div>
              @for (ev of cell.events.slice(0, 3); track ev.title + ev.date + ev.kind) {
                <div
                  style="font-size:0.69rem; padding:0.16rem 0.3rem; border-radius:3px; line-height:1.2;"
                  [style.background]="ev.kind === 'holiday' ? 'var(--accent-burgundy)' : ev.isCritical ? 'color-mix(in srgb, var(--accent-burgundy) 18%, var(--bg-elevated))' : 'var(--bg-elevated)'"
                  [style.color]="ev.kind === 'holiday' ? 'var(--on-accent)' : ''"
                >
                  {{ prefix(ev) }}{{ ev.title }}
                </div>
              }
              @if (cell.events.length > 3) {
                <button type="button" class="btn btn-sm" style="font-size:0.66rem; padding:0.05rem 0.3rem;" (click)="openWeek(cell.date)"
                        [attr.aria-label]="(cell.events.length - 3) + ' eventos más el ' + cell.date">+{{ cell.events.length - 3 }} más</button>
              }
            </div>
          }
        </div>
      } @else if (viewMode() === 'week') {
        <div class="grid-3">
          @for (cell of weekCells(); track cell.date) {
            <article class="card" style="min-height:150px;">
              <div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border-subtle); padding-bottom:0.35rem; margin-bottom:0.5rem;">
                <strong class="mono">{{ cell.date }}</strong>
                @if (cell.isHoliday) { <span class="badge badge-critical">Festivo</span> }
              </div>
              @for (ev of cell.events; track ev.title + ev.date + ev.kind) {
                <div style="font-size:0.8rem; margin-bottom:0.35rem; padding:0.3rem 0.45rem; background:var(--bg-elevated); border-radius:4px;">
                  <strong>{{ prefix(ev) }}{{ ev.title }}</strong>
                  <div style="font-size:0.72rem; color:var(--ink-muted);">{{ ev.projectName }} · {{ ev.ownerName }}</div>
                </div>
              } @empty {
                <span style="font-size:0.78rem; color:var(--ink-muted);">Sin hitos o cierres este día.</span>
              }
            </article>
          }
        </div>
      } @else {
        <div class="card">
          <h2 class="serif" style="margin:0 0 0.75rem; font-size:1.3rem;">Agenda de hitos, entregas y exámenes ({{ filteredEvents().length }})</h2>
          <table class="data-table">
            <thead>
              <tr><th>Fecha</th><th>Evento</th><th>Tipo</th><th>Proyecto</th><th>Responsable</th></tr>
            </thead>
            <tbody>
              @for (ev of filteredEvents(); track ev.date + ev.title + ev.projectName + ev.kind) {
                <tr>
                  <td class="mono"><strong>{{ ev.date }}</strong></td>
                  <td>{{ prefix(ev) }}{{ ev.title }}</td>
                  <td><span class="badge" [class.badge-critical]="ev.isCritical">{{ ev.academicType !== 'general' ? ev.academicType : ev.kind }}</span></td>
                  <td>{{ ev.projectName }}</td>
                  <td>{{ ev.ownerName }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </div>
    }
  `,
})
export class CalendarPage {
  readonly store = inject(WorkspaceStore);
  readonly viewMode = signal<'month' | 'week' | 'agenda'>('month');
  readonly scopeProject = signal<'active' | 'all'>('active');
  readonly typeFilter = signal<string>('all');
  readonly ownerFilter = signal('');
  /** Opens on the user's current local month (A-32). */
  readonly currentMonth = signal(localToday().slice(0, 7));
  readonly weekStart = signal(this.mondayOf(localToday()));

  private readonly allEvents = computed<CalendarEvent[]>(() => {
    const projs =
      this.scopeProject() === 'active'
        ? this.store.activeProject()
          ? [this.store.activeProject()!]
          : []
        : this.store.projects().filter((p) => p.status !== 'archived');

    const events: CalendarEvent[] = [];
    for (const p of projs) {
      let sched;
      try { sched = scheduleProject(p, { skipPert: true }); } catch { continue; }
      for (const h of p.calendar.holidays) {
        events.push({
          date: h.date,
          title: h.name,
          projectName: p.name,
          kind: 'holiday',
          academicType: 'general',
          ownerName: 'Calendario',
          isCritical: false,
        });
      }
      for (const t of p.tasks) {
        const s = sched.scheduledById[t.id];
        if (!s || s.isSummary) continue;
        events.push({
          date: s.endDate,
          title: t.isMilestone ? t.title : `Fin: ${t.title}`,
          projectName: p.name,
          kind: t.isMilestone ? 'milestone' : 'task',
          academicType: t.academicType,
          ownerName: t.ownerName,
          isCritical: s.isCritical,
        });
        // The deadline is an event of its own, on its own date (A-32).
        if (t.deadlineDate) {
          events.push({
            date: t.deadlineDate,
            title: `Fecha límite: ${t.title}${s.deadlineMissed ? ' (se supera)' : ''}`,
            projectName: p.name,
            kind: 'deadline',
            academicType: t.academicType,
            ownerName: t.ownerName,
            isCritical: s.deadlineMissed,
          });
        }
      }
    }
    return events.sort((a, b) => a.date.localeCompare(b.date));
  });

  readonly filteredEvents = computed(() => {
    const tf = this.typeFilter();
    const of = this.ownerFilter().trim().toLowerCase();
    return this.allEvents().filter((ev) => {
      if (tf === 'deadline' || tf === 'milestone') { if (ev.kind !== tf) return false; }
      else if (tf !== 'all' && ev.academicType !== tf && ev.kind !== 'holiday') return false;
      if (of && !ev.ownerName.toLowerCase().includes(of)) return false;
      return true;
    });
  });

  private readonly eventsByDate = computed(() => {
    const eventsByDate = new Map<string, CalendarEvent[]>();
    for (const ev of this.filteredEvents()) {
      const list = eventsByDate.get(ev.date) ?? [];
      list.push(ev);
      eventsByDate.set(ev.date, list);
    }
    return eventsByDate;
  });

  private cell(date: string) {
    const evs = this.eventsByDate().get(date) ?? [];
    return { date, dayNum: Number(date.slice(8, 10)), inMonth: date.startsWith(this.currentMonth()),
      isHoliday: evs.some((e) => e.kind === 'holiday'), events: evs };
  }

  /** Always 6 weeks (42 days): months that span six weeks keep their last days (A-32). */
  readonly monthCells = computed(() => {
    const [yStr, mStr] = this.currentMonth().split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const first = new Date(Date.UTC(year, month - 1, 1));
    const dow = first.getUTCDay(); // 0=Sun..6=Sat
    const mondayOffset = dow === 0 ? 6 : dow - 1;
    const gridStart = parseIsoDate(first.toISOString().slice(0, 10)) - mondayOffset;
    this.eventsByDate();

    const cells = [];
    for (let i = 0; i < 42; i++) {
      cells.push(this.cell(formatIsoDate(gridStart + i)));
    }
    return cells;
  });

  readonly weekCells = computed(() => {
    const start = parseIsoDate(this.weekStart());
    return Array.from({ length: 7 }, (_, i) => this.cell(formatIsoDate(start + i)));
  });

  prefix(ev: CalendarEvent): string {
    return ev.kind === 'milestone' ? '◆ ' : ev.kind === 'deadline' ? '⚑ ' : '';
  }

  private mondayOf(date: string): string {
    const day = parseIsoDate(date);
    const dow = new Date(day * 86_400_000).getUTCDay();
    return formatIsoDate(day - (dow === 0 ? 6 : dow - 1));
  }

  shiftMonth(delta: number): void {
    const [y, m] = this.currentMonth().split('-').map(Number);
    const d = new Date(Date.UTC(y!, m! - 1 + delta, 1));
    this.currentMonth.set(d.toISOString().slice(0, 7));
    this.weekStart.set(this.mondayOf(`${this.currentMonth()}-01`));
  }

  shiftWeek(delta: number): void {
    this.weekStart.set(formatIsoDate(parseIsoDate(this.weekStart()) + delta * 7));
    this.currentMonth.set(this.weekStart().slice(0, 7));
  }

  openWeek(date: string): void {
    this.weekStart.set(this.mondayOf(date));
    this.viewMode.set('week');
  }

  goToday(): void {
    this.currentMonth.set(localToday().slice(0, 7));
    this.weekStart.set(this.mondayOf(localToday()));
  }
}
