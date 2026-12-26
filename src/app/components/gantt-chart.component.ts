import { CommonModule } from '@angular/common';
import {
  Component,
  EventEmitter,
  Input,
  Output,
  computed,
  signal,
} from '@angular/core';
import {
  addWorkingDays, buildHolidaySet, buildWorkingDaySet, formatIsoDate, listCalendarDaysInRange, nextWorkingDay, parseIsoDate,
  prevWorkingDay, workingDaysBetween,
} from '../../../engine/calendar.js';
import { localToday } from '../../../engine/editing.js';
import type { ChronosProject, ScheduleResult, ScheduledTask, TaskItem } from '../../../engine/types.js';

export type TimeScale = 'day' | 'week' | 'month' | 'quarter';
export type GroupByMode = 'none' | 'phase' | 'owner';

interface FlatGanttRow {
  kind: 'group' | 'task';
  key: string;
  label: string;
  task?: TaskItem;
  sched?: ScheduledTask;
  indent: number;
}

@Component({
  selector: 'app-gantt-chart',
  standalone: true,
  imports: [CommonModule],
  styles: [
    `
      :host {
        display: block;
        height: 100%;
        min-height: 0;
        overflow: hidden;
      }
      .gantt-scroller {
        position: relative;
        width: 100%;
        height: 100%;
        overflow: auto;
        background: var(--bg-surface);
      }
      .gantt-grid {
        position: relative;
        min-width: 100%;
      }
      .gantt-header {
        position: sticky;
        top: 0;
        z-index: 15;
        display: flex;
        background: var(--bg-ink-bar);
        color: #F7F4EC;
        border-bottom: 1px solid var(--border-strong);
        height: 46px;
      }
      .gantt-left-head {
        position: sticky;
        left: 0;
        z-index: 20;
        width: 265px;
        flex-shrink: 0;
        background: var(--bg-ink-bar);
        border-right: 1px solid rgba(247, 244, 236, 0.16);
        padding: 0 0.75rem;
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 0.76rem;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .gantt-timeline-head {
        position: relative;
        flex: 1;
        overflow: hidden;
      }
      .tick-cell {
        position: absolute;
        top: 0;
        bottom: 0;
        border-left: 1px solid rgba(247, 244, 236, 0.16);
        padding: 0.25rem 0.25rem;
        font-size: 0.69rem;
        font-family: var(--font-mono);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: clip;
      }
      @media (max-width: 640px) {
        .gantt-left-head,
        .gantt-left-cell {
          width: 155px;
        }
      }
      .gantt-row {
        position: absolute;
        left: 0;
        right: 0;
        height: 36px;
        display: flex;
        border-bottom: 1px solid var(--border-subtle);
      }
      .gantt-row.group-row {
        background: var(--bg-elevated);
        font-weight: 600;
        font-size: 0.78rem;
      }
      .gantt-row.selected-row .gantt-left-cell {
        background: color-mix(in srgb, var(--accent-copper) 14%, var(--bg-surface));
      }
      .gantt-left-cell {
        position: sticky;
        left: 0;
        z-index: 10;
        width: 265px;
        flex-shrink: 0;
        background: var(--bg-surface);
        border-right: 1px solid var(--border-subtle);
        padding: 0 0.65rem;
        display: flex;
        align-items: center;
        gap: 0.4rem;
        font-size: 0.81rem;
        cursor: pointer;
        overflow: hidden;
      }
      .gantt-row.group-row .gantt-left-cell {
        background: var(--bg-elevated);
      }
      .gantt-bars-lane {
        position: relative;
        flex: 1;
      }
      .task-bar {
        position: absolute;
        top: 7px;
        height: 18px;
        border-radius: 3px;
        background: var(--accent-ink-blue);
        color: #FCFBF7;
        display: flex;
        align-items: center;
        padding-inline: 6px;
        font-size: 0.7rem;
        cursor: grab;
        user-select: none;
        overflow: hidden;
        border: 1px solid rgba(22, 36, 54, 0.25);
      }
      .task-bar.critical {
        background: var(--accent-burgundy);
        color: var(--on-accent); /* AA in both themes: the dark burgundy is light */
        background-image: repeating-linear-gradient(
          45deg,
          transparent,
          transparent 5px,
          rgba(255, 255, 255, 0.2) 5px,
          rgba(255, 255, 255, 0.2) 8px
        );
      }
      .task-bar.summary {
        top: 10px;
        height: 10px;
        background: var(--ink-primary);
        cursor: pointer;
      }
      .task-bar.selected {
        outline: 2px solid var(--accent-copper);
        outline-offset: 1px;
      }
      .bar-progress {
        position: absolute;
        left: 0;
        bottom: 0;
        height: 4px;
        background: var(--accent-copper);
      }
      .resize-handle {
        position: absolute;
        right: 0;
        top: 0;
        bottom: 0;
        width: 8px;
        cursor: ew-resize;
        background: rgba(255, 255, 255, 0.22);
      }
      .baseline-bar {
        position: absolute;
        top: 27px;
        height: 4px;
        border: 1px dashed var(--ink-muted);
        border-radius: 2px;
        opacity: 0.75;
        pointer-events: none;
      }
      .milestone-diamond {
        position: absolute;
        top: 9px;
        width: 15px;
        height: 15px;
        transform: rotate(45deg);
        background: var(--accent-copper);
        border: 1.5px solid var(--ink-primary);
        cursor: pointer;
      }
      .milestone-diamond.critical {
        background: var(--accent-burgundy);
      }
      .today-line {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 2px;
        background: var(--accent-copper);
        z-index: 5;
        pointer-events: none;
      }
      .dep-svg {
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 3;
      }
    `,
  ],
  template: `
    <div
      class="gantt-scroller"
      (scroll)="onScroll($event)"
      (pointermove)="onPointerMove($event)"
      (pointerup)="onPointerUp()"
    >
      <div class="gantt-grid" [style.width.px]="265 + timelineWidth()">
        <!-- Sticky Timeline Header -->
        <div class="gantt-header">
          <div class="gantt-left-head">
            <span>EDT / Tarea</span>
            <span class="mono">{{ flatRows().length }} filas</span>
          </div>
          <div class="gantt-timeline-head" [style.width.px]="timelineWidth()">
            @for (tick of headerTicks(); track tick.date) {
              <div class="tick-cell" [style.left.px]="tick.x" [style.width.px]="tick.w">
                {{ tick.label }}
              </div>
            }
          </div>
        </div>

        <!-- Body Container (Virtualization supported above 50 rows) -->
        <div [style.position]="'relative'" [style.height.px]="totalHeight()">
          <!-- Weekend & holiday background stripes -->
          @for (shade of nonWorkingShades(); track shade.x) {
            <div
              [style.position]="'absolute'"
              [style.left.px]="265 + shade.x"
              [style.width.px]="shade.w"
              [style.top.px]="0"
              [style.bottom.px]="0"
              [style.background]="'rgba(22,36,54,0.045)'"
              [style.pointer-events]="'none'"
            ></div>
          }

          <!-- Today Vertical Indicator -->
          @if (todayX() !== null) {
            <div class="today-line" [style.left.px]="265 + todayX()!" title="Fecha actual"></div>
          }

          <!-- Dependency Arrows Overlay -->
          @if (showDependencies && !isVirtualized()) {
            <svg class="dep-svg" [attr.width]="265 + timelineWidth()" [attr.height]="totalHeight()">
              <defs>
                <marker id="arrow-dep" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                  <path d="M0,0 L6,3 L0,6 Z" fill="#B86A35" />
                </marker>
              </defs>
              @for (pathD of dependencyPaths(); track $index) {
                <path [attr.d]="pathD" fill="none" stroke="#B86A35" stroke-width="1.3" opacity="0.82" marker-end="url(#arrow-dep)" />
              }
            </svg>
          }

          <!-- Visible Rows -->
          @for (row of visibleRows(); track row.entry.key) {
            <div
              class="gantt-row"
              [class.group-row]="row.entry.kind === 'group'"
              [class.selected-row]="row.entry.task?.id === selectedTaskId"
              [style.top.px]="row.index * 36"
            >
              <div
                class="gantt-left-cell"
                [attr.tabindex]="row.entry.task ? 0 : null"
                [attr.role]="row.entry.task ? 'button' : null"
                [attr.aria-label]="row.entry.task?.title ?? null"
                [style.padding-left.px]="10 + row.entry.indent * 14"
                (click)="row.entry.task && taskSelected.emit(row.entry.task.id)"
                (keydown.enter)="row.entry.task && taskSelected.emit(row.entry.task.id)"
                (keydown.space)="$event.preventDefault(); row.entry.task && taskSelected.emit(row.entry.task.id)"
              >
                @if (row.entry.kind === 'group') {
                  <span>{{ row.entry.label }}</span>
                } @else if (row.entry.task; as t) {
                  <span class="mono" style="font-size:0.72rem; color:var(--ink-muted); flex-shrink:0;">{{ t.code }}</span>
                  <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">{{ t.title }}</span>
                  @if (showCritical && row.entry.sched?.isCritical && !row.entry.sched?.isSummary) {
                    <span class="badge badge-critical" style="margin-left:auto; font-size:0.62rem;">CRÍT</span>
                  }
                }
              </div>

              <div class="gantt-bars-lane" [style.width.px]="timelineWidth()">
                @if (row.entry.kind === 'task' && row.entry.task && row.entry.sched; as s) {
                  @let t = row.entry.task!;
                  @let geom = barGeom(t, s);

                  @if (showBaseline && baselineGeom(t); as bGeom) {
                    <div class="baseline-bar" [style.left.px]="bGeom.x" [style.width.px]="bGeom.w"></div>
                  }

                  @if (t.isMilestone) {
                    <div
                      class="milestone-diamond"
                      [class.critical]="showCritical && s.isCritical"
                      [style.left.px]="geom.x + (s.milestoneAnchor === 'finish' ? pxPerDay() : pxPerDay() / 2) - 7"
                      [title]="t.title + ' (' + s.startDate + (s.milestoneAnchor === 'finish' ? ', al cierre del día' : '') + ')'"
                      tabindex="0"
                      role="button"
                      [attr.aria-label]="'Hito ' + t.title + ' ' + s.startDate"
                      (click)="taskSelected.emit(t.id)"
                      (keydown.enter)="taskSelected.emit(t.id)"
                    ></div>
                  } @else {
                    <div
                      class="task-bar"
                      [class.critical]="showCritical && s.isCritical"
                      [class.summary]="s.isSummary"
                      [class.selected]="t.id === selectedTaskId"
                      [style.left.px]="geom.x"
                      [style.width.px]="geom.w"
                      [title]="t.title + ': ' + s.startDate + ' → ' + s.endDate + ' (' + s.durationDays + 'd)'"
                      tabindex="0"
                      role="button"
                      [attr.aria-label]="t.title + ', ' + s.startDate + ' a ' + s.endDate + (s.isSummary ? '' : '. Alt+flechas mueve, Alt+Mayús+flechas cambia la duración')"
                      (pointerdown)="startDrag($event, t, s, 'move')"
                      (click)="taskSelected.emit(t.id)"
                      (keydown)="onBarKey($event, t, s)"
                    >
                      @if (!s.isSummary && geom.w > 46) {
                        <span style="position:relative; z-index:2; white-space:nowrap;">{{ s.durationDays }}d · {{ s.progress }}%</span>
                      }
                      @if (!s.isSummary) {
                        <div class="bar-progress" [style.width.%]="s.progress"></div>
                        <div class="resize-handle" (pointerdown)="startDrag($event, t, s, 'resize')"></div>
                      }
                    </div>
                  }
                }
              </div>
            </div>
          }
        </div>
      </div>
    </div>
  `,
})
export class GanttChartComponent {
  private _project = signal<ChronosProject | null>(null);
  private _schedule = signal<ScheduleResult | null>(null);
  private _scale = signal<TimeScale>('day');
  private _zoom = signal<number>(1);
  private _groupBy = signal<GroupByMode>('phase');

