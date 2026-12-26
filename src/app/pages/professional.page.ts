import { RecurrenceComponent, type SeriesProposal } from './recurrence.component';
import { seriesIndex } from '../../../engine/recurrence-model.js';
import { isSeriesException } from '../../../engine/professional-recurrence.js';
import { classifyPlanDelta, refreshScheduleTitles } from '../../../engine/professional-cache.js';
import { textOnlyPatch } from '../../../engine/professional-history-stack.js';
import { readLag } from '../../../engine/professional-input.js';
import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, NgZone, computed, effect, inject, signal, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { taskTransition } from '../../../engine/management-validation.js';
import { observations, projectEconomics, decimalPlaces } from '../../../engine/management-economics.js';
import { localToday } from '../../../engine/editing.js';
import { exportProjectJson } from '../../../engine/exporters.js';
import { ProjectClock } from '../../../engine/professional-calendar.js';
import {
  directionCommand,
  HISTORY_MAX_BYTES,
  addDependencyCommand,
  addTaskCommand,
  applyPlanPatch,
  createPlanPatch,
  createTemporalEditContext,
  deleteTasksCommand,
  dragTaskBarCommand,
  duplicateTasksCommand,
  expandWithDescendants,
  indentTasksCommand,
  moveTaskOrderCommand,
  outdentTasksCommand,
  pasteTabularTasksCommand,
  previewGanttDrag,
  previewPasteTabularRows,
  removeDependencyCommand,
  updateDependencyCommand,
  updateTaskCommand,
  updateTasksBatchCommand,
  type BulkTaskPatch,
  type CommandResult,
  type GanttDragMode,
  type TemporalEvaluation,
} from '../../../engine/professional-commands.js';
import { createMinuteProject, previewMinuteConversion } from '../../../engine/professional-conversion.js';
import { readDuration } from '../../../engine/professional-input.js';
import { analyzeMinuteLoad, editTaskQuantity, isOverload, type LevelingPreview } from '../../../engine/professional-resources.js';
import { DEFAULT_LEVELING_POLICY, type LevelingPolicy, type LevelingStatus } from '../../../engine/professional-capacity.js';
import { applyLevelingCommand, clearLevelingCommand, type LevelingAlternativesComparison, type LevelingProgress, type LevelingProposal } from '../../../engine/professional-leveling.js';
import {
  computeAllGroupAggregations,
  computeRbsGroupHistogram,
  computeResourceHistogram,
  detectAvailabilityIssues,
  type BucketScale,
  type GroupHistogramResult,
  type ResourceConflictDetail,
  type ResourceHistogramResult,
  type TimeBucket,
} from '../../../engine/resource-analytics.js';
import {
  addResourceGroup,
  deleteResourceGroup,
  duplicateResourceGroupStructure,
  flattenRbsTree,
  moveResourceToGroup,
  updateResourceGroup,
} from '../../../engine/resource-rbs.js';
import { LevelingWorkerService } from '../services/leveling-worker.service';
import { scheduleProfessional } from '../../../engine/professional-scheduler.js';
import {
  convertCutToUserCommand,
  joinAllCutsCommand,
  previewSplitConsequences,
  removeTaskCutCommand,
  setAssignmentContourCommand,
  splitTaskCommand,
  updateTaskCutCommand,
  type SplitConsequences,
} from '../../../engine/professional-split-commands.js';
import {
  contourHidesOverload,
  isFlatContour,
  summarizeContour,
} from '../../../engine/professional-contours.js';
import {
  effectiveTaskDuration,
  splitSummary,
  type TaskSplitSummary,
} from '../../../engine/professional-splits.js';
import {
  emptyMinuteTask,
  timeMinutes,
  type ContourKind,
  type CutGap,
  type MinuteDependency,
  type MinuteTask,
  type PauseSpan,
  type ProfessionalPlan,
  type ResourceContour,
  type TaskCut,
  type TimeBasis,
  type TimeUnit,
} from '../../../engine/professional-types.js';
import type { ChronosProject, DependencyType } from '../../../engine/types.js';
import { validateProjectPayload } from '../../../engine/validation.js';
import { triggerDownload } from '../services/diagram-export';
import { ProfessionalHistoryService } from '../services/professional-history.service';
import { WorkspaceStore } from '../services/workspace.store';
import { computeNonWorkingBands, computeOffWindowLinkCounts, computeVisibleDependencyArrows } from '../../../engine/professional-gantt.js';
import { ProfessionalSettingsComponent } from './professional-settings.component';

const ZOOM = { hour: [60, 12], day: [1440, 14], week: [10080, 10], month: [43200, 12] } as const;
const ROW_HEIGHT = 40;
const WINDOW_ROWS = 30;
const RHYTHM = 110;
const DATA_COL_WIDTH_PX = 122;
type Zoom = keyof typeof ZOOM;
type Column = 'code' | 'duration' | 'start' | 'end' | 'owner' | 'work' | 'float' | 'state';
type SnapChoice = 15 | 30 | 60 | 480;
type Preference = {
  zoom: Zoom;
  columns: Column[];
  snapMinutes: SnapChoice;
  showDependencies: boolean;
  showCritical: boolean;
  showNonWorking: boolean;
  showToday: boolean;
  splitPx: number;
  colWidthPx: number;
};
type ViewRow = { task: MinuteTask; depth: number; group?: string; hasChildren: boolean; collapsed: boolean };
type DragState = {
  taskId: string;
  mode: GanttDragMode;
  startX: number;
  currentDeltaMin: number;
  previewStart: number;
  previewEnd: number;
  previewDurationMin: number;
  requestedStart: number;
  requestedEnd: number;
  hasMismatch: boolean;
  blockedReason: string | null;
  requiresConfirmation: boolean;
  confirmationReasons: string[];
};
type SelectionScope = {
  totalIds: string[];
  visibleIds: string[];
  hiddenByFilterIds: string[];
  hiddenByCollapseIds: string[];
  outsideVirtualWindowIds: string[];
};
type PendingScopeAction = {
  kind: 'bulk' | 'delete' | 'duplicate' | 'indent' | 'outdent';
  label: string;
  scope: SelectionScope;
  run: (ids: string[]) => Promise<void>;
};
type PendingDuplicateChoice = {
  taskIds: string[];
  summaryCount: number;
  expandedCount: number;
};
type LinkDragState = {
  fromTaskId: string;
  fromSide: 'start' | 'end';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  hoverTaskId: string | null;
  hoverSide: 'start' | 'end' | null;
};

const ALL_COLUMNS: Column[] = ['code', 'duration', 'start', 'end', 'owner', 'work', 'float', 'state'];
const DEFAULT_PREF: Preference = {
  zoom: 'day',
  columns: ['owner'],
  snapMinutes: 60,
  showDependencies: true,
  showCritical: true,
  showNonWorking: true,
  showToday: true,
  splitPx: 290,
  colWidthPx: DATA_COL_WIDTH_PX,
};

function loadPreferences(): Preference {
  try {
    const raw = JSON.parse(localStorage.getItem('chronos-minute-view-v1') ?? '{}') as Partial<Preference>;
    return {
      zoom: raw.zoom && Object.hasOwn(ZOOM, raw.zoom) ? raw.zoom : 'day',
      columns: Array.isArray(raw.columns) ? ALL_COLUMNS.filter((c) => raw.columns!.includes(c)) : ['owner'],
      snapMinutes: raw.snapMinutes && [15, 30, 60, 480].includes(raw.snapMinutes) ? raw.snapMinutes : 60,
      showDependencies: typeof raw.showDependencies === 'boolean' ? raw.showDependencies : true,
      showCritical: typeof raw.showCritical === 'boolean' ? raw.showCritical : true,
      showNonWorking: typeof raw.showNonWorking === 'boolean' ? raw.showNonWorking : true,
      showToday: typeof raw.showToday === 'boolean' ? raw.showToday : true,
      splitPx: typeof raw.splitPx === 'number' && raw.splitPx >= 170 && raw.splitPx <= 520 ? raw.splitPx : 290,
      colWidthPx: typeof raw.colWidthPx === 'number' && raw.colWidthPx >= 88 && raw.colWidthPx <= 210 ? raw.colWidthPx : DATA_COL_WIDTH_PX,
    };
  } catch {
    return { ...DEFAULT_PREF };
  }
}

