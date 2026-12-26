import type { ProfessionalPlan } from './professional-types.js';
import type { Management } from './management-types.js';

export type DependencyType = 'FS' | 'SS' | 'FF' | 'SF';

export type TaskStatus = 'not-started' | 'in-progress' | 'completed' | 'blocked';

export type TaskPriority = 'low' | 'medium' | 'high' | 'critical';

export type ProjectStatus = 'active' | 'on-hold' | 'completed' | 'archived';

export type ProjectCategory = 'professional' | 'academic' | 'quick-gantt' | 'simulation';

export type AcademicTaskType =
  | 'general'
  | 'exam'
  | 'practice'
  | 'delivery'
  | 'study'
  | 'group-session';

export type KanbanColumnId =
  | 'backlog'
  | 'todo'
  | 'in-progress'
  | 'review'
  | 'done';

export type ResponsibilityRole = 'R' | 'A' | 'C' | 'I';

export interface PertEstimate {
  optimisticDays: number;
  likelyDays: number;
  pessimisticDays: number;
}

export interface AcademicSubject {
  id: string;
  code: string;
  name: string;
  credits: number;
  term: string;
  colorTag: string;
  tutorName: string;
}

export interface HolidayDef {
  date: string; // YYYY-MM-DD
  name: string;
}

export interface WorkCalendar {
  dayMode?: 'working' | 'calendar'; // 'working' = configurable workdays/holidays; 'calendar' = 7d natural days
  workingDays: number[]; // 0=Sunday .. 6=Saturday, e.g. [1,2,3,4,5]
  holidays: HolidayDef[];
  hoursPerDay: number;
}

export interface Phase {
  id: string;
  name: string;
  order: number;
  colorTag: string;
}

export interface TaskItem {
  id: string;
  code: string;
  title: string;
  phaseId: string;
  parentId: string | null;
  durationDays: number; // 0 for milestone, >=1 for leaf work task
  effortHours: number;
  progress: number; // 0..100
  status: TaskStatus;
  priority: TaskPriority;
  isMilestone: boolean;
  constraintStartDate: string | null; // SNET YYYY-MM-DD
  deadlineDate: string | null; // YYYY-MM-DD
  ownerName: string;
  tags: string[];
  notes: string;
  order: number;
  pert: PertEstimate | null;
  academicType: AcademicTaskType;
  subjectId: string | null;
  kanbanColumn: KanbanColumnId;
  responsibilityRole: ResponsibilityRole;
}

export interface DependencyEdge {
  id: string;
  predecessorId: string;
  successorId: string;
  type: DependencyType;
  lagDays: number; // positive = lag, negative = lead
}

export interface ResourceDef {
  id: string;
  name: string;
  role: string;
  kind: 'human' | 'material';
  dailyCapacityHours: number;
  unavailableDates: string[]; // YYYY-MM-DD
  userHourlyCost: number | null; // user-entered only; never fabricated
  colorTag: string;
}

export interface TaskAssignment {
  id: string;
  taskId: string;
  resourceId: string;
  allocationPct: number; // 0..300
}

export interface BaselineTaskEntry {
  taskId: string;
  startDate: string;
  endDate: string;
  durationDays: number;
  progress: number;
}

export interface BaselineSnapshot {
  id: string;
  name: string;
  createdAt: string;
  entries: BaselineTaskEntry[];
}

export interface ChangeLogEntry {
  id: string;
  timestamp: string;
  action: string;
  summary: string;
}