  @Input({ required: true }) set project(val: ChronosProject | null) {
    this._project.set(val);
  }
  get project() {
    return this._project();
  }

  @Input({ required: true }) set schedule(val: ScheduleResult | null) {
    this._schedule.set(val);
  }
  get schedule() {
    return this._schedule();
  }

  @Input() set scale(val: TimeScale) {
    this._scale.set(val);
  }
  @Input() set zoom(val: number) {
    this._zoom.set(val);
  }
  @Input() set groupBy(val: GroupByMode) {
    this._groupBy.set(val);
  }
  @Input() showCritical = true;
  @Input() showBaseline = true;
  @Input() showDependencies = true;
  @Input() selectedTaskId: string | null = null;

  @Output() taskSelected = new EventEmitter<string>();
  @Output() taskRescheduled = new EventEmitter<{
    taskId: string;
    newStartDate?: string;
    newDurationDays?: number;
  }>();

  private scrollTop = signal(0);
  private viewportH = signal(540);

  private dragState: {
    task: TaskItem;
    sched: ScheduledTask;
    mode: 'move' | 'resize';
    startClientX: number;
    deltaDays: number;
  } | null = null;
  readonly dragPreview = signal<{ taskId: string; deltaDays: number; mode: 'move' | 'resize' } | null>(null);