@Component({
  standalone: true,
  imports: [DatePipe, RouterLink, RecurrenceComponent, ProfessionalSettingsComponent],
  templateUrl: './professional.page.html',
  styleUrl: './professional.page.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProfessionalPage {
  readonly store = inject(WorkspaceStore);
  private readonly proHistory = inject(ProfessionalHistoryService);
  private readonly levelingWorker = inject(LevelingWorkerService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly ngZone = inject(NgZone);
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  readonly gridRef = viewChild<ElementRef<HTMLElement>>('grid');

  readonly creating = computed(() => this.query()?.get('nuevo') === '1');
  readonly plan = computed(() => this.store.activeProject()?.professionalPlan ?? null);
  readonly clock = computed(() => new ProjectClock(this.plan()?.timeZone ?? 'Europe/Madrid'));
  private lastSchedulePlan: ProfessionalPlan | null = null;
  private lastScheduleValue: ReturnType<typeof scheduleProfessional> | null = null;
  private lastLoadSchedule: ReturnType<typeof scheduleProfessional> | null = null;
  private lastLoadValue: ReturnType<typeof analyzeMinuteLoad> | null = null;

  readonly schedule = computed(() => {
    const plan = this.plan();
    if (!plan) {
      this.lastSchedulePlan = null;
      this.lastScheduleValue = null;
      return null;
    }
    const diff = classifyPlanDelta(this.lastSchedulePlan, plan);
    if (!diff.temporal && this.lastScheduleValue) {
      const refreshed = refreshScheduleTitles(plan, this.lastScheduleValue, diff.changedTitles);
      this.lastSchedulePlan = plan;
      this.lastScheduleValue = refreshed;
      return refreshed;
    }
    const computed = scheduleProfessional(plan);
    this.lastSchedulePlan = plan;
    this.lastScheduleValue = computed;
    return computed;
  });
  readonly taskById = computed(() => new Map(this.plan()?.tasks.map((task) => [task.id, task])));
  readonly taskTitleById = computed(() => new Map(this.plan()?.tasks.map((task) => [task.id, task.title])));
  readonly resourceById = computed(() => new Map(this.plan()?.resources.map((resource) => [resource.id, resource])));
  readonly selected = computed(() => this.taskById().get(this.store.selectedTaskId() ?? '') ?? null);
  readonly selectedIds = signal<string[]>([]);
  readonly selectedSet = computed(() => new Set(this.selectedIds()));
  readonly selectionAnchorId = signal<string | null>(null);
  readonly selectedEdgeId = signal<string | null>(null);
  readonly selectedEdge = computed(() => {
    const id = this.selectedEdgeId();
    return id ? (this.plan()?.dependencies.find((e) => e.id === id) ?? null) : null;
  });
  gotoSeries():void {
    this.recurrenceOpen.set(false);
    setTimeout(()=>{
      this.recurrenceOpen.set(true);
      requestAnimationFrame(()=>document.querySelector<HTMLElement>('app-recurrence select')?.focus());
    });
  }
  readonly recurrenceOpen = signal(false);
  readonly recurrenceIndex = computed(() => this.plan() ? seriesIndex(this.plan()!) : new Map<string,never>());
  readonly seriesCounts = computed(() => new Map(this.plan()?.series?.map(s => [s.id,s.slots.filter(o=>o.state==='active').length])));
  recurrenceLabel(task:MinuteTask):string {
    const record = this.recurrenceIndex().get(task.id);
    if (!record) return '';
    if (!record.slot) return '↻ Serie · ' + this.seriesCounts().get(task.id);
    return (isSeriesException(task,record.series,record.slot) ? '⊘ Excepción · ' : '↻ ') + record.slot.nominal.replace('T',' ');
  }
  async commitSeries(proposal:SeriesProposal):Promise<void> {
    if (proposal.base !== this.store.activeProject() || this.busy() || proposal.result.errors.length) return;
    const {plan,patch,series}=proposal.result;
    if (await this.savePlan(plan,patch)) {
      this.recurrenceOpen.set(false);
      this.selectedIds.set([]);
      this.store.selectedTaskId.set(null);
      this.collapsedIds.update(ids=>new Set([...ids,series.id]));
      if (this.schedule()?.byTask.has(series.id)) this.focusTask(series.id);
    }
  }
  readonly collapsedIds = signal<Set<string>>(new Set());

  readonly issueIds = computed(() => new Set(this.schedule()?.conflicts.flatMap((issue) => issue.taskIds)));
  readonly conflicted = computed(() => new Set(this.load()?.resources.flatMap((row) => row.intervals.filter(isOverload).flatMap((slot) => slot.taskIds))));
  readonly baseline = computed(() => new Map(this.plan()?.baseline?.entries.map((entry) => [entry.taskId, entry])));
  readonly management = computed(() => this.store.activeProject()?.management);
  readonly execution = computed(() => {
    const data = this.management();
    return data ? observations(data.execution, data.statusAt) : null;
  });
  readonly forecast = computed(() => new Map(this.management()?.forecast?.entries.map((item) => [item.taskId, item])));
  readonly parents = computed(() => new Set(this.plan()?.tasks.flatMap((task) => (task.parentId ? [task.parentId] : []))));
  readonly load = computed(() => {
    const plan = this.plan();
    const schedule = this.schedule();
    if (!plan || !schedule || !plan.resources.length) {
      this.lastLoadPlan = null;
      this.lastLoadSchedule = null;
      this.lastLoadValue = null;
      return null;
    }
    if (!(this.resourcePanel() || this.store.interfaceLevel() === 'professional')) return null;
    // Reuse load analysis whenever the underlying schedule reference is unchanged (title/owner/notes/baseline edits).
    if (this.lastLoadSchedule === schedule && this.lastLoadValue) return this.lastLoadValue;
    // Even if only title reasons changed (same temporal plan), reuse load unless temporal/resource data changed.
    const diff = this.lastLoadPlan ? classifyPlanDelta(this.lastLoadPlan, plan) : { resources: true };
    if (!diff.resources && this.lastLoadValue) {
      this.lastLoadPlan = plan;
      this.lastLoadSchedule = schedule;
      return this.lastLoadValue;
    }
    const analyzed = analyzeMinuteLoad(plan, schedule);
    this.lastLoadPlan = plan;
    this.lastLoadSchedule = schedule;
    this.lastLoadValue = analyzed;
    return analyzed;
  });
  private lastLoadPlan: ProfessionalPlan | null = null;
  readonly loadSelected = computed(() => this.load()?.resources.find((item) => item.resourceId === this.loadResource()) ?? this.load()?.resources[0]);
  readonly precedence = computed(() => (this.comparePrecedence() && this.plan() ? scheduleProfessional(this.plan()!, { precedenceOnly: true }) : null));

  readonly dependencyTypes: Array<{ value: DependencyType; label: string }> = [
    { value: 'FS', label: 'Fin a inicio' }, { value: 'SS', label: 'Inicio a inicio' },
    { value: 'FF', label: 'Fin a fin' }, { value: 'SF', label: 'Inicio a fin' },
  ];
  readonly constraintNames = [
    ['ASAP', 'Lo antes posible'], ['ALAP', 'Lo más tarde posible'], ['SNET', 'Inicio no anterior a'], ['SNLT', 'Inicio no posterior a'],
    ['FNET', 'Fin no anterior a'], ['FNLT', 'Fin no posterior a'], ['MSO', 'Debe comenzar el'], ['MFO', 'Debe finalizar el'],
  ] as const;
  readonly columnLabels: Record<Column, string> = {
    code: 'Código',
    duration: 'Duración',
    start: 'Inicio',
    end: 'Fin',
    owner: 'Responsable',
    work: 'Trabajo',
    float: 'Holgura',
    state: 'Estado',
  };
  readonly allColumns = ALL_COLUMNS;
  readonly snapOptions: Array<{ value: SnapChoice; label: string }> = [
    { value: 15, label: '15 min' }, { value: 30, label: '30 min' }, { value: 60, label: '1 h' }, { value: 480, label: '1 día' },
  ];
  readonly today = localToday();
  readonly todayMinute = computed(() => {
    try { return this.clock().startOfCivilDay(this.today); } catch { return Math.floor(Date.now() / 60000); }
  });
  readonly reference = signal(Math.floor(Date.now() / 60000));
  readonly filter = signal('');
  readonly filterCritical = signal(false);
  readonly filterConflict = signal(false);
  readonly filterManual = signal(false);
  readonly sort = signal('plan');
  readonly group = signal(false);
  readonly preference = signal<Preference>(loadPreferences());
  readonly pane = signal<'tasks' | 'settings'>('tasks');
  readonly resourcePanel = signal(false);
  readonly comparePrecedence = signal(false);
  readonly loadResource = signal('');
  readonly loadOffset = signal(0);
  // CHR-205-C: RBS hierarchy, professional histogram, conflict diagnostics & leveling comparison
  readonly rbsSearch = signal('');
  readonly rbsCollapsed = signal<ReadonlySet<string>>(new Set());
  readonly rbsNewName = signal('');
  readonly rbsNewParentId = signal('');
  readonly rbsRenameId = signal<string | null>(null);
  readonly rbsRenameText = signal('');
  readonly rbsDeleteId = signal<string | null>(null);
  readonly rbsDeleteMode = signal<'ungroup' | 'reparent'>('ungroup');
  readonly histScope = signal<string>(''); // '' (auto first resource) | 'res:<id>' | 'grp:<id>'
  readonly histScale = signal<BucketScale>('day');
  readonly histOnlyOverload = signal(false);
  readonly histSelectedBucket = signal<number | null>(null);
  readonly histPanel = signal(false);
  readonly levelComparison = signal<LevelingAlternativesComparison | null>(null);
  readonly levelComparing = signal(false);
  readonly rbsRows = computed(() => {
    const plan = this.plan();
    if (!plan) return [];
    const q = this.rbsSearch().trim();
    const groups = plan.resourceGroups ?? [];
    const patchedPlan = {
      ...plan,
      resourceGroups: groups.map((g) => ({ ...g, collapsed: this.rbsCollapsed().has(g.id) })),
    };
    return flattenRbsTree(patchedPlan, { query: q, respectCollapsed: !q });
  });
  readonly rbsGroupHasChildren = computed(() => {
    const plan = this.plan();
    const set = new Set<string>();
    if (!plan) return set;
    for (const g of plan.resourceGroups ?? []) if (g.parentId) set.add(g.parentId);
    for (const r of plan.resources) if (r.groupId) set.add(r.groupId);
    return set;
  });
  readonly availabilityIssues = computed(() => {
    const plan = this.plan();
    return plan ? detectAvailabilityIssues(plan.resources) : [];
  });
  readonly rbsAggregations = computed(() => {
    const plan = this.plan();
    const sched = this.schedule();
    if (!plan || !sched || !(plan.resourceGroups?.length)) return new Map();
    if (!(this.histPanel() || this.resourcePanel() || this.store.interfaceLevel() === 'professional')) return new Map();
    return new Map(computeAllGroupAggregations(plan, sched, { scale: this.histScale() }).map((a) => [a.groupId, a]));
  });
  readonly resolvedHistScope = computed(() => {
    const raw = this.histScope();
    const plan = this.plan();
    if (!plan) return '';
    if (raw.startsWith('res:') && plan.resources.some((r) => r.id === raw.slice(4))) return raw;
    if (raw.startsWith('grp:') && (plan.resourceGroups ?? []).some((g) => g.id === raw.slice(4))) return raw;
    const firstRen = plan.resources.find((r) => r.kind !== 'material') ?? plan.resources[0];
    return firstRen ? `res:${firstRen.id}` : '';
  });
  readonly activeHistogram = computed<{ kind: 'resource'; data: ResourceHistogramResult } | { kind: 'group'; data: GroupHistogramResult } | null>(() => {
    if (!this.histPanel()) return null;
    const plan = this.plan();
    const sched = this.schedule();
    const scope = this.resolvedHistScope();
    if (!plan || !sched || !scope) return null;
    if (scope.startsWith('grp:')) {
      const data = computeRbsGroupHistogram(plan, sched, scope.slice(4), { scale: this.histScale() });
      return data ? { kind: 'group', data } : null;
    }
    const data = computeResourceHistogram(plan, sched, scope.slice(4), { scale: this.histScale() });
    return data ? { kind: 'resource', data } : null;
  });
  readonly visibleHistBuckets = computed<TimeBucket[]>(() => {
    const h = this.activeHistogram();
    if (!h) return [];
    const list = h.data.buckets;
    return this.histOnlyOverload() ? list.filter((b) => b.hasIntraBucketOverload) : list;
  });
  readonly activeConflicts = computed<ResourceConflictDetail[]>(() => {
    const h = this.activeHistogram();
    if (!h) return [];
    if (h.kind === 'resource') return h.data.conflicts;
    return h.data.memberResults.flatMap((m) => m.conflicts);
  });
  readonly histPeakScale = computed(() => {
    const buckets = this.visibleHistBuckets();
    let max = 1;
    for (const b of buckets) {
      if (b.demandUnitMinutes > max) max = b.demandUnitMinutes;
      if (b.capacityUnitMinutes > max) max = b.capacityUnitMinutes;
    }
    return max;
  });
  readonly scrollRow = signal(0);
  readonly offset = signal<number | null>(null);
  readonly error = signal('');
  readonly infoBanner = signal('');
  readonly busy = signal(false);
  readonly bulkOpen = signal(false);
  readonly pasteOpen = signal(false);
  readonly pasteText = signal('');
  readonly pasteUnderSelected = signal(false);
  readonly pastePreview = computed(() => {
    const plan = this.plan();
    if (!plan || !this.pasteOpen() || !this.pasteText().trim()) return null;
    return previewPasteTabularRows(plan, this.pasteText());
  });
  private activeDragState: DragState | null = null;
  private activeLinkDrag: LinkDragState | null = null;
  readonly linkDrag = signal<LinkDragState | null>(null);
  readonly pendingTemporal = signal<{ evaluation: TemporalEvaluation; run: () => Promise<void> } | null>(null);
  readonly pendingScopeAction = signal<PendingScopeAction | null>(null);
  readonly pendingDuplicate = signal<PendingDuplicateChoice | null>(null);
  readonly splitBasis = signal<CutGap['basis']>('working');
  readonly splitPreview = signal<{
    taskId: string;
    command: CommandResult;
    preview: Extract<SplitConsequences, { ok: true }>;
  } | null>(null);
  readonly editingCutId = signal<string | null>(null);
  readonly editingCutBasis = signal<CutGap['basis']>('working');

  // Route-persistent delta history (CHR-203-R / V-08) wired to WorkspaceStore global Ctrl+Z / Ctrl+Y.
  readonly undoLabel = signal<string | null>(null);
  readonly redoLabel = signal<string | null>(null);
  readonly historyDepth = signal({ undo: 0, redo: 0, bytes: 0 });
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);

  readonly conversion = signal<(ReturnType<typeof previewMinuteConversion> & { base: ChronosProject }) | null>(null);
  readonly conversionSchedule = computed(() => {
    const conversion = this.conversion();
    return conversion ? scheduleProfessional(conversion.project.professionalPlan!) : null;
  });
  readonly level = signal<{ preview: LevelingProposal; base: ChronosProject; operation: string } | null>(null);
  readonly levelPolicy = signal<LevelingPolicy>({ ...DEFAULT_LEVELING_POLICY });
  readonly levelRunning = signal(false);
  readonly levelProgress = signal<LevelingProgress | null>(null);
  readonly levelOffset = signal(0);
  readonly editingContourKey = signal<string | null>(null);
  readonly contourDraftKind = signal<ContourKind>('flat');
  readonly contourDraftWeights = signal('1, 1, 1, 1');
  readonly contourDraftNormalized = signal(true);
  readonly contourOptions: ReadonlyArray<{ value: ContourKind; label: string }> = [
    { value: 'flat', label: 'Uniforme (flat)' },
    { value: 'ramp-up', label: 'Creciente (ramp-up)' },
    { value: 'ramp-down', label: 'Decreciente (ramp-down)' },
    { value: 'front-loaded', label: 'Carga inicial (front-loaded)' },
    { value: 'back-loaded', label: 'Carga final (back-loaded)' },
    { value: 'bell', label: 'Campana (bell)' },
    { value: 'custom', label: 'Personalizado (pesos)' },
  ];
  readonly hasAppliedLeveling = computed(() => {
    const p = this.plan();
    if (!p) return false;
    return Boolean(p.leveling?.entries.length || p.tasks.some((t) => t.leveledStart !== undefined || t.leveledEnd !== undefined));
  });
  private creationAttempt: { key: string; project: ChronosProject; operation: string } | null = null;
  private autoScrollRaf: number | null = null;
  private moveRaf: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private activeCleanup: (() => void) | null = null;

  readonly Math = Math;
  readonly Number = Number;
  readonly rowHeight = ROW_HEIGHT;
  readonly rhythm = RHYTHM;

  readonly displayColumns = computed<Column[]>(() =>
    this.store.interfaceLevel() === 'professional' ? this.preference().columns : [],
  );
  readonly leftPaneWidth = computed(() => this.preference().splitPx);
  readonly dataColWidth = computed(() => this.preference().colWidthPx);
  readonly leftAreaWidth = computed(() => this.leftPaneWidth() + this.displayColumns().length * this.dataColWidth());

  readonly order = computed<ViewRow[]>(() => {
    const plan = this.plan();
    if (!plan) return [];
    const term = this.filter().trim().toLowerCase();
    const onlyCrit = this.filterCritical();
    const onlyConf = this.filterConflict();
    const onlyMan = this.filterManual();
    const schedule = this.schedule();
    const issues = this.issueIds();
    const overloads = this.conflicted();
    const parentIds = this.parents();
    const collapsed = this.collapsedIds();

    const matches = (task: MinuteTask): boolean => {
      if (term && !`${task.code ?? ''} ${task.title} ${task.owner} ${this.recurrenceIndex().get(task.id)?.slot?.nominal ?? ''}`.toLowerCase().includes(term)) return false;
      if (onlyCrit && !schedule?.byTask.get(task.id)?.critical) return false;
      if (onlyConf && !issues.has(task.id) && !overloads.has(task.id)) return false;
      if (onlyMan && task.manual === null) return false;
      return true;
    };

    if (this.group() || this.sort() !== 'plan') {
      const by = this.sort();
      const rows = plan.tasks
        .filter(matches)
        .map((task) => ({ task, depth: 0, group: this.group() ? task.owner || 'Sin responsable' : undefined, hasChildren: parentIds.has(task.id), collapsed: false }));
      return rows.sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '', 'es') ||
        (by === 'title' ? a.task.title.localeCompare(b.task.title, 'es') :
          by === 'start' ? (schedule?.byTask.get(a.task.id)?.start ?? Infinity) - (schedule?.byTask.get(b.task.id)?.start ?? Infinity) : 0));
    }

    const filteringActive = Boolean(term || onlyCrit || onlyConf || onlyMan);
    const children = new Map<string | null, MinuteTask[]>();
    for (const task of plan.tasks) {
      const siblings = children.get(task.parentId) ?? [];
      siblings.push(task);
      children.set(task.parentId, siblings);
    }
    const result: ViewRow[] = [];
    const pending = (children.get(null) ?? []).map((task) => ({ task, depth: 0 })).reverse();
    while (pending.length) {
      const row = pending.pop()!;
      const hasChildren = parentIds.has(row.task.id);
      const isCollapsed = !filteringActive && collapsed.has(row.task.id);
      if (matches(row.task)) {
        result.push({ task: row.task, depth: row.depth, hasChildren, collapsed: isCollapsed });
      }
      if (!isCollapsed) {
        const items = children.get(row.task.id) ?? [];
        for (let i = items.length - 1; i >= 0; i--) pending.push({ task: items[i]!, depth: row.depth + 1 });
      }
    }
    return result;
  });

  readonly windowStart = computed(() => Math.max(0, Math.min(this.scrollRow() - 3, this.order().length - WINDOW_ROWS)));
  readonly visible = computed(() => this.order().slice(this.windowStart(), this.windowStart() + WINDOW_ROWS));
  readonly visibleIndexById = computed(() => new Map(this.visible().map((r, i) => [r.task.id, i])));

  readonly tickInstants = computed(() => {
    const zoom = this.preference().zoom;
    const [step, count] = ZOOM[zoom];
    const focus = this.offset() ?? this.schedule()?.start ?? 0;
    if (zoom === 'hour') return Array.from({ length: count + 1 }, (_, index) => focus + index * step);
    const clock = this.clock();
    const localDate = clock.localText(focus).slice(0, 10);
    const date = new Date(localDate + 'T00:00:00Z');
    const weekStart = zoom === 'week' ? (date.getUTCDay() + 6) % 7 : 0;
    if (zoom === 'month') date.setUTCDate(1);
    else date.setUTCDate(date.getUTCDate() - weekStart);
    return Array.from({ length: count + 1 }, (_, index) => {
      const civil = new Date(date);
      if (zoom === 'month') civil.setUTCMonth(civil.getUTCMonth() + index);
      else civil.setUTCDate(civil.getUTCDate() + (zoom === 'week' ? 7 : 1) * index);
      return clock.startOfCivilDay(civil.toISOString().slice(0, 10));
    });
  });

  readonly ticks = computed(() => {
    const clock = this.clock();
    const zoom = this.preference().zoom;
    return this.tickInstants().slice(0, -1).map((instant) => {
      const label = clock.localText(instant);
      return zoom === 'hour' ? label.slice(11) : label.slice(0, zoom === 'month' ? 7 : 10);
    });
  });

  readonly timelineWidth = computed(() => this.ticks().length * RHYTHM);
  readonly nonWorkingBands = computed(() => {
    const plan = this.plan();
    if (!plan || !this.preference().showNonWorking) return [];
    const inst = this.tickInstants();
    if (inst.length < 2) return [];
    return computeNonWorkingBands(plan, this.preference().zoom, inst[0]!, inst.at(-1)!, (m) => this.x(m), this.timelineWidth());
  });

  readonly visibleArrows = computed(() => {
    const plan = this.plan();
    const sched = this.schedule();
    if (!plan || !sched || !this.preference().showDependencies) return [];
    return computeVisibleDependencyArrows(
      plan.dependencies,
      this.visibleIndexById(),
      sched.byTask,
      ROW_HEIGHT,
      (m) => this.x(m),
      this.timelineWidth(),
      this.store.selectedTaskId(),
      this.selectedEdgeId(),
      this.taskTitleById(),
    );
  });

  readonly offWindowLinks = computed(() => {
    const plan = this.plan();
    if (!plan || !this.preference().showDependencies) return new Map<string, { pred: number; succ: number }>();
    return computeOffWindowLinkCounts(plan.dependencies, this.visibleIndexById());
  });

  readonly inspectorPredecessors = computed(() => {
    const t = this.selected();
    const plan = this.plan();
    return t && plan ? plan.dependencies.filter((d) => d.successorId === t.id) : [];
  });
  readonly inspectorSuccessors = computed(() => {
    const t = this.selected();
    const plan = this.plan();
    return t && plan ? plan.dependencies.filter((d) => d.predecessorId === t.id) : [];
  });
  readonly effectiveSelectionIds = computed(() => {
    const multi = this.selectedIds();
    if (multi.length) return multi;
    const single = this.store.selectedTaskId();
    return single ? [single] : [];
  });
  readonly hasActiveFilter = computed(() => Boolean(this.filter().trim() || this.filterCritical() || this.filterConflict() || this.filterManual()));
  readonly selectionScope = computed<SelectionScope>(() => {
    const totalIds = this.effectiveSelectionIds();
    const plan = this.plan();
    if (!plan || !totalIds.length) {
      return { totalIds, visibleIds: [], hiddenByFilterIds: [], hiddenByCollapseIds: [], outsideVirtualWindowIds: [] };
    }
    const orderSet = new Set(this.order().map((r) => r.task.id));
    const windowSet = this.visibleIndexById();
    const collapsed = this.collapsedIds();
    const filtering = this.hasActiveFilter();
    const byId = this.taskById();
    const isCollapsedHidden = (id: string): boolean => {
      if (filtering) return false;
      let cur = byId.get(id)?.parentId ?? null;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (collapsed.has(cur)) return true;
        cur = byId.get(cur)?.parentId ?? null;
      }
      return false;
    };
    const visibleIds: string[] = [];
    const hiddenByFilterIds: string[] = [];
    const hiddenByCollapseIds: string[] = [];
    const outsideVirtualWindowIds: string[] = [];
    for (const id of totalIds) {
      if (!byId.has(id)) continue;
      if (orderSet.has(id)) {
        visibleIds.push(id);
        if (!windowSet.has(id)) outsideVirtualWindowIds.push(id);
      } else if (isCollapsedHidden(id)) {
        hiddenByCollapseIds.push(id);
      } else {
        hiddenByFilterIds.push(id);
      }
    }
    return { totalIds, visibleIds, hiddenByFilterIds, hiddenByCollapseIds, outsideVirtualWindowIds };
  });
  readonly hiddenSelectionCount = computed(() => {
    const s = this.selectionScope();
    return s.hiddenByFilterIds.length + s.hiddenByCollapseIds.length;
  });

  constructor() {
    const unregister = this.store.registerHistoryHandler({
      canUndo: () => this.proHistory.status(this.store.activeProject()).canUndo,
      canRedo: () => this.proHistory.status(this.store.activeProject()).canRedo,
      undo: () => this.undo(),
      redo: () => this.redo(),
      clear: () => {
        const id = this.store.activeProjectId();
        if (id) this.proHistory.invalidate(id);
        this.syncHistorySignals();
      },
    });
    this.destroyRef.onDestroy(() => {
      unregister();
      this.stopActiveInteraction();
      this.levelingWorker.cancel();
    });

    let lastProjectId = '';
    effect(() => {
      const proj = this.store.activeProject();
      const id = proj?.id ?? '';
      if (id && id !== lastProjectId) {
        lastProjectId = id;
        this.offset.set(null);
        this.scrollRow.set(0);
        this.levelingWorker.cancel();
        this.levelRunning.set(false);
        this.levelProgress.set(null);
        this.level.set(null);
        this.conversion.set(null);
        this.directionPreview.set(null);
        this.selectedIds.set([]);
        this.selectedEdgeId.set(null);
        this.recurrenceOpen.set(false);
        this.collapsedIds.set(new Set(proj?.professionalPlan?.series?.map(s=>s.id)));
        this.bulkOpen.set(false);
        this.pasteOpen.set(false);
        this.pendingTemporal.set(null);
        this.pendingScopeAction.set(null);
        this.pendingDuplicate.set(null);
        this.splitPreview.set(null);
        this.editingCutId.set(null);
      }
      this.syncHistorySignals();
      if (id) {
        const note = this.proHistory.consumeInvalidationNotice(id);
        if (note) this.showInfo(note);
      }
    });
  }

  private syncHistorySignals(): void {
    const st = this.proHistory.status(this.store.activeProject());
    this.canUndo.set(st.canUndo);
    this.canRedo.set(st.canRedo);
    this.undoLabel.set(st.undoLabel);
    this.redoLabel.set(st.redoLabel);
    this.historyDepth.set(st.depth);
    this.store.refreshHistoryFlags();
  }

  value(event: Event): string { return (event.target as HTMLInputElement).value; }
  private data(event: SubmitEvent): FormData {
    event.preventDefault();
    return new FormData(event.currentTarget as HTMLFormElement);
  }
  date(value: number | null | undefined): string { return value == null ? '' : this.clock().localText(value); }
  shownDate(value: number | null | undefined): string { return this.date(value).replace('T', ' ') || '—'; }
  setReference(event: Event): void {
    try { this.reference.set(this.clock().parseLocal(this.value(event) + 'T12:00')); }
    catch (error) { this.showError(error); }
  }
  x(value: number): number {
    const instants = this.tickInstants();
    let index = 0;
    while (index < instants.length - 2 && instants[index + 1]! <= value) index++;
    const span = instants[index + 1]! - instants[index]!;
    return (index + (value - instants[index]!) / (span || 1)) * RHYTHM;
  }
  private deltaMinutesFromPx(dx: number): number {
    const instants = this.tickInstants();
    const totalMin = instants.at(-1)! - instants[0]!;
    const width = this.timelineWidth() || 1;
    return (dx / width) * totalMin;
  }
  duration(value: number | null | undefined): string {
    if (value == null) return '—';
    const unit = Math.abs(value) >= 60 ? 'h' : 'min';
    return `${new Intl.NumberFormat('es', { maximumFractionDigits: 2 }).format(unit === 'h' ? value / 60 : value)} ${unit}`;
  }
  taskStateLabel(task: MinuteTask): string {
    const obs = this.execution()?.get(task.id);
    if (obs?.progress?.state === 'done') return 'Terminada';
    if (obs?.progress?.state === 'active') return 'En curso';
    if (task.manual) return 'Manual';
    return 'Automática';
  }
  columnValue(task: MinuteTask, column: Column): string {
    const timing = this.schedule()?.byTask.get(task.id);
    switch (column) {
      case 'code': return task.code || '—';
      case 'duration': return timing ? this.duration(task.basis === 'working' && timing.workingMinutes !== null ? timing.workingMinutes : timing.elapsedMinutes) : this.duration(task.duration);
      case 'start': return this.shownDate(timing?.start);
      case 'end': return this.shownDate(timing?.end);
      case 'owner': return task.owner || '—';
      case 'work': return this.duration(timing?.workMinutes);
      case 'float': return this.duration(timing?.floatMinutes);
      case 'state': return this.taskStateLabel(task);
    }
  }
  private showError(error: unknown): void {
    this.infoBanner.set('');
    this.error.set(typeof error === 'string' ? error : error instanceof Error ? error.message : 'La operación no se pudo completar.');
  }
  private showInfo(msg: string): void {
    this.error.set('');
    this.infoBanner.set(msg);
  }
  private updatePreferences(patch: Partial<Preference>): void {
    const value = { ...this.preference(), ...patch };
    this.preference.set(value);
    try { localStorage.setItem('chronos-minute-view-v1', JSON.stringify(value)); } catch { /* Session-only fallback. */ }
  }
  changeZoom(event: Event): void { this.updatePreferences({ zoom: this.value(event) as Zoom }); }
  changeSnap(event: Event): void { this.updatePreferences({ snapMinutes: Number(this.value(event)) as SnapChoice }); }
  togglePref(key: 'showDependencies' | 'showCritical' | 'showNonWorking' | 'showToday'): void {
    this.updatePreferences({ [key]: !this.preference()[key] });
  }
  toggleColumn(column: Column): void {
    const before = this.preference().columns;
    this.updatePreferences({ columns: before.includes(column) ? before.filter((item) => item !== column) : [...before, column] });
  }
  setColumnWidthPreset(width: number): void { this.updatePreferences({ colWidthPx: width }); }
  fitProject(): void {
    const plan = this.plan();
    const sched = this.schedule();
    if (!plan || !sched || !plan.tasks.length) return;
    const span = sched.finish - sched.start;
    const target: Zoom = span <= 1440 ? 'hour' : span <= 14 * 1440 ? 'day' : span <= 70 * 1440 ? 'week' : 'month';
    this.updatePreferences({ zoom: target });
    this.offset.set(sched.start);
  }
  pan(direction: number): void {
    const instants = this.tickInstants();
    const half = Math.floor(instants.length / 2);
    this.offset.set(direction > 0 ? instants[half]! : instants[0]! - (instants[half]! - instants[0]!));
  }
  scroll(event: Event): void { this.scrollRow.set(Math.floor((event.target as HTMLElement).scrollTop / ROW_HEIGHT)); }
  listChange(viewport: HTMLElement): void { viewport.scrollTop = 0; this.scrollRow.set(0); }

  toggleCollapse(taskId: string): void {
    this.collapsedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  select(id: string, event?: MouseEvent): void {
    this.selectedEdgeId.set(null);
    this.error.set('');
    if (event?.shiftKey && this.selectionAnchorId()) {
      const rows = this.order();
      const a = rows.findIndex((r) => r.task.id === this.selectionAnchorId());
      const b = rows.findIndex((r) => r.task.id === id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        this.selectedIds.set(rows.slice(lo, hi + 1).map((r) => r.task.id));
        this.store.selectedTaskId.set(id);
        return;
      }
    }
    if (event && (event.ctrlKey || event.metaKey)) {
      const cur = new Set(this.selectedIds().length ? this.selectedIds() : (this.store.selectedTaskId() ? [this.store.selectedTaskId()!] : []));
      if (cur.has(id)) cur.delete(id);
      else cur.add(id);
      this.selectedIds.set([...cur]);
      this.selectionAnchorId.set(id);
      this.store.selectedTaskId.set(cur.has(id) ? id : ([...cur][0] ?? null));
      return;
    }
    this.store.selectedTaskId.set(id);
    this.selectedIds.set([id]);
    this.selectionAnchorId.set(id);
    this.splitPreview.set(null);
    this.editingCutId.set(null);
  }

  selectEdge(edgeId: string, event?: Event): void {
    event?.stopPropagation();
    this.selectedEdgeId.set(this.selectedEdgeId() === edgeId ? null : edgeId);
    const edge = this.plan()?.dependencies.find((e) => e.id === edgeId);
    if (edge) this.store.selectedTaskId.set(edge.successorId);
  }

  focusTask(taskId?: string): void {
    const id = taskId ?? this.store.selectedTaskId();
    const timing = id ? this.schedule()?.byTask.get(id) : null;
    if (!id || !timing) return;
    this.store.selectedTaskId.set(id);
    this.selectedIds.set([id]);
    const root=this.recurrenceIndex().get(id);
    if(root?.slot && this.collapsedIds().has(root.series.id)) this.toggleCollapse(root.series.id);
    this.offset.set(timing.start);
    const idx = this.order().findIndex((r) => r.task.id === id);
    const el = this.gridRef()?.nativeElement;
    if (el && idx >= 0) el.scrollTop = Math.max(0, (idx - 2) * ROW_HEIGHT);
  }

  onGridKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    const isTyping = Boolean(target?.matches('input, textarea, select'));
    if (event.key === 'Escape') {
      if (this.activeDragState || this.activeLinkDrag || this.linkDrag()) {
        event.preventDefault();
        this.stopActiveInteraction();
        this.showInfo('Edición cancelada.');
        return;
      }
      if (this.selectedEdgeId()) { this.selectedEdgeId.set(null); return; }
      if (this.bulkOpen()) { this.bulkOpen.set(false); return; }
      if (this.pasteOpen()) { this.pasteOpen.set(false); return; }
      return;
    }
    if (isTyping) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      void this.duplicateSelected();
      return;
    }
    if (event.key === 'Delete' && this.effectiveSelectionIds().length) {
      event.preventDefault();
      void this.deleteSelected();
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === 'ArrowRight') { event.preventDefault(); void this.indentSelected(); return; }
      if (event.key === 'ArrowLeft') { event.preventDefault(); void this.outdentSelected(); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); void this.moveSelected('up'); return; }
      if (event.key === 'ArrowDown') { event.preventDefault(); void this.moveSelected('down'); return; }
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = this.order();
      if (!rows.length) return;
      event.preventDefault();
      const curId = this.store.selectedTaskId();
      const curIdx = rows.findIndex((r) => r.task.id === curId);
      const nextIdx = Math.max(0, Math.min(rows.length - 1, curIdx + (event.key === 'ArrowDown' ? 1 : -1)));
      const nextId = rows[nextIdx]!.task.id;
      if (event.shiftKey && this.selectionAnchorId()) {
        const anchorIdx = rows.findIndex((r) => r.task.id === this.selectionAnchorId());
        const [lo, hi] = anchorIdx <= nextIdx ? [anchorIdx, nextIdx] : [nextIdx, anchorIdx];
        this.selectedIds.set(rows.slice(Math.max(0, lo), hi + 1).map((r) => r.task.id));
        this.store.selectedTaskId.set(nextId);
      } else {
        this.select(nextId);
      }
      const el = this.gridRef()?.nativeElement;
      if (el) {
        const top = nextIdx * ROW_HEIGHT;
        if (top < el.scrollTop) el.scrollTop = top;
        else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight - 36) el.scrollTop = top - el.clientHeight + 80;
      }
    }
  }

  // --------------------------------------------------- Resizable split pane
  startSplitResize(event: PointerEvent): void {
    event.preventDefault();
    const startX = event.clientX;
    const initial = this.preference().splitPx;
    const extraCols = this.displayColumns().length * this.dataColWidth();
    const gridEl = this.gridRef()?.nativeElement ?? null;
    const overlayEl = gridEl?.querySelector('.dep-overlay') as SVGElement | null;
    let currentSplit = initial;
    this.stopActiveInteraction();
    this.ngZone.runOutsideAngular(() => {
      const onMove = (ev: PointerEvent) => {
        currentSplit = Math.max(170, Math.min(520, Math.round(initial + (ev.clientX - startX))));
        if (gridEl) gridEl.style.setProperty('--split', `${currentSplit}px`);
        if (overlayEl) overlayEl.style.left = `${currentSplit + extraCols}px`;
      };
      const onUp = () => {
        this.stopActiveInteraction();
        this.ngZone.run(() => this.updatePreferences({ splitPx: currentSplit }));
      };
      const onCancel = () => {
        if (gridEl) gridEl.style.setProperty('--split', `${initial}px`);
        if (overlayEl) overlayEl.style.left = `${initial + extraCols}px`;
        this.stopActiveInteraction();
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        onCancel();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKey, true);
      this.activeCleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKey, true);
      };
    });
  }

  nudgeSplitPane(delta: number): void {
    this.updatePreferences({ splitPx: Math.max(170, Math.min(520, this.preference().splitPx + delta)) });
  }

  selectVisibleOnly(): void {
    const visible = this.selectionScope().visibleIds;
    this.selectedIds.set(visible);
    this.store.selectedTaskId.set(visible[0] ?? null);
  }
  clearSelection(): void {
    this.selectedIds.set([]);
    this.store.selectedTaskId.set(null);
    this.pendingScopeAction.set(null);
  }

  // --------------------------------------------------- Direct Gantt drag & resize
  private stampScope(el: Element, donor: Element): void {
    for (let i = 0; i < donor.attributes.length; i++) {
      const name = donor.attributes[i]!.name;
      if (name.startsWith('_ngcontent-')) {
        el.setAttribute(name, '');
        return;
      }
    }
  }

  startBarDrag(task: MinuteTask, mode: GanttDragMode, event: PointerEvent): void {
    if (event.button !== 0 || this.busy() || this.parents().has(task.id)) return;
    const sched = this.schedule();
    const timing = sched?.byTask.get(task.id);
    const plan = this.plan();
    if (!timing || !plan || !sched) return;
    event.preventDefault();
    event.stopPropagation();
    this.select(task.id);
    this.pendingTemporal.set(null);
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    const startX = event.clientX;
    const gridEl = this.gridRef()?.nativeElement;
    const startScrollLeft = gridEl?.scrollLeft ?? 0;
    // Build calendar/axis context ONCE per drag session (zero Intl.DateTimeFormat churn per pointermove!).
    const dragCtx = createTemporalEditContext(plan, sched, this.resourceById());
    const snap = this.preference().snapMinutes;
    const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(task.id)
      : task.id.replace(/["\\]/g, '\\$&');
    const rowSelector = `[data-task-id="${escapedId}"]`;
    let lastDeltaKey = '';
    let mountedTrack: HTMLElement | null = null;
    let barEl: HTMLElement | null = null;
    let reqEl: HTMLSpanElement | null = null;
    let ghostEl: HTMLSpanElement | null = null;
    let tipEl: HTMLSpanElement | null = null;

    const detachGhost = () => {
      barEl?.classList.remove('is-dragging');
      reqEl?.remove();
      ghostEl?.remove();
      barEl = null;
      reqEl = null;
      ghostEl = null;
      tipEl = null;
      mountedTrack = null;
    };

    const ensureGhost = (): boolean => {
      if (mountedTrack && mountedTrack.isConnected && ghostEl && tipEl) return true;
      detachGhost();
      const rowEl = gridEl?.querySelector(rowSelector) as HTMLElement | null;
      const trackEl = rowEl?.querySelector('.track') as HTMLElement | null;
      if (!trackEl) return false;
      mountedTrack = trackEl;
      barEl = (trackEl.querySelector('.bar-split') ?? trackEl.querySelector('.bar')) as HTMLElement | null;
      barEl?.classList.add('is-dragging');
      ghostEl = document.createElement('span');
      ghostEl.className = 'bar-ghost';
      ghostEl.setAttribute('aria-hidden', 'true');
      this.stampScope(ghostEl, trackEl);
      tipEl = document.createElement('span');
      tipEl.className = 'drag-tip';
      this.stampScope(tipEl, trackEl);
      ghostEl.appendChild(tipEl);
      trackEl.appendChild(ghostEl);
      return true;
    };

    const renderGhost = (state: DragState) => {
      if (!ensureGhost() || !mountedTrack || !ghostEl || !tipEl) return;
      if (state.hasMismatch) {
        if (!reqEl || !reqEl.isConnected) {
          reqEl = document.createElement('span');
          reqEl.className = 'bar-requested';
          reqEl.setAttribute('aria-hidden', 'true');
          this.stampScope(reqEl, mountedTrack);
          mountedTrack.insertBefore(reqEl, ghostEl);
        }
        const rx = this.x(state.requestedStart);
        reqEl.style.left = `${rx}px`;
        reqEl.style.width = `${Math.max(8, this.x(state.requestedEnd) - rx)}px`;
      } else if (reqEl) {
        reqEl.remove();
        reqEl = null;
      }
      const adjusted = !state.blockedReason && (state.hasMismatch || state.requiresConfirmation);
      ghostEl.className = state.blockedReason
        ? 'bar-ghost is-blocked'
        : adjusted
          ? 'bar-ghost is-adjusted'
          : 'bar-ghost';
      const gx = this.x(state.previewStart);
      ghostEl.style.left = `${gx}px`;
      ghostEl.style.width = `${Math.max(8, this.x(state.previewEnd) - gx)}px`;
      tipEl.textContent = state.blockedReason
        ? `⛔ ${state.blockedReason}`
        : `${state.hasMismatch ? 'Factible: ' : ''}${this.shownDate(state.previewStart)} → ${this.shownDate(state.previewEnd)} (${this.duration(state.previewDurationMin)})${state.requiresConfirmation ? ' · pedirá confirmar' : ''} · Esc cancela`;
    };

    const update = (clientX: number) => {
      const scrollDelta = (gridEl?.scrollLeft ?? 0) - startScrollLeft;
      const dx = (clientX - startX) + scrollDelta;
      const deltaMin = this.deltaMinutesFromPx(dx);
      const pv = previewGanttDrag(plan, task, timing, mode, deltaMin, snap, dragCtx);
      const key = `${pv.start}|${pv.end}|${pv.blockedReason ?? ''}|${pv.requiresConfirmation}`;
      if (key === lastDeltaKey) return;
      lastDeltaKey = key;
      const nextState: DragState = {
        taskId: task.id,
        mode,
        startX,
        currentDeltaMin: deltaMin,
        previewStart: pv.start,
        previewEnd: pv.end,
        previewDurationMin: pv.durationMinutes,
        requestedStart: pv.requestedStart,
        requestedEnd: pv.requestedEnd,
        hasMismatch: pv.hasMismatch,
        blockedReason: pv.blockedReason,
        requiresConfirmation: pv.requiresConfirmation,
        confirmationReasons: pv.confirmationReasons,
      };
      this.activeDragState = nextState;
      renderGhost(nextState);
    };

    this.stopActiveInteraction();
    this.ngZone.runOutsideAngular(() => {
      const tickAutoScroll = () => {
        if (!this.activeDragState || !gridEl) return;
        const rect = gridEl.getBoundingClientRect();
        const edge = 36;
        let scrolled = false;
        if (this.lastPointerX > rect.right - edge) { gridEl.scrollLeft += 12; scrolled = true; }
        else if (this.lastPointerX < rect.left + this.leftAreaWidth() + edge) { gridEl.scrollLeft -= 12; scrolled = true; }
        if (this.lastPointerY > rect.bottom - edge) { gridEl.scrollTop += 10; scrolled = true; }
        else if (this.lastPointerY < rect.top + edge) { gridEl.scrollTop -= 10; scrolled = true; }
        if (scrolled) update(this.lastPointerX);
        this.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
      };

      const onMove = (ev: PointerEvent) => {
        this.lastPointerX = ev.clientX;
        this.lastPointerY = ev.clientY;
        if (this.moveRaf === null) {
          this.moveRaf = requestAnimationFrame(() => {
            this.moveRaf = null;
            update(this.lastPointerX);
          });
        }
      };
      const onUp = () => {
        const state = this.activeDragState;
        const finalClientX = this.lastPointerX;
        this.stopActiveInteraction();
        if (!state) return;
        const scrollDelta = (gridEl?.scrollLeft ?? 0) - startScrollLeft;
        const finalDeltaMin = this.deltaMinutesFromPx((finalClientX - startX) + scrollDelta);
        if (Math.abs(finalDeltaMin) < 1 && state.previewStart === timing.start && state.previewEnd === timing.end) return;
        this.ngZone.run(() => {
          const cmd = dragTaskBarCommand(plan, task.id, timing, mode, finalDeltaMin, snap, this.resourceById(), { schedule: sched });
          if (!cmd.ok && cmd.evaluation?.ok && cmd.evaluation.requiresConfirmation) {
            this.error.set('');
            this.pendingTemporal.set({
              evaluation: cmd.evaluation,
              run: async () => {
                const confirmed = dragTaskBarCommand(plan, task.id, timing, mode, finalDeltaMin, snap, this.resourceById(), {
                  schedule: sched,
                  confirmSemanticChange: true,
                });
                this.pendingTemporal.set(null);
                await this.applyCommand(confirmed);
              },
            });
            return;
          }
          void this.applyCommand(cmd);
        });
      };
      const onCancel = (announce = false) => {
        this.stopActiveInteraction();
        if (announce) this.ngZone.run(() => this.showInfo('Edición cancelada.'));
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        onCancel(true);
      };
      const onCancelEvt = () => onCancel(false);
      update(event.clientX);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
      window.addEventListener('pointercancel', onCancelEvt);
      window.addEventListener('blur', onCancelEvt);
      window.addEventListener('keydown', onKey, true);
      this.autoScrollRaf = requestAnimationFrame(tickAutoScroll);
      this.activeCleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancelEvt);
        window.removeEventListener('blur', onCancelEvt);
        window.removeEventListener('keydown', onKey, true);
        if (this.moveRaf !== null) {
          cancelAnimationFrame(this.moveRaf);
          this.moveRaf = null;
        }
        if (this.autoScrollRaf !== null) {
          cancelAnimationFrame(this.autoScrollRaf);
          this.autoScrollRaf = null;
        }
        detachGhost();
        this.activeDragState = null;
      };
    });
  }
  async confirmPendingTemporal(): Promise<void> {
    const item = this.pendingTemporal();
    if (item) await item.run();
  }
  cancelPendingTemporal(): void {
    this.pendingTemporal.set(null);
  }
  async runPendingScope(mode: 'visible' | 'all'): Promise<void> {
    const pending = this.pendingScopeAction();
    if (!pending) return;
    const ids = mode === 'visible' ? pending.scope.visibleIds : pending.scope.totalIds;
    this.pendingScopeAction.set(null);
    if (!ids.length) {
      this.showInfo('No hay tareas visibles seleccionadas.');
      return;
    }
    await pending.run(ids);
  }
  async confirmDuplicate(includeDescendants: boolean): Promise<void> {
    const pending = this.pendingDuplicate();
    const plan = this.plan();
    this.pendingDuplicate.set(null);
    if (!pending || !plan) return;
    await this.applyCommand(duplicateTasksCommand(plan, pending.taskIds, { includeDescendants }));
  }

  // --------------------------------------------------- Direct drag-to-link
  startLinkDrag(task: MinuteTask, fromSide: 'start' | 'end', event: PointerEvent): void {
    if (event.button !== 0 || this.busy() || this.parents().has(task.id)) return;
    const timing = this.schedule()?.byTask.get(task.id);
    const rowIdx = this.visibleIndexById().get(task.id);
    if (!timing || rowIdx === undefined) return;
    event.preventDefault();
    event.stopPropagation();

    const x1 = this.x(fromSide === 'end' ? timing.end : timing.start);
    const y1 = rowIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
    const rowsHost = (event.currentTarget as HTMLElement).closest('.gantt-rows-host') as HTMLElement | null;
    const initial: LinkDragState = {
      fromTaskId: task.id,
      fromSide,
      x1,
      y1,
      x2: x1 + (fromSide === 'end' ? 18 : -18),
      y2: y1,
      hoverTaskId: null,
      hoverSide: null,
    };

    this.stopActiveInteraction();
    this.activeLinkDrag = initial;
    this.linkDrag.set(initial);

    let overlayEl: SVGElement | null = (rowsHost?.querySelector('.dep-overlay') as SVGElement | null) ?? null;
    let draftLine: SVGLineElement | null = (overlayEl?.querySelector('.dep-draft') as SVGLineElement | null) ?? null;
    let baseRect = overlayEl?.getBoundingClientRect() ?? null;

    this.ngZone.runOutsideAngular(() => {
      const onMove = (ev: PointerEvent) => {
        if (!this.activeLinkDrag) return;
        if (!overlayEl?.isConnected) {
          overlayEl = (rowsHost?.querySelector('.dep-overlay') as SVGElement | null) ?? null;
          draftLine = (overlayEl?.querySelector('.dep-draft') as SVGLineElement | null) ?? null;
          baseRect = overlayEl?.getBoundingClientRect() ?? null;
        }
        if (!baseRect) return;
        const x2 = ev.clientX - baseRect.left;
        const y2 = ev.clientY - baseRect.top;
        const targetEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-link-task-id]') as HTMLElement | null;
        const hoverTaskId = targetEl?.getAttribute('data-link-task-id') ?? null;
        const hoverSide = (targetEl?.getAttribute('data-link-side') as 'start' | 'end' | null) ?? null;
        this.activeLinkDrag = {
          ...this.activeLinkDrag,
          x2,
          y2,
          hoverTaskId: hoverTaskId && hoverTaskId !== task.id ? hoverTaskId : null,
          hoverSide,
        };
        if (draftLine) {
          draftLine.setAttribute('x2', String(x2));
          draftLine.setAttribute('y2', String(y2));
        }
      };
      const onUp = () => {
        const ld = this.activeLinkDrag;
        const plan = this.plan();
        this.stopActiveInteraction();
        if (!ld || !plan || !ld.hoverTaskId) return;
        const toSide = ld.hoverSide ?? 'start';
        const type: DependencyType =
          ld.fromSide === 'end' && toSide === 'start' ? 'FS' :
            ld.fromSide === 'start' && toSide === 'start' ? 'SS' :
              ld.fromSide === 'end' && toSide === 'end' ? 'FF' : 'SF';
        this.ngZone.run(() => {
          const cmd = addDependencyCommand(plan, {
            predecessorId: ld.fromTaskId,
            successorId: ld.hoverTaskId!,
            type,
            lag: 0,
            basis: 'working',
          });
          void this.applyCommand(cmd);
        });
      };
      const onCancel = () => {
        this.stopActiveInteraction();
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        this.stopActiveInteraction();
        this.ngZone.run(() => this.showInfo('Edición cancelada.'));
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKey, true);
      this.activeCleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKey, true);
        this.activeLinkDrag = null;
        this.ngZone.run(() => this.linkDrag.set(null));
      };
    });
  }

  private stopActiveInteraction(): void {
    const fn = this.activeCleanup;
    this.activeCleanup = null;
    if (fn) fn();
  }

  // --------------------------------------------------- Atomic Command Execution & Undo/Redo
  async applyCommand(result: CommandResult): Promise<boolean> {
    if (!result.ok) {
      this.showError(result.error);
      return false;
    }
    const base = this.store.activeProject();
    if (!base?.professionalPlan) return false;
    const patch = createPlanPatch(base.professionalPlan, result.plan, result.label);
    const saved = await this.savePlan(result.plan, patch, true);
    if (saved) {
      if (result.selectedTaskId !== undefined) {
        this.store.selectedTaskId.set(result.selectedTaskId);
        this.selectedIds.set(result.selectedTaskId ? [result.selectedTaskId] : []);
      }
      if (result.warnings.length) this.showInfo(result.warnings.join(' '));
      else this.infoBanner.set('');
    }
    return saved;
  }

  async savePlan(plan: ProfessionalPlan, patch?: ReturnType<typeof createPlanPatch>, planPrevalidated = false): Promise<boolean> {
    const base = this.store.activeProject();
    if (!base?.professionalPlan || this.busy()) return false;
    const calculated = plan.backward
      ? patch && textOnlyPatch(patch) ? this.schedule() : scheduleProfessional(plan)
      : null;
    if (calculated) {
      const issue = calculated.conflicts.find(c => c.severity === 'error');
      if (issue) { this.showError(issue.message); return false; }
    }
    const invalid = taskTransition(base.professionalPlan, plan, base.management);
    if (invalid) {
      this.showError(invalid);
      return false;
    }
    this.busy.set(true);
    this.error.set('');
    this.proHistory.beginInternalCommit(base.id, plan);
    try {
      const saved = await this.store.commitProjectUpdate(
        { ...base, professionalPlan: plan, startDate: new ProjectClock(plan.timeZone).localText(calculated?.start ?? plan.start).slice(0, 10) },
        false,
        undefined,
        planPrevalidated ? { trustedPlan: plan } : undefined,
      );
      if (saved) {
        const delta = patch ?? createPlanPatch(base.professionalPlan, plan, 'Actualizar planificación');
        const synced = this.store.activeProject();
        if (synced?.professionalPlan) {
          this.proHistory.record(base, delta, synced.professionalPlan, synced.revision, synced.lineage);
        }
        this.syncHistorySignals();
      } else {
        this.proHistory.cancelInternalCommit(base.id);
        this.syncHistorySignals();
        this.error.set(this.store.saveError() ?? 'Revisa el aviso de validación o guardado.');
      }
      return saved;
    } catch (error) {
      this.proHistory.cancelInternalCommit(base.id);
      this.syncHistorySignals();
      this.showError(error);
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async undo(): Promise<void> {
    const base = this.store.activeProject();
    if (!base?.professionalPlan || this.busy()) return;
    const stack = this.proHistory.ensureCoherent(base);
    if (!stack) {
      this.syncHistorySignals();
      return;
    }
    const patch = stack.commitUndo();
    if (!patch) return;
    this.syncHistorySignals();
    const restored = applyPlanPatch(base.professionalPlan, patch, 'undo');
    const invalid = taskTransition(base.professionalPlan, restored, base.management);
    if (invalid) {
      stack.revertUndo();
      this.syncHistorySignals();
      this.showError(invalid);
      return;
    }
    this.busy.set(true);
    this.proHistory.beginInternalCommit(base.id, restored);
    try {
      const ok = await this.store.commitProjectUpdate(
        { ...base, professionalPlan: restored, startDate: new ProjectClock(restored.timeZone).localText(restored.backward ? scheduleProfessional(restored).start : restored.start).slice(0, 10) },
        false,
      );
      if (!ok) {
        this.proHistory.cancelInternalCommit(base.id);
        stack.revertUndo();
        this.syncHistorySignals();
        this.showError(this.store.saveError() ?? 'No se pudo deshacer el cambio.');
      } else {
        const synced = this.store.activeProject();
        if (synced?.professionalPlan) {
          this.proHistory.syncAfterCommit(synced.id, synced.professionalPlan, synced.revision, synced.lineage);
        }
        this.syncHistorySignals();
        this.store.notify(`Deshecho: ${patch.label}`);
      }
    } finally {
      this.busy.set(false);
    }
  }

  async redo(): Promise<void> {
    const base = this.store.activeProject();
    if (!base?.professionalPlan || this.busy()) return;
    const stack = this.proHistory.ensureCoherent(base);
    if (!stack) {
      this.syncHistorySignals();
      return;
    }
    const patch = stack.commitRedo();
    if (!patch) return;
    this.syncHistorySignals();
    const reapplied = applyPlanPatch(base.professionalPlan, patch, 'redo');
    const invalid = taskTransition(base.professionalPlan, reapplied, base.management);
    if (invalid) {
      stack.revertRedo();
      this.syncHistorySignals();
      this.showError(invalid);
      return;
    }
    this.busy.set(true);
    this.proHistory.beginInternalCommit(base.id, reapplied);
    try {
      const ok = await this.store.commitProjectUpdate(
        { ...base, professionalPlan: reapplied, startDate: new ProjectClock(reapplied.timeZone).localText(reapplied.backward ? scheduleProfessional(reapplied).start : reapplied.start).slice(0, 10) },
        false,
      );
      if (!ok) {
        this.proHistory.cancelInternalCommit(base.id);
        stack.revertRedo();
        this.syncHistorySignals();
        this.showError(this.store.saveError() ?? 'No se pudo rehacer el cambio.');
      } else {
        const synced = this.store.activeProject();
        if (synced?.professionalPlan) {
          this.proHistory.syncAfterCommit(synced.id, synced.professionalPlan, synced.revision, synced.lineage);
        }
        this.syncHistorySignals();
        this.store.notify(`Rehecho: ${patch.label}`);
      }
    } finally {
      this.busy.set(false);
    }
  }

  // --------------------------------------------------- Creation / Conversion
  readonly directionPreview = signal<{
    costs?: string; base: ChronosProject; command: Extract<CommandResult, {ok:true}>;
    schedule: ReturnType<typeof scheduleProfessional>; changes: string[];
  } | null>(null);

  previewDirection(event: SubmitEvent): void {
    this.directionPreview.set(null);
    this.error.set('');
    const form = this.data(event);
    const base = this.store.activeProject();
    if (!base?.professionalPlan) return;
    const plan = base.professionalPlan;
    try {
      const readDate = (name: string, previous?: number) => {
        const text = String(form.get(name));
        return !form.has('later') && previous !== undefined && this.clock().localText(previous) === text ? previous :
          this.clock().parseLocal(text, form.has('later') ? 'later' : 'earlier');
      };
      const backward = form.get('direction') === 'backward'
        ? { finishBy: readDate('target', plan.backward?.finishBy), useStart: form.has('release') } : undefined;
      const command = directionCommand(plan, backward, readDate('origin', plan.start), form.has('adapt'));
      if (!command.ok) throw new Error(command.error);
      const schedule = scheduleProfessional(command.plan);
      const previous = this.schedule()!;
      const changed = new Set(command.affectedTaskIds);
      const changes = plan.tasks.flatMap(t => {
        const a = previous.byTask.get(t.id), b = schedule.byTask.get(t.id);
        return a?.start !== b?.start || a?.end !== b?.end || changed.has(t.id)
          ? [t.title + ' · ' + this.shownDate(a?.start) + ' → ' + this.shownDate(b?.start)
             + ' · fin ' + this.shownDate(b?.end)] : [];
      });
      const management = base.management;
      const estimate = (p: ProfessionalPlan, result: typeof schedule) => {
        if (!management || !result.valid) return 'sin cálculo';
        const { currency, statusAt } = management;
        const amount = projectEconomics(p, management, result, statusAt).estimate;
        return amount == null ? 'desconocido' : new Intl.NumberFormat('es', { style: 'currency', currency })
          .format(amount / 10 ** decimalPlaces(currency));
      };
      const costs = management ? estimate(plan, previous) + ' → ' + estimate(command.plan, schedule) : undefined;
      this.directionPreview.set({ base, command, schedule, changes, costs });
    } catch (e) { this.showError(e); }
  }

  async confirmDirection(): Promise<void> {
    const preview = this.directionPreview();
    if (!preview?.schedule.valid || this.busy()) return;
    if (preview.base !== this.store.activeProject()) {
      this.directionPreview.set(null);
      this.showError('El plan cambió. Vuelve a previsualizar la dirección.');
      return;
    }
    const delta = createPlanPatch(preview.base.professionalPlan!, preview.command.plan, preview.command.label);
    if (delta.approxBytes > HISTORY_MAX_BYTES) {
      this.showError('El cambio supera el límite de deshacer. Reduce el volumen de la conversión.');
      return;
    }
    if (await this.applyCommand(preview.command)) {
      this.directionPreview.set(null);
      this.offset.set(null);
    }
  }

  async makeProject(event: SubmitEvent): Promise<void> {
    const form = this.data(event);
    this.error.set('');
    try {
      const name = String(form.get('name'));
      const start = String(form.get('start'));
      const zone = String(form.get('zone'));
      const target = form.get('direction') === 'backward' ? String(form.get('target')) : '';
      const key = JSON.stringify([name, start, zone, target]);
      if (this.creationAttempt?.key !== key) {
        const project = createMinuteProject(name, target || start, zone);
        if (target) {
          const finishBy = new ProjectClock(zone).parseLocal(target);
          project.professionalPlan = { ...project.professionalPlan!, engine: 'working-minutes/v2', backward: { finishBy, useStart: false } };
        }
        this.creationAttempt = { key, project, operation: `op-${crypto.randomUUID()}` };
      }
      const attempt = this.creationAttempt;
      this.busy.set(true);
      await this.store.confirmReviewedProject(attempt.project, attempt.operation);
      this.creationAttempt = null;
      void this.router.navigateByUrl('/plan', { replaceUrl: true });
    } catch (error) { this.showError(error); }
    finally { this.busy.set(false); }
  }
  proposeConversion(event: SubmitEvent): void {
    const form = this.data(event);
    const base = this.store.activeProject();
    if (!base) return;
    this.error.set('');
    try {
      const proposal = previewMinuteConversion(base, String(form.get('zone')));
      const validated = validateProjectPayload(proposal.project);
      if (!validated.ok) throw new Error(validated.errors.join(' '));
      this.conversion.set({ ...proposal, project: validated.project, base });
    } catch (error) { this.showError(error); this.conversion.set(null); }
  }
  async confirmConversion(): Promise<void> {
    const preview = this.conversion();
    if (!preview || this.busy()) return;
    this.busy.set(true);
    try {
      const current = await this.store.refreshDocumentBase(preview.base);
      if (current.revision !== preview.base.revision) throw new Error('El original cambió. Vuelve a previsualizar la conversión.');
      this.conversion.set({ ...preview, base: current });
      await this.store.confirmReviewedProject(preview.project, `conversion-${preview.project.id}`);
    } catch (error) { this.showError(error); }
    finally { this.busy.set(false); }
  }

  // --------------------------------------------------- Inline & Form Commands
  private async updateTask(id: string, transform: (task: MinuteTask) => MinuteTask, label?: string): Promise<boolean> {
    const plan = this.plan();
    if (!plan) return false;
    return this.applyCommand(updateTaskCommand(plan, id, transform, label));
  }
  async inlineTitle(id: string, event: Event): Promise<void> {
    const title = this.value(event).trim();
    if (title === this.taskById().get(id)?.title) return;
    if (!(await this.updateTask(id, (task) => ({ ...task, title }), `Renombrar «${title}»`))) {
      (event.target as HTMLInputElement).value = this.taskById().get(id)?.title ?? title;
    }
  }
  async inlineCell(task: MinuteTask, column: Column, event: Event): Promise<void> {
    const raw = this.value(event).trim();
    const plan = this.plan();
    if (!plan) return;
    try {
      if (column === 'owner') {
        if (raw === task.owner) return;
        await this.updateTask(task.id, (t) => ({ ...t, owner: raw }));
      } else if (column === 'code') {
        if (raw === (task.code ?? '')) return;
        await this.updateTask(task.id, (t) => {
          const next = { ...t };
          if (raw) next.code = raw;
          else delete next.code;
          return next;
        });
      } else if (column === 'duration' && !this.parents().has(task.id)) {
        const mins = readDuration(raw, task.basis, plan, 'h');
        if (mins === task.duration) return;
        await this.updateTask(task.id, (t) => editTaskQuantity(t, 'duration', mins, this.resourceById()));
      }
    } catch (e) {
      this.showError(e);
      (event.target as HTMLInputElement).value = this.columnValue(task, column);
    }
  }
  async addTask(event: SubmitEvent, viewport: HTMLElement): Promise<void> {
    const form = this.data(event);
    const plan = this.plan()!;
    try {
      const length = timeMinutes(Number(form.get('length')), String(form.get('unit')) as TimeUnit, 'working', plan);
      const title = String(form.get('title')).trim();
      const task = emptyMinuteTask(crypto.randomUUID(), title, length);
      if (plan.backward) task.constraint.kind = 'ALAP';
      if (await this.applyCommand(addTaskCommand(plan, task))) {
        (event.target as HTMLFormElement).reset();
        this.filter.set('');
        this.filterCritical.set(false);
        this.filterConflict.set(false);
        this.filterManual.set(false);
        this.sort.set('plan');
        this.group.set(false);
        this.select(task.id);
        viewport.scrollTop = plan.tasks.length * ROW_HEIGHT;
      }
    } catch (error) { this.showError(error); }
  }
  saveTask(task: MinuteTask, event: SubmitEvent): void {
    const form = this.data(event);
    void this.updateTask(task.id, (current) => {
      const plan = this.plan()!;
      const get = (name: string) => String(form.get(name) ?? '').trim();
      const point = (name: string, previous: number | null | undefined) => {
        const entered = get(name);
        if (!entered) return null;
        return previous != null && entered === this.date(previous) ? previous : this.clock().parseLocal(entered);
      };
      if (this.parents().has(task.id)) return { ...current, owner: get('owner'), parentId: form.has('parent') ? get('parent') || null : current.parentId };
      const type = (get('type') || task.type) as MinuteTask['type'];
      const basis = (get('basis') || task.basis) as TimeBasis;
      const kind = (get('constraint') || (get('date') ? 'SNET' : 'ASAP')) as MinuteTask['constraint']['kind'];
      const constraint = form.has('date') ? { kind, at: ['ASAP', 'ALAP'].includes(kind) ? null : point('date', current.constraint.at) } : current.constraint;
      const manualStart = point('manualStart', current.manual?.start);
      const manualEnd = point('manualEnd', current.manual?.end);
      if ((manualStart === null) !== (manualEnd === null)) throw new Error('Indique las dos fechas manuales.');
      let next: MinuteTask = {
        ...current, owner: get('owner'), parentId: form.has('parent') ? get('parent') || null : current.parentId,
        calendarId: form.has('calendar') ? get('calendar') || null : current.calendarId,
        basis, type, work: type === 'fixed-duration' ? null : current.work, constraint,
        deadline: form.has('deadline') ? point('deadline', current.deadline) : current.deadline,
        manual: form.has('manualStart') ? (manualStart === null ? null : { start: manualStart, end: manualEnd! }) : current.manual,
        priority: form.has('priority') ? Number(get('priority')) : current.priority,
      };
      const targetDuration = readDuration(get('duration'), basis, plan, 'min');
      const editedWork = get('work') ? readDuration(get('work'), 'working', plan, 'min') : null;
      const durationChanged = targetDuration !== task.duration;
      const workChanged = editedWork !== null && (type !== task.type || editedWork !== (task.work ?? this.schedule()?.byTask.get(task.id)?.workMinutes));
      if (durationChanged && workChanged) throw new Error('Edita duración o trabajo por separado para aplicar la regla del tipo de tarea.');
      if (workChanged) next = editTaskQuantity(next, 'work', editedWork, this.resourceById());
      else if (durationChanged) next = editTaskQuantity(next, 'duration', targetDuration, this.resourceById());
      else if (type === 'fixed-work' && next.work === null) throw new Error('Indique el trabajo al elegir Trabajo fijo.');
      return next;
    });
  }

  // Hierarchy / Reorder / Duplicate / Delete / Bulk / Paste (V-05 scope-guarded + V-10 summary-aware)
  private guardHiddenSelection(kind: PendingScopeAction['kind'], label: string, run: (ids: string[]) => Promise<void>): boolean {
    const scope = this.selectionScope();
    if (scope.hiddenByFilterIds.length > 0 || scope.hiddenByCollapseIds.length > 0) {
      this.pendingScopeAction.set({ kind, label, scope, run });
      return true;
    }
    return false;
  }
  async indentSelected(): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    const exec = async (ids: string[]) => { await this.applyCommand(indentTasksCommand(plan, ids)); };
    if (this.guardHiddenSelection('indent', 'Aumentar sangría', exec)) return;
    await exec(this.effectiveSelectionIds());
  }
  async outdentSelected(): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    const exec = async (ids: string[]) => { await this.applyCommand(outdentTasksCommand(plan, ids)); };
    if (this.guardHiddenSelection('outdent', 'Reducir sangría', exec)) return;
    await exec(this.effectiveSelectionIds());
  }
  async moveSelected(direction: 'up' | 'down'): Promise<void> {
    const plan = this.plan();
    const id = this.store.selectedTaskId();
    if (!plan || !id) return;
    await this.applyCommand(moveTaskOrderCommand(plan, id, direction));
  }
  async duplicateSelected(): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    const exec = async (ids: string[]) => {
      const idSet = new Set(ids);
      const parents = this.parents();
      const summaryCount = ids.filter((id) => parents.has(id)).length;
      const expanded = expandWithDescendants(plan, ids);
      if (summaryCount > 0 && expanded.length > idSet.size) {
        this.pendingDuplicate.set({ taskIds: ids, summaryCount, expandedCount: expanded.length });
        return;
      }
      await this.applyCommand(duplicateTasksCommand(plan, ids));
    };
    if (this.guardHiddenSelection('duplicate', 'Duplicar', exec)) return;
    await exec(this.effectiveSelectionIds());
  }
  async deleteSelected(): Promise<void> {
    const plan = this.plan();
    const ids = this.effectiveSelectionIds();
    if (!plan || !ids.length) return;
    const exec = async (targetIds: string[]) => {
      if (targetIds.length === 1) {
        const task = this.taskById().get(targetIds[0]!);
        if (task) this.remove(task);
        return;
      }
      if (!window.confirm(`¿Retirar ${targetIds.length} tareas seleccionadas con sus asignaciones y dependencias? Las subtareas supervivientes subirán un nivel.`)) return;
      await this.applyCommand(deleteTasksCommand(plan, targetIds));
    };
    if (this.guardHiddenSelection('delete', 'Eliminar', exec)) return;
    await exec(ids);
  }
  async applyBulkEdit(event: SubmitEvent): Promise<void> {
    const form = this.data(event);
    const plan = this.plan();
    if (!plan) return;
    try {
      const patch: BulkTaskPatch = {};
      const owner = String(form.get('owner') ?? '').trim();
      const prio = String(form.get('priority') ?? '').trim();
      const basis = String(form.get('basis') ?? '');
      const type = String(form.get('type') ?? '');
      const durRaw = String(form.get('duration') ?? '').trim();
      const constraintKind = String(form.get('constraintKind') ?? '');
      if (form.has('applyOwner')) patch.owner = owner;
      if (prio) patch.priority = Number(prio);
      if (basis) patch.basis = basis as TimeBasis;
      if (type) patch.type = type as MinuteTask['type'];
      if (durRaw) patch.duration = readDuration(durRaw, (basis || 'working') as TimeBasis, plan, 'h');
      if (constraintKind) patch.constraintKind = constraintKind as 'ASAP' | 'ALAP';
      if (form.has('clearLevel')) patch.clearLeveledStart = true;
      const addRes = String(form.get('addResource') ?? '');
      if (addRes) patch.addAssignment = { resourceId: addRes, amount: Number(form.get('addAmount') || 100) };
      const remRes = String(form.get('removeResource') ?? '');
      if (remRes) patch.removeResourceId = remRes;
      const exec = async (ids: string[]) => {
        if (await this.applyCommand(updateTasksBatchCommand(plan, ids, patch, this.resourceById()))) {
          this.bulkOpen.set(false);
        }
      };
      if (this.guardHiddenSelection('bulk', 'Editar en bloque', exec)) return;
      await exec(this.effectiveSelectionIds());
    } catch (e) { this.showError(e); }
  }
  async applyPaste(): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    const parentId = this.pasteUnderSelected() ? (this.store.selectedTaskId() ?? null) : null;
    if (await this.applyCommand(pasteTabularTasksCommand(plan, this.pasteText(), { parentId }))) {
      this.pasteText.set('');
      this.pasteOpen.set(false);
    }
  }

  // Dependencies
  private readLinkLag(form: FormData, basis: TimeBasis, plan: ProfessionalPlan, predecessor: string): number {
    const row = this.schedule()?.byTask.get(predecessor);
    return readLag(String(form.get('lag') || '0'), basis, plan,
      row?.segments.reduce((n, segment) => n + segment.end - segment.start, 0));
  }
  addLink(taskId: string, event: SubmitEvent): void {
    const form = this.data(event);
    const plan = this.plan()!;
    try {
      const basis = (form.get('basis') ?? 'working') as TimeBasis;
      const predecessorId = String(form.get('predecessor'));
      const type = (form.get('type') ?? 'FS') as DependencyType;
      const lag = this.readLinkLag(form, basis, plan, predecessorId);
      void this.applyCommand(addDependencyCommand(plan, { predecessorId, successorId: taskId, type, lag, basis }));
    } catch (error) { this.showError(error); }
  }
  updateEdge(edge: MinuteDependency, event: SubmitEvent): void {
    const form = this.data(event);
    const plan = this.plan()!;
    try {
      const basis = (form.get('basis') ?? edge.basis) as TimeBasis;
      const type = (form.get('type') ?? edge.type) as DependencyType;
      const lag = this.readLinkLag(form, basis, plan, edge.predecessorId);
      void this.applyCommand(updateDependencyCommand(plan, edge.id, { type, lag, basis }));
    } catch (error) { this.showError(error); }
  }
  unlink(id: string): void {
    const plan = this.plan()!;
    if (this.selectedEdgeId() === id) this.selectedEdgeId.set(null);
    void this.applyCommand(removeDependencyCommand(plan, id));
  }

  // Assignments, Leveling, Baseline, Remove, Export
  assign(id: string, event: SubmitEvent): void {
    const form = this.data(event);
    const resourceId = String(form.get('resource'));
    const amount = Number(form.get('amount'));
    if (!this.resourceById().has(resourceId)) { this.error.set('Elige un recurso.'); return; }
    void this.updateTask(id, (task) => ({
      ...task, assignments: [...task.assignments.filter((entry) => entry.resourceId !== resourceId),
        { resourceId, amount, ignoreCalendar: form.has('ignore') }],
    }));
  }
  unassign(id: string, resourceId: string): void {
    void this.updateTask(id, (task) => ({ ...task, assignments: task.assignments.filter((entry) => entry.resourceId !== resourceId) }));
  }
  clearLevel(id: string): void {
    void this.updateTask(id, (task) => {
      const next = { ...task };
      delete next.leveledStart;
      delete next.leveledEnd;
      return next;
    }, 'Quitar ajuste de nivelación');
  }
  remove(task: MinuteTask): void {
    const plan = this.plan()!;
    if (!window.confirm(`¿Retirar «${task.title}» con sus asignaciones y dependencias? Las subtareas subirán un nivel.`)) return;
    void this.applyCommand(deleteTasksCommand(plan, [task.id]));
  }
  // Splits & explicit interruptions (CHR-204-C)
  splitEffectiveDuration(task: MinuteTask): number | null {
    return effectiveTaskDuration(task, this.resourceById());
  }
  splitSummaryFor(timing: { start: number; end: number; segments: readonly { start: number; end: number }[]; pauses?: readonly PauseSpan[] }): TaskSplitSummary {
    return splitSummary(timing);
  }
  pauseBasisLabel(basis: CutGap['basis']): string {
    if (basis === 'working') return 'Laborable';
    if (basis === 'elapsed') return 'Transcurrido';
    return 'Reanudar no antes de';
  }
  pauseLabel(pause: PauseSpan): string {
    const base = this.pauseBasisLabel(pause.basis);
    const span = `${this.shownDate(pause.start)} → ${this.shownDate(pause.end)} (${this.duration(pause.end - pause.start)})`;
    const extra = [
      pause.reason ? `Motivo: ${pause.reason}` : '',
      pause.overlapNonWorkingMinutes > 0 ? `Solape no lab.: ${pause.overlapNonWorkingMinutes} min` : '',
      pause.calendarWaitMinutes > 0 ? `Espera calendario: ${pause.calendarWaitMinutes} min` : '',
      pause.expired ? 'Fecha de reanudación ya superada' : '',
    ].filter(Boolean).join(' · ');
    return `Pausa explícita (${base}) · ${span}${extra ? ' · ' + extra : ''}`;
  }
  splitTimelineItems(timing: { segments: readonly { start: number; end: number }[]; pauses?: readonly PauseSpan[] }): Array<
    | { kind: 'segment'; index: number; start: number; end: number }
    | { kind: 'pause'; index: number; pause: PauseSpan }
  > {
    const pauses = timing.pauses ?? [];
    const items: Array<
      | { kind: 'segment'; index: number; start: number; end: number }
      | { kind: 'pause'; index: number; pause: PauseSpan }
    > = [];
    for (let i = 0; i < timing.segments.length; i++) {
      const seg = timing.segments[i]!;
      items.push({ kind: 'segment', index: i + 1, start: seg.start, end: seg.end });
      const pause = pauses[i];
      if (pause) items.push({ kind: 'pause', index: i + 1, pause });
    }
    return items;
  }
  private readCutGap(form: FormData, basis: CutGap['basis'], fallbackAt?: number): CutGap {
    if (basis === 'resumeNotBefore') {
      const atText = String(form.get('resumeAt') ?? '').trim();
      if (!atText) throw new Error('Indique una fecha y hora local de reanudación.');
      const at = fallbackAt !== undefined && this.date(fallbackAt) === atText ? fallbackAt : this.clock().parseLocal(atText);
      return { basis: 'resumeNotBefore', at };
    }
    const rawMin = Number(form.get('gapMinutes'));
    if (!Number.isInteger(rawMin) || rawMin < 1) throw new Error('La duración de la pausa debe ser un entero positivo de minutos.');
    return { basis, minutes: rawMin };
  }
  previewSplit(task: MinuteTask, event: SubmitEvent): void {
    const form = this.data(event);
    const plan = this.plan();
    const sched = this.schedule();
    if (!plan || !sched) return;
    this.error.set('');
    try {
      const after = Number(form.get('after'));
      const basis = (String(form.get('basis') ?? 'working') as CutGap['basis']);
      const gap = this.readCutGap(form, basis);
      const reason = String(form.get('reason') ?? '').trim();
      const command = splitTaskCommand(plan, task.id, { after, gap, ...(reason ? { reason } : {}) });
      if (!command.ok) {
        this.splitPreview.set(null);
        this.showError(command.error);
        return;
      }
      const preview = previewSplitConsequences(plan, sched, task.id, command);
      if (!preview.ok) {
        this.splitPreview.set(null);
        this.showError(preview.error);
        return;
      }
      this.splitPreview.set({ taskId: task.id, command, preview });
    } catch (err) {
      this.splitPreview.set(null);
      this.showError(err);
    }
  }
  async confirmSplit(): Promise<void> {
    const pending = this.splitPreview();
    if (!pending || this.busy() || !pending.preview.scheduleValid) return;
    if (await this.applyCommand(pending.command)) {
      this.splitPreview.set(null);
    }
  }
  startEditCut(cut: TaskCut): void {
    this.editingCutId.set(cut.id);
    this.editingCutBasis.set(cut.gap.basis);
  }
  async saveCut(task: MinuteTask, cut: TaskCut, event: SubmitEvent): Promise<void> {
    const form = this.data(event);
    const plan = this.plan();
    if (!plan) return;
    this.error.set('');
    try {
      const after = Number(form.get('after'));
      const basis = (String(form.get('basis') ?? cut.gap.basis) as CutGap['basis']);
      const fallbackAt = cut.gap.basis === 'resumeNotBefore' ? cut.gap.at : undefined;
      const gap = this.readCutGap(form, basis, fallbackAt);
      const reason = String(form.get('reason') ?? '').trim();
      if (await this.applyCommand(updateTaskCutCommand(plan, task.id, cut.id, { after, gap, reason }))) {
        this.editingCutId.set(null);
        this.splitPreview.set(null);
      }
    } catch (err) {
      this.showError(err);
    }
  }
  async removeCut(task: MinuteTask, cutId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    if (await this.applyCommand(removeTaskCutCommand(plan, task.id, cutId))) {
      this.editingCutId.set(null);
      this.splitPreview.set(null);
    }
  }
  async joinAllCuts(task: MinuteTask): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    if (!window.confirm(`¿Unir todos los tramos y eliminar todas las pausas de «${task.title}»?`)) return;
    if (await this.applyCommand(joinAllCutsCommand(plan, task.id))) {
      this.editingCutId.set(null);
      this.splitPreview.set(null);
    }
  }

  captureBaseline(): void {
    const plan = this.plan();
    const schedule = this.schedule();
    if (!plan || !schedule?.valid) return;
    if (plan.baseline && !window.confirm('¿Sustituir la línea base temporal actual?')) return;
    const nextPlan: ProfessionalPlan = {
      ...plan,
      baseline: {
        name: 'Línea base temporal',
        capturedAt: new Date().toISOString(),
        entries: [...schedule.byTask.values()].map(({ taskId, start, end, segments }) => ({
          taskId,
          start,
          end,
          ...(segments.length > 1 ? { segments: segments.map((s) => ({ start: s.start, end: s.end })) } : {}),
        })),
      },
    };
    void this.savePlan(nextPlan, createPlanPatch(plan, nextPlan, 'Capturar línea base temporal'));
  }
  levelStatusLabel(status: LevelingStatus): string {
    switch (status) {
      case 'optimal-proven': return '✓ Óptimo demostrado';
      case 'feasible-heuristic': return '✓ Factible (heurística)';
      case 'partial-residual': return '◐ Parcial (quedan residuos)';
      case 'infeasible-under-policy': return '⛔ Inviable bajo esta política';
      case 'budget-exhausted': return '⏱ Búsqueda agotada (límite)';
      case 'cancelled': return '⊘ Cancelada';
      default: return '⚠ Sin solución encontrada';
    }
  }
  formatMoneyMinor(minor: number | null | undefined, currency: string): string {
    if (minor == null) return 'Desconocido';
    return new Intl.NumberFormat('es', { style: 'currency', currency }).format(minor / 10 ** decimalPlaces(currency));
  }
  cutOriginLabel(cut: TaskCut): string {
    if (!cut.origin || cut.origin.kind === 'user') return 'Manual';
    return cut.origin.modifiedByUser ? 'Nivelación (editado)' : 'Nivelación';
  }
  async convertCutToUser(task: MinuteTask, cutId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    if (await this.applyCommand(convertCutToUserCommand(plan, task.id, cutId))) {
      this.showInfo('Pausa convertida a manual; quedará protegida frente a «Quitar nivelación».');
    }
  }
  contourLabel(contour?: ResourceContour): string {
    if (!contour || isFlatContour(contour)) return 'Uniforme';
    const found = this.contourOptions.find((o) => o.value === contour.kind);
    return found ? found.label : contour.kind;
  }
  openContourEditor(task: MinuteTask, resourceId: string): void {
    const key = `${task.id}:${resourceId}`;
    if (this.editingContourKey() === key) {
      this.editingContourKey.set(null);
      return;
    }
    const asg = task.assignments.find((a) => a.resourceId === resourceId);
    const cur = asg?.contour;
    this.contourDraftKind.set(cur?.kind ?? 'flat');
    this.contourDraftWeights.set(cur?.weights?.join(', ') ?? '1, 1, 1, 1');
    this.contourDraftNormalized.set(cur?.normalized !== false);
    this.editingContourKey.set(key);
  }
  contourMetricsFor(task: MinuteTask, resourceId: string): {
    meanPct: number;
    peakPct: number;
    totalWorkHours: number;
    capacityPct: number;
    hidesOverload: boolean;
    normalized: boolean;
    isCustom: boolean;
  } | null {
    const plan = this.plan();
    const asg = task.assignments.find((a) => a.resourceId === resourceId);
    const res = this.resourceById().get(resourceId);
    if (!plan || !asg || !res || res.kind === 'material') return null;
    const eff = effectiveTaskDuration(task, new Map(plan.resources.map((r) => [r.id, { kind: r.kind }])));
    if (!eff || eff <= 0) return null;
    const summary = summarizeContour(asg.amount, eff, asg.contour);
    const capPct = res.capacityPct ?? 100;
    return {
      meanPct: +summary.meanAmountPct.toFixed(1),
      peakPct: +summary.peakAmountPct.toFixed(1),
      totalWorkHours: +(summary.totalWorkMinutes / 60).toFixed(2),
      capacityPct: capPct,
      hidesOverload: contourHidesOverload(asg, eff, capPct),
      normalized: asg.contour?.normalized !== false,
      isCustom: asg.contour?.kind === 'custom',
    };
  }
  async saveContour(task: MinuteTask, resourceId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    const kind = this.contourDraftKind();
    let nextContour: ResourceContour | undefined;
    if (kind === 'flat') {
      nextContour = undefined;
    } else if (kind === 'custom') {
      const parsed = this.contourDraftWeights()
        .split(/[\s,;]+/)
        .filter(Boolean)
        .map((s) => Number(s));
      if (!parsed.length || parsed.some((n) => !Number.isFinite(n) || n < 0)) {
        this.showError(new Error('Introduce pesos numéricos >= 0 separados por comas (p. ej. 0.5, 1.5, 1.5, 0.5).'));
        return;
      }
      nextContour = { kind: 'custom', weights: parsed, normalized: this.contourDraftNormalized() };
    } else {
      nextContour = { kind, normalized: this.contourDraftNormalized() };
    }
    if (await this.applyCommand(setAssignmentContourCommand(plan, task.id, resourceId, nextContour))) {
      this.editingContourKey.set(null);
      this.showInfo(nextContour ? `Perfil «${this.contourLabel(nextContour)}» aplicado.` : 'Perfil restablecido a uniforme.');
    }
  }
  async resetContour(task: MinuteTask, resourceId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    if (await this.applyCommand(setAssignmentContourCommand(plan, task.id, resourceId, undefined))) {
      this.editingContourKey.set(null);
      this.showInfo('Perfil restablecido a uniforme.');
    }
  }
  proposedAutoCuts(proposal: LevelingProposal): Array<{ taskTitle: string; cutId: string; after: number; gapLabel: string; reason: string }> {
    const out: Array<{ taskTitle: string; cutId: string; after: number; gapLabel: string; reason: string }> = [];
    for (const dec of proposal.decisions) {
      if (!dec.createdCutIds?.length) continue;
      const task = proposal.plan.tasks.find((t) => t.id === dec.taskId);
      if (!task?.cuts?.length) continue;
      for (const cid of dec.createdCutIds) {
        const cut = task.cuts.find((c) => c.id === cid);
        if (!cut) continue;
        const gapLabel = cut.gap.basis === 'resumeNotBefore'
          ? `reanudar ${this.shownDate(cut.gap.at)}`
          : `${cut.gap.minutes} min (${this.pauseBasisLabel(cut.gap.basis)})`;
        out.push({ taskTitle: task.title, cutId: cid, after: cut.after, gapLabel, reason: cut.origin?.kind === 'leveling' ? cut.origin.reason : (cut.reason ?? dec.reason) });
      }
    }
    return out;
  }
  updateLevelPolicy(patch: Partial<LevelingPolicy>): void {
    this.levelPolicy.update((cur) => ({ ...cur, ...patch }));
  }
  toggleLevelResource(resourceId: string): void {
    const plan = this.plan();
    if (!plan) return;
    const renewableIds = plan.resources.filter((r) => r.kind !== 'material').map((r) => r.id);
    const cur = this.levelPolicy().selectedResourceIds ?? renewableIds;
    const next = cur.includes(resourceId) ? cur.filter((id) => id !== resourceId) : [...cur, resourceId];
    this.updateLevelPolicy({ selectedResourceIds: next.length === renewableIds.length ? null : next });
  }
  toggleProtectTask(taskId: string): void {
    const cur = this.levelPolicy().protectedTaskIds;
    this.updateLevelPolicy({
      protectedTaskIds: cur.includes(taskId) ? cur.filter((id) => id !== taskId) : [...cur, taskId],
    });
  }
  setLevelWindow(edge: 'start' | 'end', raw: string): void {
    const cur = this.levelPolicy().window;
    if (!raw.trim()) {
      if (edge === 'start' && !cur?.end) this.updateLevelPolicy({ window: null });
      else if (edge === 'end' && !cur?.start) this.updateLevelPolicy({ window: null });
      return;
    }
    try {
      const m = this.clock().parseLocal(raw.trim());
      const start = edge === 'start' ? m : (cur?.start ?? m);
      const end = edge === 'end' ? m : (cur?.end ?? m + 1440);
      this.updateLevelPolicy({ window: end > start ? { start, end } : null });
    } catch (e) { this.showError(e); }
  }
  cancelLevelSearch(): void {
    this.levelingWorker.cancel();
    this.levelRunning.set(false);
    this.levelProgress.set(null);
    this.showInfo('Búsqueda de nivelación cancelada. El plan permanece sin cambios.');
  }
  async proposeLevel(): Promise<void> {
    const base = this.store.activeProject();
    if (!base?.professionalPlan || this.store.saveState() !== 'saved' || this.levelRunning()) return;
    this.error.set('');
    this.infoBanner.set('');
    this.levelOffset.set(0);
    this.level.set(null);
    this.levelRunning.set(true);
    const runId = `lvl-${crypto.randomUUID()}`;
    const expectedRev = base.revision ?? 0;
    const expectedLineage = base.lineage;
    try {
      const proposal = await this.levelingWorker.run({
        runId,
        sourceRevision: expectedRev,
        sourceLineage: expectedLineage,
        plan: base.professionalPlan,
        management: base.management,
        policy: this.levelPolicy(),
        onProgress: (p) => this.levelProgress.set(p),
      });
      const current = this.store.activeProject();
      if (!current || current.id !== base.id || current.revision !== expectedRev || current.lineage !== expectedLineage) {
        this.showInfo('Se descartó la propuesta porque el proyecto cambió durante el cálculo.');
        return;
      }
      this.level.set({ base, preview: proposal, operation: `op-${crypto.randomUUID()}` });
    } catch (error) {
      if (error instanceof Error && error.message === 'LEVELING_CANCELLED') return;
      this.showError(error);
    } finally {
      this.levelRunning.set(false);
      this.levelProgress.set(null);
    }
  }
  async applyLevel(): Promise<void> {
    const level = this.level();
    if (!level || !level.preview.changes.length || this.busy()) return;
    const current = this.store.activeProject();
    if (!current || current.id !== level.base.id || current.revision !== level.base.revision || current.lineage !== level.base.lineage) {
      this.level.set(null);
      this.showError('El proyecto cambió desde que se generó la propuesta. Vuelve a calcular la nivelación.');
      return;
    }
    const cmd = applyLevelingCommand(current.professionalPlan!, level.preview, {
      currentRevision: current.revision,
      expectedRevision: level.base.revision,
    });
    if (!cmd.ok) { this.showError(cmd.error); return; }
    this.busy.set(true);
    try {
      const patch = createPlanPatch(level.base.professionalPlan!, cmd.plan, cmd.label);
      await this.store.confirmReviewedProject(
        { ...level.base, professionalPlan: cmd.plan },
        level.operation,
        level.base,
        { skipHistoryInvalidation: true },
      );
      const synced = this.store.activeProject();
      if (synced?.professionalPlan) {
        this.proHistory.record(level.base, patch, synced.professionalPlan, synced.revision, synced.lineage);
      }
      this.syncHistorySignals();
      this.level.set(null);
      if (cmd.warnings.length) this.showInfo(cmd.warnings.join(' '));
    } catch (error) { this.showError(error); }
    finally { this.busy.set(false); }
  }
  async clearAllLeveling(): Promise<void> {
    const plan = this.plan();
    if (!plan || this.busy()) return;
    if (!window.confirm('¿Quitar los ajustes introducidos por la nivelación? Las pausas manuales y restricciones del usuario se conservarán.')) return;
    const cmd = clearLevelingCommand(plan, { forceAll: !plan.leveling });
    if (await this.applyCommand(cmd)) this.level.set(null);
  }
  excess(analysis: LevelingPreview['before']): number {
    return analysis.resources.reduce((sum, item) => sum + item.excessMinutes, 0);
  }
  overloadCount(analysis: LevelingPreview['before']): number {
    return analysis.resources.reduce((sum, item) => sum + item.intervals.filter(isOverload).length, 0);
  }

  // --- CHR-205-C: RBS CRUD with Undo/Redo support ---
  private async commitRbsPlan(nextPlan: ProfessionalPlan, label: string): Promise<void> {
    const prev = this.plan();
    if (!prev || this.busy()) return;
    const patch = createPlanPatch(prev, nextPlan, label);
    await this.savePlan(nextPlan, patch, false);
  }
  toggleRbsCollapse(groupId: string): void {
    const next = new Set(this.rbsCollapsed());
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    this.rbsCollapsed.set(next);
  }
  async createRbsGroup(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const plan = this.plan();
    const name = this.rbsNewName().trim();
    if (!plan || !name) return;
    try {
      const id = `rbs-${crypto.randomUUID().slice(0, 8)}`;
      const next = addResourceGroup(plan, { id, name, parentId: this.rbsNewParentId() || null });
      this.rbsNewName.set('');
      this.rbsNewParentId.set('');
      await this.commitRbsPlan(next, `Crear grupo RBS «${name}»`);
    } catch (e) { this.showError(e); }
  }
  startRenameRbsGroup(groupId: string, currentName: string): void {
    this.rbsRenameId.set(groupId);
    this.rbsRenameText.set(currentName);
  }
  async confirmRenameRbsGroup(): Promise<void> {
    const plan = this.plan();
    const id = this.rbsRenameId();
    const name = this.rbsRenameText().trim();
    if (!plan || !id || !name) return;
    try {
      const next = updateResourceGroup(plan, id, { name });
      this.rbsRenameId.set(null);
      await this.commitRbsPlan(next, `Renombrar grupo RBS a «${name}»`);
    } catch (e) { this.showError(e); }
  }
  async duplicateRbsGroup(groupId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    try {
      const res = duplicateResourceGroupStructure(plan, groupId, (_orig, i) => `rbs-${crypto.randomUUID().slice(0, 6)}-${i}`);
      await this.commitRbsPlan(res.plan, 'Duplicar grupo RBS');
    } catch (e) { this.showError(e); }
  }
  async confirmDeleteRbsGroup(): Promise<void> {
    const plan = this.plan();
    const id = this.rbsDeleteId();
    if (!plan || !id) return;
    try {
      const next = deleteResourceGroup(plan, id, this.rbsDeleteMode());
      this.rbsDeleteId.set(null);
      if (this.histScope() === `grp:${id}`) this.histScope.set('');
      await this.commitRbsPlan(next, 'Eliminar grupo RBS');
    } catch (e) { this.showError(e); }
  }
  async moveResourceRbs(resourceId: string, groupId: string): Promise<void> {
    const plan = this.plan();
    if (!plan) return;
    try {
      const next = moveResourceToGroup(plan, resourceId, groupId || null);
      await this.commitRbsPlan(next, 'Reubicar recurso en RBS');
    } catch (e) { this.showError(e); }
  }
  openHistForScope(scope: string): void {
    this.histScope.set(scope);
    this.histSelectedBucket.set(null);
    this.histPanel.set(true);
  }
  selectedBucketDetail(): TimeBucket | null {
    const idx = this.histSelectedBucket();
    const list = this.visibleHistBuckets();
    if (idx === null || idx < 0 || idx >= list.length) return null;
    return list[idx]!;
  }
  bucketUtilLabel(pct: number | null): string {
    return pct === null ? 'Sin capacidad' : `${pct.toFixed(1)} %`;
  }
  histBarPct(value: number): number {
    const max = this.histPeakScale();
    return max > 0 ? Math.min(100, (value / max) * 100) : 0;
  }
  async runLevelComparison(): Promise<void> {
    const base = this.store.activeProject();
    if (!base?.professionalPlan || this.levelComparing() || this.levelRunning()) return;
    this.error.set('');
    this.levelComparing.set(true);
    try {
      const comparison = await this.levelingWorker.compare({
        runId: `cmp-${crypto.randomUUID()}`,
        sourceRevision: base.revision ?? 0,
        sourceLineage: base.lineage,
        plan: base.professionalPlan,
        management: base.management,
        policy: this.levelPolicy(),
      });
      if (this.store.activeProject()?.id !== base.id || (this.store.activeProject()?.revision ?? 0) !== (base.revision ?? 0)) {
        return;
      }
      this.levelComparison.set(comparison);
      this.showInfo(comparison.summary);
    } catch (e) {
      if (e instanceof Error && e.message === 'LEVELING_CANCELLED') return;
      this.showError(e);
    } finally {
      this.levelComparing.set(false);
    }
  }
  adoptLevelAlternative(key: 'no-splits' | 'with-splits'): void {
    const base = this.store.activeProject();
    const cmp = this.levelComparison();
    if (!base || !cmp) return;
    const alt = cmp.alternatives.find((a) => a.key === key);
    if (!alt) return;
    this.levelOffset.set(0);
    this.level.set({ base, preview: alt.proposal, operation: `op-${crypto.randomUUID()}` });
  }
  exportJson(): void {
    const project = this.store.activeProject();
    if (project?.professionalPlan) triggerDownload(new Blob([exportProjectJson(project)], { type: 'application/json' }), 'chronos-plan-por-minutos.json');
  }
}