export interface ChronosProject {
  id: string;
  /** Omitted by v1 projects. Version 2 adds document provenance and the simulation category. */
  modelVersion?: 2 | 3 | 4;
  professionalPlan?: ProfessionalPlan;
  management?: Management;
  /** SQLite revision. Local drafts and older exports can omit it. */
  revision?: number;
  /** Opaque identity of the stored base (server-managed). Changes when the project is restored or re-created. */
  lineage?: string;
  name: string;
  code: string;
  category: ProjectCategory;
  isDemo?: boolean;
  objective: string;
  description: string;
  status: ProjectStatus;
  startDate: string; // YYYY-MM-DD
  calendar: WorkCalendar;
  phases: Phase[];
  subjects: AcademicSubject[];
  tasks: TaskItem[];
  dependencies: DependencyEdge[];
  resources: ResourceDef[];
  assignments: TaskAssignment[];
  baselines: BaselineSnapshot[];
  activeBaselineId: string | null;
  changeLog: ChangeLogEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledTask {
  taskId: string;
  isSummary: boolean;
  earlyStartWork: number;
  earlyFinishWork: number;
  lateStartWork: number;
  lateFinishWork: number;
  totalFloatDays: number;
  freeFloatDays: number;
  isCritical: boolean;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD (inclusive visual finish day)
  durationDays: number;
  progress: number;
  effortHours: number;
  deadlineMissed: boolean;
  pertExpectedDays: number | null;
  pertVariance: number | null;
  pertStdDev: number | null;
  /**
   * Milestones are instants on a boundary between days. 'finish' = dated at the close of the previous
   * working day (it follows a finish, FS/FF); 'start' = dated at the opening of its day. Tasks: 'start'.
   */
  milestoneAnchor: 'start' | 'finish';
}

export type ScheduleConflictKind =
  | 'cycle'
  | 'deadline-missed'
  | 'before-project-start'
  | 'invalid-dependency'
  | 'unapplied-constraint';

export interface ScheduleConflict {
  id: string;
  kind: ScheduleConflictKind;
  severity: 'error' | 'warning';
  taskIds: string[];
  message: string;
}

/** Times of one activity in the decimal PERT network (Te without rounding). */
export interface PertTaskTiming {
  expectedDays: number;
  variance: number;
  es: number;
  ef: number;
  ls: number;
  lf: number;
  totalFloat: number;
  freeFloat: number;
  isCritical: boolean;
}

/** Network computed with the expected durations Te. The Gantt keeps the integer calendar model. */
export interface PertNetwork {
  durationDays: number;
  byTask: Record<string, PertTaskTiming>;
  criticalTaskIds: string[];
  criticalPaths: string[][];
  criticalPathsTruncated: boolean;
}

export type ClassicalPathRule = 'unique' | 'max-variance' | 'non-fs' | 'too-many' | 'cycle' | 'none';

export interface PertSummary {
  hasPertTasks: boolean;
  deterministicDays: number;
  /** Duration of the network evaluated at the mean input durations (decimal Te). */
  criticalMeanDays: number;
  classicalPath: string[] | null;
  /** How the classical path was chosen when the decimal network has several critical paths. */
  classicalPathRule: ClassicalPathRule;
  criticalVariance: number | null;
  criticalStdDev: number | null;
  range68Days: [number, number] | null;
  range95Days: [number, number] | null;
  expectedNetworkDays: number | null;
  simulationSamples: number;
  samplingErrorDays: number | null;
  /** Standard deviation of the simulated network duration (beta-PERT samples, not the classical sigma). */
  simulatedStdDevDays: number | null;
  /** Sorted simulated network durations, used for P(T <= d) by simulation. Empty without simulation. */
  simulatedDurations: number[];
  network: PertNetwork | null;
}

export interface ScheduleResult {
  projectId: string;
  projectStartDate: string;
  projectEndDate: string;
  lastOccupiedDate: string | null;
  totalWorkingDays: number;
  criticalTaskIds: string[];
  criticalEdgeIds: string[];
  criticalPaths: string[][];
  criticalPathsTruncated: boolean;
  topologicalOrder: string[];
  hasCycles: boolean;
  cycles: string[][];
  scheduledById: Record<string, ScheduledTask>;
  conflicts: ScheduleConflict[];
  pertSummary: PertSummary;
}

export interface ResourceDayLoad {
  date: string;
  allocatedHours: number;
  capacityHours: number;
  utilizationPct: number;
  overallocated: boolean;
  unavailable: boolean;
}

export interface ResourceConflict {
  id: string;
  resourceId: string;
  resourceName: string;
  date: string;
  kind: 'overallocation' | 'unavailable-day';
  allocatedHours: number;
  capacityHours: number;
  message: string;
}

export interface ResourceSummaryRow {
  resourceId: string;
  name: string;
  role: string;
  kind: 'human' | 'material';
  totalAllocatedHours: number;
  totalCapacityHours: number;
  avgUtilizationPct: number;
  peakUtilizationPct: number;
  overallocatedDays: number;
  userEstimatedCost: number | null;
  dailyLoad: ResourceDayLoad[];
  /** True when dailyLoad was limited to the analysis window (totals always cover the whole plan). */
  dailyLoadTruncated: boolean;
}

export interface ResourceAnalysis {
  summaries: ResourceSummaryRow[];
  conflicts: ResourceConflict[];
  totalUserCost: number | null;
  /** Assignments that cannot add load (to summaries or milestones) are reported, never ignored silently. */
  warnings: string[];
}

export interface TaskDeviationRow {
  taskId: string;
  code: string;
  title: string;
  baselineStart: string | null;
  baselineEnd: string | null;
  currentStart: string;
  currentEnd: string;
  finishDeviationDays: number;
  plannedProgressPct: number;
  actualProgressPct: number;
  isDelayed: boolean;
}

export interface SCurvePoint {
  date: string;
  /** Planned progress according to the baseline (or the current plan without baseline). */
  plannedPct: number;
  /**
   * Observed progress, only where a real record exists: a baseline captured that day (its stored progress)
   * or the reference date (current progress). null elsewhere: nothing is reconstructed.
   */
  actualPct: number | null;
  observedFrom: 'baseline' | 'current' | null;
  /** Expected progress after the reference date if the current plan holds. A projection, not an observation. */
  projectedPct: number | null;
}

export interface TrackingSummary {
  referenceDate: string;
  baselineId: string | null;
  baselineName: string | null;
  overallPlannedPct: number;
  overallActualPct: number;
  scheduleVariancePct: number;
  delayedTasksCount: number;
  completedTasksCount: number;
  totalTasksCount: number;
  milestonesTotal: number;
  milestonesReached: number;
  milestonesDelayed: number;
  deviations: TaskDeviationRow[];
  sCurve: SCurvePoint[];
}