  readonly pxPerDay = computed(() => {
    const base =
      this._scale() === 'day'
        ? 38
        : this._scale() === 'week'
          ? 20
          : this._scale() === 'month'
            ? 10
            : 5;
    return Math.max(3, base * this._zoom());
  });

  readonly calendarDays = computed(() => {
    const s = this._schedule();
    if (!s) return [];
    const startIdx = parseIsoDate(s.projectStartDate);
    const endIdx = parseIsoDate(s.projectEndDate) + 7; // padding right for dragging
    return listCalendarDaysInRange(s.projectStartDate, formatIsoDate(endIdx));
    void startIdx;
  });

  readonly timelineWidth = computed(() => Math.max(680, this.calendarDays().length * this.pxPerDay()));

  readonly dayIndexMap = computed(() => {
    const m = new Map<string, number>();
    this.calendarDays().forEach((d, i) => m.set(d, i));
    return m;
  });

  readonly flatRows = computed<FlatGanttRow[]>(() => {
    const proj = this._project();
    const sched = this._schedule();
    if (!proj || !sched) return [];
    const mode = this._groupBy();
    // Every WBS level gets its own indentation, not only the first one (A-34).
    const byId = new Map(proj.tasks.map((task) => [task.id, task]));
    const depth = (task: TaskItem) => {
      let level = 0;
      for (let cursor = task.parentId ? byId.get(task.parentId) : undefined; cursor && level < 12; cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined) level++;
      return level;
    };

    if (mode === 'none') {
      return proj.tasks.map((t) => ({
        kind: 'task',
        key: `t:${t.id}`,
        label: t.title,
        task: t,
        sched: sched.scheduledById[t.id],
        indent: depth(t),
      }));
    }

    if (mode === 'phase') {
      const rows: FlatGanttRow[] = [];
      for (const ph of proj.phases) {
        const list = proj.tasks.filter((t) => t.phaseId === ph.id);
        if (list.length === 0) continue;
        rows.push({ kind: 'group', key: `g:${ph.id}`, label: ph.name, indent: 0 });
        for (const t of list) {
          rows.push({
            kind: 'task',
            key: `t:${t.id}`,
            label: t.title,
            task: t,
            sched: sched.scheduledById[t.id],
            indent: depth(t),
          });
        }
      }
      return rows;
    }

    // Group by ownerName
    const owners = Array.from(new Set(proj.tasks.map((t) => t.ownerName)));
    const rows: FlatGanttRow[] = [];
    for (const owner of owners) {
      rows.push({ kind: 'group', key: `o:${owner}`, label: `Responsable: ${owner}`, indent: 0 });
      for (const t of proj.tasks.filter((x) => x.ownerName === owner)) {
        rows.push({
          kind: 'task',
          key: `t:${t.id}`,
          label: t.title,
          task: t,
          sched: sched.scheduledById[t.id],
          indent: 0,
        });
      }
    }
    return rows;
  });

  readonly totalHeight = computed(() => Math.max(320, this.flatRows().length * 36 + 24));
  readonly isVirtualized = computed(() => this.flatRows().length > 50);

  readonly visibleRows = computed(() => {
    const all = this.flatRows();
    if (!this.isVirtualized()) {
      return all.map((entry, index) => ({ entry, index }));
    }
    const rowH = 36;
    const startIdx = Math.max(0, Math.floor(this.scrollTop() / rowH) - 6);
    const visibleCount = Math.ceil(this.viewportH() / rowH) + 14;
    const endIdx = Math.min(all.length, startIdx + visibleCount);
    const slice: Array<{ entry: FlatGanttRow; index: number }> = [];
    for (let i = startIdx; i < endIdx; i++) {
      slice.push({ entry: all[i]!, index: i });
    }
    return slice;
  });

  readonly headerTicks = computed(() => {
    const days = this.calendarDays();
    const px = this.pxPerDay();
    const sc = this._scale();
    const step = sc === 'day' ? 1 : sc === 'week' ? 7 : sc === 'month' ? 30 : 90;
    const ticks: Array<{ date: string; x: number; w: number; label: string }> = [];
    for (let i = 0; i < days.length; i += step) {
      const d = days[i]!;
      ticks.push({
        date: d,
        x: i * px,
        w: step * px,
        label: sc === 'day' ? d.slice(5) : d.slice(0, 7),
      });
    }
    return ticks;
  });

  readonly nonWorkingShades = computed(() => {
    const proj = this._project();
    if (!proj || this._scale() === 'month' || this._scale() === 'quarter') return [];
    const days = this.calendarDays();
    const px = this.pxPerDay();
    const hSet = new Set(proj.calendar.holidays.map((h) => h.date));
    const wSet = new Set(proj.calendar.workingDays);
    const out: Array<{ x: number; w: number }> = [];
    days.forEach((d, idx) => {
      const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (!wSet.has(dow) || hSet.has(d)) {
        out.push({ x: idx * px, w: px });
      }
    });
    return out;
  });

  readonly todayX = computed<number | null>(() => {
    const col = this.dayIndexMap().get(localToday());
    if (col === undefined) return null;
    return col * this.pxPerDay();
  });

  readonly dependencyPaths = computed(() => {
    const proj = this._project();
    if (!proj) return [];
    const rowIndexMap = new Map<string, number>();
    this.flatRows().forEach((r, idx) => {
      if (r.task) rowIndexMap.set(r.task.id, idx);
    });
    const sched = this._schedule();
    if (!sched) return [];

    const paths: string[] = [];
    for (const dep of proj.dependencies) {
      const pIdx = rowIndexMap.get(dep.predecessorId);
      const sIdx = rowIndexMap.get(dep.successorId);
      const pTask = proj.tasks.find((t) => t.id === dep.predecessorId);
      const sTask = proj.tasks.find((t) => t.id === dep.successorId);
      const pS = sched.scheduledById[dep.predecessorId];
      const sS = sched.scheduledById[dep.successorId];
      if (pIdx === undefined || sIdx === undefined || !pTask || !sTask || !pS || !sS) continue;

      const pg = this.barGeom(pTask, pS);
      const sg = this.barGeom(sTask, sS);
      const x1 = 265 + (dep.type === 'SS' || dep.type === 'SF' ? pg.x : pg.x + pg.w);
      const y1 = pIdx * 36 + 16;
      const x2 = 265 + (dep.type === 'FF' || dep.type === 'SF' ? sg.x + sg.w : sg.x);
      const y2 = sIdx * 36 + 16;
      const elbowX = x1 + 10;
      paths.push(`M${x1} ${y1} H${elbowX} V${y2} H${x2}`);
    }
    return paths;
  });

  barGeom(task: TaskItem, s: ScheduledTask): { x: number; w: number } {
    const map = this.dayIndexMap();
    const px = this.pxPerDay();
    let c1 = map.get(s.startDate) ?? 0;
    let c2 = map.get(s.endDate) ?? c1;
    const prev = this.dragPreview();
    if (prev && prev.taskId === task.id) {
      // The preview shows exactly what will be applied: the target column as a date, on the calendar (A-33).
      const target = this.dropTarget(s, prev.mode, prev.deltaDays);
      if (target) {
        c1 = map.get(target.start) ?? c1;
        c2 = map.get(target.end) ?? c2;
      }
    }
    return {
      x: Math.max(0, c1 * px),
      w: Math.max(px, (c2 - c1 + 1) * px),
    };
  }

  /** Converts a drag of `deltaColumns` calendar columns into the dates the scheduler will use. */
  dropTarget(s: ScheduledTask, mode: 'move' | 'resize', deltaColumns: number): { start: string; end: string; duration: number } | null {
    const proj = this._project();
    if (!proj) return null;
    const hSet = buildHolidaySet(proj.calendar);
    const wSet = buildWorkingDaySet(proj.calendar);
    const startDay = parseIsoDate(s.startDate);
    if (mode === 'move') {
      const start = nextWorkingDay(startDay + deltaColumns, proj.calendar, hSet, wSet);
      const end = s.durationDays <= 1 ? start : addWorkingDays(start, s.durationDays - 1, proj.calendar, hSet, wSet);
      return { start: formatIsoDate(start), end: formatIsoDate(end), duration: s.durationDays };
    }
    const endDay = Math.max(startDay, prevWorkingDay(parseIsoDate(s.endDate) + deltaColumns, proj.calendar, hSet, wSet));
    const duration = Math.max(1, workingDaysBetween(s.startDate, formatIsoDate(endDay), proj.calendar));
    return { start: s.startDate, end: formatIsoDate(endDay), duration };
  }

  baselineGeom(task: TaskItem): { x: number; w: number } | null {
    const proj = this._project();
    if (!proj?.activeBaselineId) return null;
    const base = proj.baselines.find((b) => b.id === proj.activeBaselineId);
    const entry = base?.entries.find((e) => e.taskId === task.id);
    if (!entry) return null;
    const map = this.dayIndexMap();
    const c1 = map.get(entry.startDate);
    const c2 = map.get(entry.endDate);
    if (c1 === undefined || c2 === undefined) return null;
    const px = this.pxPerDay();
    return { x: c1 * px, w: Math.max(px, (c2 - c1 + 1) * px) };
  }

  onScroll(e: Event): void {
    const el = e.target as HTMLElement;
    this.scrollTop.set(el.scrollTop);
    this.viewportH.set(el.clientHeight || 540);
  }

  startDrag(e: PointerEvent, task: TaskItem, sched: ScheduledTask, mode: 'move' | 'resize'): void {
    if (sched.isSummary) return;
    e.stopPropagation();
    this.dragState = { task, sched, mode, startClientX: e.clientX, deltaDays: 0 };
    this.dragPreview.set({ taskId: task.id, deltaDays: 0, mode });
  }

  onPointerMove(e: PointerEvent): void {
    if (!this.dragState) return;
    const dx = e.clientX - this.dragState.startClientX;
    const deltaDays = Math.round(dx / this.pxPerDay());
    this.dragState.deltaDays = deltaDays;
    this.dragPreview.set({
      taskId: this.dragState.task.id,
      deltaDays,
      mode: this.dragState.mode,
    });
  }

  onPointerUp(): void {
    if (!this.dragState) return;
    const { task, sched, mode, deltaDays } = this.dragState;
    this.dragState = null;
    this.dragPreview.set(null);
    if (deltaDays === 0) return;

    const proj = this._project();
    if (!proj) return;

    const target = this.dropTarget(sched, mode, deltaDays);
    if (!target) return;
    if (mode === 'move') {
      if (target.start !== sched.startDate) this.taskRescheduled.emit({ taskId: task.id, newStartDate: target.start });
    } else if (target.duration !== sched.durationDays) {
      this.taskRescheduled.emit({ taskId: task.id, newDurationDays: target.duration });
    }
  }

  /** Keyboard alternative to dragging: Alt+←/→ moves one day, Alt+Shift+←/→ changes the duration (A-45). */
  onBarKey(e: KeyboardEvent, task: TaskItem, sched: ScheduledTask): void {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.taskSelected.emit(task.id);
      return;
    }
    if (!e.altKey || sched.isSummary || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const proj = this._project();
    if (!proj) return;
    const step = e.key === 'ArrowRight' ? 1 : -1;
    if (e.shiftKey) {
      const duration = Math.max(1, sched.durationDays + step);
      if (duration !== sched.durationDays) this.taskRescheduled.emit({ taskId: task.id, newDurationDays: duration });
    } else {
      const next = addWorkingDays(parseIsoDate(sched.startDate), step, proj.calendar);
      this.taskRescheduled.emit({ taskId: task.id, newStartDate: formatIsoDate(next) });
    }
  }
}
