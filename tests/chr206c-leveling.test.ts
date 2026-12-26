// CHR-206-C C3: Global leveler over the joint multi-project graph + independent global verifier.
// Tests use an independent minute-level capacity/dependency oracle and adversarial cases
// (invalid links, unsupported combos, protected/fixed tasks, splits policy, tampering).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  levelGlobalSharedResources,
  DEFAULT_GLOBAL_LEVELING_POLICY,
  type GlobalLevelingInput,
  type GlobalLevelingResult,
  type GlobalLevelingPolicy,
} from '../engine/pool-leveling.js';
import { verifyGlobalLeveling } from '../engine/pool-verifier.js';
import { buildEffectiveProjects, sharedWorkingWindows } from '../engine/pool-projection.js';
import {
  scheduleMultiProject,
  taskNodeKey,
  type MultiProjectInputProject,
} from '../engine/portfolio-scheduler.js';
import {
  encodeRefKey,
  type ExternalDependencyRecord,
  type ExternalDependencyStatus,
  type ExternalDependencyType,
} from '../engine/portfolio-types.js';
import {
  type ResourceLinkRecord,
  type ResourceLinkStatus,
  type ResourcePoolRecord,
  type SharedResourceRecord,
} from '../engine/pool-types.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  emptyMinuteTask,
  type Interval,
  type MinuteCalendar,
  type MinuteDependency,
  type MinuteResource,
  type MinuteTask,
  type ProfessionalPlan,
  type ResourceContour,
  type ResourceType,
  type TaskCut,
} from '../engine/professional-types.js';
import type { ChronosProject } from '../engine/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Monday 2026-02-02 08:00 UTC. */
const START = Date.UTC(2026, 1, 2, 8, 0, 0) / 60_000;
const at = (day: number, hour: number, minute = 0): number => START + day * 1440 + (hour - 8) * 60 + minute;
const NOW_ISO = '2026-01-01T00:00:00.000Z';

function cal8(id = 'cal8'): MinuteCalendar {
  return {
    id, name: 'Jornada 8h',
    week: [[], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], []],
    exceptions: [],
  };
}
function cal247(id = 'cal247'): MinuteCalendar {
  return { id, name: '24/7', week: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), exceptions: [] };
}

function makePool(id: string, calendars: MinuteCalendar[], calendarId?: string, timeZone = 'UTC'): ResourcePoolRecord {
  return {
    id, portfolioId: 'pf-1', name: `Pool ${id}`, description: '', timeZone,
    calendarId: calendarId ?? calendars[0]!.id, calendars, archived: false,
    createdAt: NOW_ISO, updatedAt: NOW_ISO, revision: 1,
  };
}

function shared(input: Partial<SharedResourceRecord> & { id: string; poolId: string; name: string; kind: ResourceType }): SharedResourceRecord {
  const isMaterial = input.kind === 'material';
  return {
    code: '', calendarId: null, capacityPct: isMaterial ? null : 100, rate: null, rateTable: [],
    costPerUnit: null, currency: null, unit: isMaterial ? 'u' : 'h', availability: [], groupId: null,
    category: '', owner: '', skills: [], active: true, notes: '', status: 'active', origin: 'created',
    originRef: null, createdAt: NOW_ISO, updatedAt: NOW_ISO, revision: 1,
    ...input,
  };
}

function rlink(
  id: string,
  projectId: string,
  localResourceId: string,
  sharedResourceId: string,
  status: ResourceLinkStatus = 'valid',
  poolId = 'pool-main',
): ResourceLinkRecord {
  return {
    id, projectId, projectLineage: `lin-${projectId}`, localResourceId, poolId, sharedResourceId,
    status, statusReason: null, localLabel: null, notes: '', createdAt: NOW_ISO, updatedAt: NOW_ISO, revision: 1,
  };
}

function localRes(id: string, kind: ResourceType = 'person', extra: Partial<MinuteResource> = {}): MinuteResource {
  return {
    id, name: id, kind, calendarId: null, capacityPct: kind === 'material' ? null : 100, rate: null,
    unit: kind === 'material' ? 'kg' : 'h', availability: [], ...extra,
  };
}

interface TaskOpts {
  resourceId?: string;
  amount?: number;
  contour?: ResourceContour;
  startAt?: number;
  manual?: Interval;
  priority?: number;
  constraint?: MinuteTask['constraint'];
  calendarId?: string;
  type?: MinuteTask['type'];
  work?: number | null;
  basis?: MinuteTask['basis'];
  alap?: boolean;
}

function mt(id: string, duration: number, opts: TaskOpts = {}): MinuteTask {
  const task = emptyMinuteTask(id, `Tarea ${id}`, duration);
  if (opts.resourceId) {
    task.assignments = [{ resourceId: opts.resourceId, amount: opts.amount ?? 100, ...(opts.contour ? { contour: opts.contour } : {}) }];
  }
  if (opts.startAt !== undefined) task.constraint = { kind: 'SNET', at: opts.startAt };
  if (opts.constraint) task.constraint = opts.constraint;
  if (opts.manual) task.manual = opts.manual;
  if (opts.priority !== undefined) task.priority = opts.priority;
  if (opts.calendarId) task.calendarId = opts.calendarId;
  if (opts.type) task.type = opts.type;
  if (opts.work !== undefined) task.work = opts.work;
  if (opts.basis) task.basis = opts.basis;
  if (opts.alap) task.constraint = { kind: 'ALAP', at: null };
  return task;
}

interface ProjectOpts {
  resources?: MinuteResource[];
  deps?: MinuteDependency[];
  tz?: string;
  calendarId?: string;
  calendars?: MinuteCalendar[];
  revision?: number;
  lineage?: string | null;
  civilStart?: string;
}

function project(id: string, tasks: MinuteTask[], opts: ProjectOpts = {}): MultiProjectInputProject {
  const tz = opts.tz ?? 'UTC';
  const civil = opts.civilStart ?? '2026-02-02T08:00';
  const shell = createMinuteProject(`Proyecto ${id}`, civil, tz);
  const plan: ProfessionalPlan = {
    ...shell.professionalPlan!,
    timeZone: tz,
    start: new ProjectClock(tz).parseLocal(civil),
    calendars: opts.calendars ?? [cal8('cal8'), cal247('cal247')],
    calendarId: opts.calendarId ?? 'cal8',
    tasks,
    dependencies: opts.deps ?? [],
    resources: opts.resources ?? [localRes('r-eng')],
  };
  const proj: ChronosProject = { ...shell, id, code: id.toUpperCase(), name: `Proyecto ${id}`, professionalPlan: plan };
  return { projectId: id, revision: opts.revision ?? 1, lineage: opts.lineage === undefined ? `lin-${id}` : opts.lineage, project: proj };
}

function xlink(
  id: string,
  sourceProjectId: string,
  sourceTaskId: string,
  targetProjectId: string,
  targetTaskId: string,
  extra: { type?: ExternalDependencyType; lagMinutes?: number; status?: ExternalDependencyStatus } = {},
): ExternalDependencyRecord {
  return {
    id, sourceProjectId, sourceProjectLineage: `lin-${sourceProjectId}`, sourceTaskId,
    targetProjectId, targetProjectLineage: `lin-${targetProjectId}`, targetTaskId,
    type: extra.type ?? 'FS', lagMinutes: extra.lagMinutes ?? 0, lagBasis: 'working', lagCalendar: 'source',
    status: extra.status ?? 'valid', statusReason: null, notes: '', createdAt: NOW_ISO, updatedAt: NOW_ISO, revision: 1,
  };
}

const taskKey = (projectId: string, taskId: string) => encodeRefKey({ kind: 'task', projectId, lineage: null, taskId });
const cloning = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Standard input: one pool (8h Mon-Fri, UTC) with one shared engineer at 100%. */
function standardInput(projects: MultiProjectInputProject[], overrides: Partial<GlobalLevelingInput> = {}): GlobalLevelingInput {
  return {
    projects,
    externalLinks: [],
    pools: [makePool('pool-main', [cal8('pool-cal'), cal247('pool-247')], 'pool-cal')],
    sharedResources: [shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person' })],
    poolGroups: [],
    resourceLinks: projects.flatMap((p) =>
      (p.project.professionalPlan?.resources ?? [])
        .filter((r) => r.id === 'r-eng')
        .map((r) => rlink(`lk-${p.projectId}`, p.projectId, r.id, 'sr-eng')),
    ),
    policy: { evaluateAlternatives: false, respectPriority: true },
    nowIso: NOW_ISO,
    ...overrides,
  };
}

/** Applies proposed updates over baseline inputs (returns new project array). */
function applyUpdates(base: readonly MultiProjectInputProject[], updates: readonly { projectId: string; project: ChronosProject }[]): MultiProjectInputProject[] {
  const byId = new Map(updates.map((u) => [u.projectId, u.project]));
  return base.map((p) => (byId.has(p.projectId) ? { ...p, project: byId.get(p.projectId)! } : p));
}

// ---------------------------------------------------------------------------
// INDEPENDENT MINUTE-LEVEL ORACLE (does not reuse CalendarIndex / SparseResourceProfile)
// ---------------------------------------------------------------------------

/**
 * Independent capacity of a shared resource under its pool clock at a UTC epoch minute.
 * Supports day-shifts (no overnight carry) and fixed availability bands, which is all the
 * fixtures use. Weeks: 0 = Sunday.
 */
function oracleCapacityAt(minute: number, resource: SharedResourceRecord, pool: ResourcePoolRecord): number {
  if (resource.kind === 'material') return 0;
  if (resource.status !== 'active' || !resource.active) return 0;
  const calId = resource.calendarId ?? pool.calendarId;
  const cal = pool.calendars.find((c) => c.id === calId);
  const baseCal = pool.calendars.find((c) => c.id === pool.calendarId);
  if (!cal || !baseCal) return 0;
  const epochDay = Math.floor(minute / 1440);
  const minuteOfDay = minute - epochDay * 1440;
  const weekday = (((epochDay + 4) % 7) + 7) % 7;
  const covers = (c: MinuteCalendar) => {
    const ex = c.exceptions.find((e) => e.date === civilDate(epochDay, pool.timeZone));
    const shifts = ex ? ex.shifts : c.week[weekday]!;
    return shifts.some((s) => minuteOfDay >= s.start && minuteOfDay < Math.min(s.end, 1440));
  };
  if (!covers(cal) || !covers(baseCal)) return 0;
  let pct = resource.capacityPct ?? 0;
  for (const w of resource.availability) {
    if (minute >= w.start && minute < w.end) { pct = w.capacityPct; break; }
  }
  return pct;
}

function civilDate(epochDay: number, zone: string): string {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = f.formatToParts(new Date(epochDay * 1440 * 60000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

interface DemandEvent { start: number; end: number; pct: number }

/** Expands a task's demand segments independently (flat or equal-band custom contour). */
function oracleDemandEvents(
  segments: readonly Interval[],
  amount: number,
  contour: ResourceContour | undefined,
): DemandEvent[] {
  if (!segments.length || amount <= 0) return [];
  if (!contour || contour.kind === 'flat') return segments.map((s) => ({ start: s.start, end: s.end, pct: amount }));
  if (contour.kind !== 'custom' || !contour.weights || contour.weights.length === 0 || contour.normalized !== false) {
    throw new Error('oracleDemandEvents solo admite contorno flat o custom sin normalizar');
  }
  const total = segments.reduce((n, s) => n + (s.end - s.start), 0);
  const weights = contour.weights;
  // Equal bands of active duration (weights are raw multipliers when normalized === false).
  const bandLen = total / weights.length;
  const out: DemandEvent[] = [];
  let offset = 0;
  for (const s of segments) {
    let cursor = s.start;
    while (cursor < s.end) {
      const band = Math.min(weights.length - 1, Math.floor(offset / bandLen + 1e-9));
      const bandEnd = Math.round((band + 1) * bandLen);
      const take = Math.min(s.end - cursor, bandEnd - offset);
      out.push({ start: cursor, end: cursor + take, pct: amount * weights[band]! });
      cursor += take;
      offset += take;
    }
  }
  return out;
}

interface OracleReport {
  maxDemand: number;
  overloadMinutes: number;
  maxExcess: number;
  activeMinutes: number;
  outsideWindowMinutes: number;
}

/**
 * Sweeps [from, to) minute by minute and checks:
 * - demand never exceeds the independently computed shared capacity,
 * - every active minute lies inside the pool working window (capacity > 0 when demand > 0).
 */
function oracleSweep(
  minutes: readonly { projectId: string; task: MinuteTask; segments: readonly Interval[] }[],
  linksByProject: ReadonlyMap<string, string>, // projectId -> localResourceId linked to the resource under test
  resource: SharedResourceRecord,
  pool: ResourcePoolRecord,
  from: number,
  to: number,
): OracleReport {
  const events: DemandEvent[] = [];
  for (const m of minutes) {
    if (linksByProject.get(m.projectId) !== (m.task.assignments.find((a) => linksByProject.get(m.projectId) === a.resourceId)?.resourceId)) continue;
    for (const asg of m.task.assignments) {
      if (linksByProject.get(m.projectId) !== asg.resourceId) continue;
      events.push(...oracleDemandEvents(m.segments, asg.amount, asg.contour));
    }
  }
  let maxDemand = 0; let overloadMinutes = 0; let maxExcess = 0; let activeMinutes = 0; let outsideWindowMinutes = 0;
  for (let t = from; t < to; t++) {
    const cap = oracleCapacityAt(t, resource, pool);
    let dem = 0;
    for (const e of events) if (t >= e.start && t < e.end) dem += e.pct;
    if (dem > 1e-6) {
      activeMinutes++;
      if (cap <= 0) outsideWindowMinutes++;
    }
    if (dem > cap + 1e-6) { overloadMinutes++; maxExcess = Math.max(maxExcess, dem - cap); }
    if (dem > maxDemand) maxDemand = dem;
  }
  return { maxDemand, overloadMinutes, maxExcess, activeMinutes, outsideWindowMinutes };
}

function scheduledMinutes(
  projects: readonly MultiProjectInputProject[],
  pools: readonly ResourcePoolRecord[],
  sharedResources: readonly SharedResourceRecord[],
  resourceLinks: readonly ResourceLinkRecord[],
  externalLinks: readonly ExternalDependencyRecord[] = [],
): { schedule: ReturnType<typeof scheduleMultiProject>; minutes: Array<{ projectId: string; task: MinuteTask; segments: Interval[] }> } {
  const effective = buildEffectiveProjects(projects, pools, sharedResources, resourceLinks).projects;
  const schedule = scheduleMultiProject(effective, externalLinks, { strictLinks: true });
  const minutes: Array<{ projectId: string; task: MinuteTask; segments: Interval[] }> = [];
  for (const p of projects) {
    const plan = p.project.professionalPlan!;
    for (const task of plan.tasks) {
      const t = schedule.timings.find((x) => x.key === taskNodeKey(p.projectId, task.id));
      if (!t) continue;
      minutes.push({ projectId: p.projectId, task, segments: t.segments.map((s) => ({ start: s.start, end: s.end })) });
    }
  }
  return { schedule, minutes };
}

function timingOf(schedule: ReturnType<typeof scheduleMultiProject>, projectId: string, taskId: string) {
  const t = schedule.timings.find((x) => x.projectId === projectId && x.taskId === taskId);
  assert.ok(t, `Sin fechas para ${projectId}/${taskId}`);
  return t;
}

function assertNoExcessOracle(
  result: GlobalLevelingResult,
  input: GlobalLevelingInput,
  resource: SharedResourceRecord,
  pool: ResourcePoolRecord,
  linksByProject: Map<string, string>,
  from = START,
  to = START + 7 * 1440,
): void {
  const updated = applyUpdates(input.projects, result.proposedUpdates);
  const { schedule, minutes } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks, input.externalLinks);
  assert.equal(schedule.status, 'feasible');
  const report = oracleSweep(minutes, linksByProject, resource, pool, from, to);
  assert.equal(report.overloadMinutes, 0, `El oráculo detectó ${report.overloadMinutes} min de sobrecarga compartida (exceso máx ${report.maxExcess}%)`);
  assert.equal(report.outsideWindowMinutes, 0, `El oráculo detectó ${report.outsideWindowMinutes} min activos fuera de la ventana del pool`);
  assert.ok(report.activeMinutes > 0, 'El oráculo no observó demanda alguna');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CHR-206-C C3', () => {
  it('nivela dos proyectos que compiten por un recurso compartido y el oráculo independiente no ve exceso', () => {
    const input = standardInput([
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
    ]);
    const res = levelGlobalSharedResources({ ...input, runId: 'run-smoke' });
    assert.equal(res.status, 'verified-feasible');
    assert.equal(res.heuristic, true);
    assert.equal(res.optimalityClaim, false);
    assert.equal(res.selectedAlternativeId, 'policy');
    assert.equal(res.proposedUpdates.length, 1, 'solo debe cambiar el proyecto cuya tarea se desplaza');
    assert.equal(res.decisions.length, 1);
    assert.equal(res.decisions[0]!.taskId, 'tB');
    assert.ok(res.proposedUpdates[0]!.projectId === 'proj-b');
    assert.equal(res.proposedUpdates[0]!.expectedRevision, 1);
    assert.equal(res.proposedUpdates[0]!.expectedLineage, 'lin-proj-b');
    assert.deepEqual(res.incompatibleRefs, []);
    assert.ok(res.after !== null && res.after.sharedExcessUnitMinutes === 0);
    assert.ok(res.before.sharedExcessUnitMinutes > 0, 'la línea base debe tener exceso compartido');

    const updated = applyUpdates(input.projects, res.proposedUpdates);
    const { schedule } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks);
    assert.equal(schedule.status, 'feasible');
    assert.equal(timingOf(schedule, 'proj-a', 'tA').start, START);
    assert.equal(timingOf(schedule, 'proj-a', 'tA').end, at(0, 16));
    assert.equal(timingOf(schedule, 'proj-b', 'tB').start, at(1, 8));
    assert.equal(timingOf(schedule, 'proj-b', 'tB').end, at(1, 16));
    assertNoExcessOracle(res, input, input.sharedResources[0]!, input.pools[0]!, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]));
  });

  it('cuenta la capacidad compartida una sola vez aunque haya 3 proyectos enlazados', () => {
    const projects = ['p1', 'p2', 'p3'].map((id) => project(id, [mt('t', 240, { resourceId: 'r-eng' })]));
    const input = standardInput(projects);
    const res = levelGlobalSharedResources({ ...input, runId: 'run-three' });
    assert.equal(res.status, 'verified-feasible');
    const updated = applyUpdates(input.projects, res.proposedUpdates);
    const { schedule } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks);
    const starts = ['p1', 'p2', 'p3'].map((id) => timingOf(schedule, id, 't').start).sort((a, b) => a - b);
    assert.deepEqual(starts, [START, START + 240, at(1, 8)], 'dos tareas caben el lunes y la tercera pasa al martes');
    assertNoExcessOracle(res, input, input.sharedResources[0]!, input.pools[0]!, new Map([['p1', 'r-eng'], ['p2', 'r-eng'], ['p3', 'r-eng']]));
  });

  it('respeta la prioridad de cartera/programa/proyecto y la desactiva con respectPriority=false', () => {
    const projects = [
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
    ];
    const ctxB = { 'proj-a': { portfolioPriority: 10 }, 'proj-b': { portfolioPriority: 900 } };
    const inputB = standardInput(projects, { priorityContexts: ctxB });
    const resB = levelGlobalSharedResources({ ...inputB, runId: 'run-prio-b' });
    assert.equal(resB.status, 'verified-feasible');
    {
      const updated = applyUpdates(inputB.projects, resB.proposedUpdates);
      const { schedule } = scheduledMinutes(updated, inputB.pools, inputB.sharedResources, inputB.resourceLinks);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, START, 'la prioridad de cartera alta debe ir primero');
      assert.equal(timingOf(schedule, 'proj-a', 'tA').start, at(1, 8));
    }
    // Program priority dominates project priority.
    const ctxProg = { 'proj-a': { programPriority: 5, projectPriority: 1000 }, 'proj-b': { programPriority: 50, projectPriority: 1 } };
    const inputProg = standardInput(projects, { priorityContexts: ctxProg });
    const resProg = levelGlobalSharedResources({ ...inputProg, runId: 'run-prio-prog' });
    assert.equal(resProg.status, 'verified-feasible');
    {
      const updated = applyUpdates(inputProg.projects, resProg.proposedUpdates);
      const { schedule } = scheduledMinutes(updated, inputProg.pools, inputProg.sharedResources, inputProg.resourceLinks);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, START);
    }
    // Same project priority: task priority breaks the tie.
    const projectsTaskPrio = [
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng', priority: 10 })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng', priority: 90 })]),
    ];
    const inputTaskPrio = standardInput(projectsTaskPrio);
    const resTaskPrio = levelGlobalSharedResources({ ...inputTaskPrio, runId: 'run-prio-task' });
    assert.equal(resTaskPrio.status, 'verified-feasible');
    {
      const updated = applyUpdates(inputTaskPrio.projects, resTaskPrio.proposedUpdates);
      const { schedule } = scheduledMinutes(updated, inputTaskPrio.pools, inputTaskPrio.sharedResources, inputTaskPrio.resourceLinks);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, START);
    }
    // respectPriority=false ignores priorities and falls back to slack/deadline/key.
    const resNoPrio = levelGlobalSharedResources({ ...inputB, policy: { evaluateAlternatives: false, respectPriority: false }, runId: 'run-prio-off' });
    assert.equal(resNoPrio.status, 'verified-feasible');
    {
      const updated = applyUpdates(inputB.projects, resNoPrio.proposedUpdates);
      const { schedule } = scheduledMinutes(updated, inputB.pools, inputB.sharedResources, inputB.resourceLinks);
      assert.equal(timingOf(schedule, 'proj-a', 'tA').start, START);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, at(1, 8));
    }
  });

  it('cuantiza la capacidad al 50%: demandas del 25% comparten hueco y del 50% se secuencian', () => {
    const pool = makePool('pool-main', [cal8('pool-cal')], 'pool-cal');
    const half = shared({ id: 'sr-half', poolId: 'pool-main', name: 'Media jornada', kind: 'person', capacityPct: 50 });
    const base = (amount: number) => {
      const projects = [
        project('proj-a', [mt('tA', 240, { resourceId: 'r-eng', amount })]),
        project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', amount })]),
      ];
      return { projects, links: projects.map((p) => rlink(`lk-${p.projectId}`, p.projectId, 'r-eng', 'sr-half')) };
    };
    // 25% + 25% <= 50%: both fit at the same time without moving anything.
    {
      const { projects, links } = base(25);
      const input: GlobalLevelingInput = {
        projects, externalLinks: [], pools: [pool], sharedResources: [half], poolGroups: [], resourceLinks: links,
        policy: { evaluateAlternatives: false }, runId: 'run-half-fit',
      };
      const res = levelGlobalSharedResources(input);
      assert.equal(res.status, 'verified-feasible');
      assert.equal(res.proposedUpdates.length, 0, 'no debe mover nada si la capacidad agregada alcanza');
      assert.equal(res.decisions.length, 0);
      assert.equal(res.before.sharedExcessUnitMinutes, 0);
      const { schedule, minutes } = scheduledMinutes(projects, [pool], [half], links);
      assert.equal(timingOf(schedule, 'proj-a', 'tA').start, START);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, START);
      const report = oracleSweep(minutes, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]), half, pool, START, START + 3 * 1440);
      assert.equal(report.overloadMinutes, 0);
      assert.equal(report.maxDemand, 50);
    }
    // 50% + 50% > 50%: must be sequenced inside the same working day (08:00-12:00, 12:00-16:00).
    {
      const { projects, links } = base(50);
      const input: GlobalLevelingInput = {
        projects, externalLinks: [], pools: [pool], sharedResources: [half], poolGroups: [], resourceLinks: links,
        policy: { evaluateAlternatives: false }, runId: 'run-half-conflict',
      };
      const res = levelGlobalSharedResources(input);
      assert.equal(res.status, 'verified-feasible');
      assert.equal(res.proposedUpdates.length, 1);
      const updated = applyUpdates(input.projects, res.proposedUpdates);
      const { schedule, minutes } = scheduledMinutes(updated, [pool], [half], links);
      const starts = [timingOf(schedule, 'proj-a', 'tA').start, timingOf(schedule, 'proj-b', 'tB').start].sort((a, b) => a - b);
      assert.deepEqual(starts, [START, START + 240]);
      const report = oracleSweep(minutes, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]), half, pool, START, START + 3 * 1440);
      assert.equal(report.overloadMinutes, 0);
      assert.equal(report.maxDemand, 50);
    }
  });

  it('bloquea con incompatible-refs enlaces suspendidos, obsoletos, rotos, duplicados, de tipo incompatible o sin recurso', () => {
    const mkProjects = () => [
      project('proj-a', [mt('tA', 240, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 240, { resourceId: 'r-eng' })]),
    ];
    const variants: Array<{ name: string; links: () => ResourceLinkRecord[]; shared?: SharedResourceRecord[] }> = [
      { name: 'suspendido', links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-eng', 'suspended'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      { name: 'obsoleto', links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-eng', 'stale'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      { name: 'roto', links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-eng', 'broken'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      { name: 'duplicado', links: () => [rlink('lk-a1', 'proj-a', 'r-eng', 'sr-eng'), rlink('lk-a2', 'proj-a', 'r-eng', 'sr-eng'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      { name: 'recurso-compartido-inexistente', links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-missing'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      { name: 'recurso-local-inexistente', links: () => [rlink('lk-a', 'proj-a', 'r-nope', 'sr-eng'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
      {
        name: 'tipo-incompatible',
        links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-tool'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-tool')],
        shared: [
          shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person' }),
          shared({ id: 'sr-tool', poolId: 'pool-main', name: 'Taladro', kind: 'equipment' }),
        ],
      },
      {
        name: 'calendario-inexistente',
        links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-nocal'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')],
        shared: [
          shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person' }),
          shared({ id: 'sr-nocal', poolId: 'pool-main', name: 'Sin calendario', kind: 'person', calendarId: 'no-existe' }),
        ],
      },
      { name: 'pool-inexistente', links: () => [rlink('lk-a', 'proj-a', 'r-eng', 'sr-eng', 'valid', 'pool-ghost'), rlink('lk-b', 'proj-b', 'r-eng', 'sr-eng')] },
    ];
    for (const v of variants) {
      const projects = mkProjects();
      const links = v.links();
      const sharedResources = v.shared ?? [shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person' })];
      const input: GlobalLevelingInput = {
        projects, externalLinks: [], pools: [makePool('pool-main', [cal8('pool-cal')], 'pool-cal')],
        sharedResources, poolGroups: [], resourceLinks: links,
        policy: { evaluateAlternatives: false }, runId: `run-bad-${v.name}`,
      };
      const before = JSON.stringify(input);
      const res = levelGlobalSharedResources(input);
      assert.equal(res.status, 'incompatible-refs', `variante '${v.name}': estado inesperado ${res.status}`);
      assert.equal(res.proposedUpdates.length, 0, `variante '${v.name}': no debe proponer cambios`);
      assert.equal(res.decisions.length, 0, `variante '${v.name}': no debe emitir decisiones`);
      assert.ok(res.incompatibleRefs.length > 0, `variante '${v.name}': debe informar de los enlaces incompatibles`);
      assert.equal(JSON.stringify(input), before, `variante '${v.name}': la entrada no debe mutarse`);
      const updated = applyUpdates(projects, res.proposedUpdates);
      assert.deepEqual(updated, projects);
    }
  });

  it('rechaza honestamente planes inversos, topes inversos (leveledEnd) y planes sin motor de minutos', () => {
    const backwardPlan = project('proj-a', [mt('tA', 240, { resourceId: 'r-eng' })]);
    backwardPlan.project.professionalPlan!.backward = { finishBy: at(10, 16), useStart: false };
    const leveledEndTask = mt('tA', 240, { resourceId: 'r-eng' });
    leveledEndTask.leveledEnd = at(3, 16);
    const leveledEndPlan = project('proj-b', [leveledEndTask]);
    const cases: Array<[string, MultiProjectInputProject[]]> = [
      ['inverso', [backwardPlan, project('proj-b', [mt('tB', 240, { resourceId: 'r-eng' })])]],
      ['leveledEnd', [leveledEndPlan, project('proj-b', [mt('tB', 240, { resourceId: 'r-eng' })])]],
    ];
    for (const [name, projects] of cases) {
      const input = standardInput(projects);
      const res = levelGlobalSharedResources({ ...input, runId: `run-unsupported-${name}` });
      assert.equal(res.status, 'technical-limit', `caso ${name}`);
      assert.equal(res.proposedUpdates.length, 0);
      assert.equal(res.decisions.length, 0);
      assert.ok(res.unsupportedReasons.length > 0);
      assert.ok(res.notes.length > 0);
    }
    // Legacy project without the minute engine.
    const legacy = project('proj-legacy', []);
    const legacyCopy: MultiProjectInputProject = { ...legacy, project: { ...legacy.project, professionalPlan: undefined } };
    const inputLegacy = standardInput([legacyCopy, project('proj-b', [mt('tB', 240, { resourceId: 'r-eng' })])]);
    const resLegacy = levelGlobalSharedResources({ ...inputLegacy, runId: 'run-unsupported-legacy' });
    assert.equal(resLegacy.status, 'technical-limit');
    assert.equal(resLegacy.proposedUpdates.length, 0);
  });

  it('no mueve tareas protegidas (proyecto, tarea, manual, restricción fuerte, ALAP) y las despliega como bloqueadoras', () => {
    // Fixed blockers that do not overlap each other:
    // - tMan: manual Monday 08:00-12:00 (proj-fixed)
    // - tProt: SNET Monday 12:00 -> 12:00-16:00, protected by policy key (proj-prot)
    // - tAlap: ALAP 120 min with an external FS link from tProt -> Tuesday 08:00-10:00 (proj-alap)
    const manualT = mt('tMan', 240, { resourceId: 'r-eng', manual: { start: at(0, 8), end: at(0, 12) } });
    const fixedPlan = project('proj-fixed', [manualT]);
    const alapT = mt('tAlap', 120, { resourceId: 'r-eng', constraint: { kind: 'ALAP', at: null } });
    const alapPlan = project('proj-alap', [alapT]);
    const protectedTask = mt('tProt', 240, { resourceId: 'r-eng', constraint: { kind: 'SNET', at: at(0, 12) } });
    const protectedPlan = project('proj-prot', [protectedTask]);
    const freePlan = project('proj-free', [mt('tFree', 480, { resourceId: 'r-eng' })]);
    const links = [xlink('x-alap', 'proj-prot', 'tProt', 'proj-alap', 'tAlap', { type: 'FS' })];
    const input = standardInput([freePlan, fixedPlan, alapPlan, protectedPlan], {
      externalLinks: links,
      policy: { evaluateAlternatives: false, protectedTaskKeys: [taskKey('proj-prot', 'tProt')] },
    });
    // Baseline reference placement of the immovable tasks (global schedule without leveling).
    const baseline = scheduledMinutes(input.projects, input.pools, input.sharedResources, input.resourceLinks, links).schedule;
    assert.equal(timingOf(baseline, 'proj-fixed', 'tMan').start, at(0, 8));
    assert.equal(timingOf(baseline, 'proj-prot', 'tProt').start, at(0, 12));
    assert.equal(timingOf(baseline, 'proj-alap', 'tAlap').start, at(1, 8));
    const alapBaselineStart = timingOf(baseline, 'proj-alap', 'tAlap').start;

    const res = levelGlobalSharedResources({ ...input, runId: 'run-protected' });
    assert.equal(res.status, 'verified-feasible');
    // Protected units must be reported and never appear in proposed updates.
    assert.ok(res.protectedTasks.includes(taskKey('proj-prot', 'tProt')));
    assert.ok(res.protectedTasks.includes(taskKey('proj-fixed', 'tMan')));
    assert.ok(res.protectedTasks.includes(taskKey('proj-alap', 'tAlap')));
    const changedIds = res.proposedUpdates.map((u) => u.projectId);
    assert.deepEqual(changedIds, ['proj-free'], 'solo la tarea libre puede desplazarse');
    const updated = applyUpdates(input.projects, res.proposedUpdates);
    const { schedule } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks, links);
    assert.equal(schedule.status, 'feasible');
    assert.equal(timingOf(schedule, 'proj-fixed', 'tMan').start, at(0, 8));
    assert.equal(timingOf(schedule, 'proj-fixed', 'tMan').end, at(0, 12));
    assert.equal(timingOf(schedule, 'proj-prot', 'tProt').start, at(0, 12), 'la protegida conserva su hueco de referencia');
    assert.equal(timingOf(schedule, 'proj-prot', 'tProt').end, at(0, 16));
    assert.equal(timingOf(schedule, 'proj-alap', 'tAlap').start, alapBaselineStart, 'la tarea ALAP conserva su hueco de referencia');
    const free = timingOf(schedule, 'proj-free', 'tFree');
    assert.equal(free.start, at(1, 10), 'la tarea libre se coloca en la primera ventana tras los bloqueos fijos');
    assert.equal(free.end, at(2, 10));
    assertNoExcessOracle(res, input, input.sharedResources[0]!, input.pools[0]!, new Map([
      ['proj-free', 'r-eng'], ['proj-fixed', 'r-eng'], ['proj-alap', 'r-eng'], ['proj-prot', 'r-eng'],
    ]));
    void DEFAULT_GLOBAL_LEVELING_POLICY;
  });

  it('divide automáticamente solo con política y procedencia (split-first) y nunca sin autorización', () => {
    const fixed = project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', manual: { start: at(0, 10), end: at(0, 14) } })]);
    const flexible = () => project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]);
    // With splits authorized (split-first): starts at 08:00, pauses around the manual task.
    const withSplitsPolicy: Partial<GlobalLevelingPolicy> = {
      evaluateAlternatives: false, allowSplits: true, splitVsDelay: 'split-first',
      maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15,
    };
    const inputSplit = standardInput([flexible(), fixed], { policy: withSplitsPolicy });
    const resSplit = levelGlobalSharedResources({ ...inputSplit, runId: 'run-split' });
    assert.equal(resSplit.status, 'verified-feasible');
    const updatedSplit = applyUpdates(inputSplit.projects, resSplit.proposedUpdates);
    const planA = updatedSplit.find((p) => p.projectId === 'proj-a')!.project.professionalPlan!;
    const taskA = planA.tasks.find((t) => t.id === 'tA')!;
    assert.equal(taskA.cuts?.length, 1, 'debe crear exactamente un corte automático');
    const cut = taskA.cuts![0]!;
    assert.equal(cut.origin?.kind, 'leveling');
    if (cut.origin?.kind === 'leveling') {
      assert.equal(cut.origin.runId, 'run-split');
      assert.equal(cut.origin.taskId, 'tA');
      assert.equal(cut.origin.createdAfter, cut.after);
      assert.ok(cut.id.startsWith('ac_run-split_'));
    }
    assert.ok(cut.after >= 60 && 480 - cut.after >= 60, 'los segmentos deben respetar el mínimo de 60 min');
    assert.equal(cut.gap.basis, 'working');
    assert.ok(cut.gap.minutes >= 15, 'la pausa debe respetar el mínimo de 15 min');
    assert.equal(planA.leveling?.runId, 'run-split');
    assert.deepEqual(planA.leveling?.entries.find((e) => e.taskId === 'tA')?.createdCutIds, [cut.id]);
    // Baseline cuts, assignments and duration must be untouched.
    const baseTaskA = inputSplit.projects[0]!.project.professionalPlan!.tasks[0]!;
    assert.deepEqual(taskA.assignments, baseTaskA.assignments);
    assert.equal(taskA.duration, baseTaskA.duration);
    // Split solution finishes strictly earlier than the no-split solution.
    const { schedule: splitSchedule, minutes } = scheduledMinutes(updatedSplit, inputSplit.pools, inputSplit.sharedResources, inputSplit.resourceLinks);
    const splitTiming = timingOf(splitSchedule, 'proj-a', 'tA');
    assert.equal(splitTiming.start, START);
    assert.equal(splitTiming.pauses.length, 1);
    assert.equal(splitTiming.segments.reduce((n, s) => n + (s.end - s.start), 0), 480, 'la duración efectiva debe conservarse');
    assert.equal(timingOf(splitSchedule, 'proj-b', 'tB').start, at(0, 10));
    const report = oracleSweep(minutes, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]), inputSplit.sharedResources[0]!, inputSplit.pools[0]!, START, START + 5 * 1440);
    assert.equal(report.overloadMinutes, 0);

    // Without splits: same scenario delays the whole task after the fixed block.
    const inputNoSplits = standardInput([flexible(), fixed], { policy: { evaluateAlternatives: false, allowSplits: false } });
    const resNoSplits = levelGlobalSharedResources({ ...inputNoSplits, runId: 'run-nosplit' });
    assert.equal(resNoSplits.status, 'verified-feasible');
    const updatedNoSplits = applyUpdates(inputNoSplits.projects, resNoSplits.proposedUpdates);
    const planNoSplits = updatedNoSplits.find((p) => p.projectId === 'proj-a')!.project.professionalPlan!;
    assert.equal(planNoSplits.tasks.find((t) => t.id === 'tA')!.cuts, undefined, 'sin autorización no se crean cortes');
    const { schedule: noSplitSchedule } = scheduledMinutes(updatedNoSplits, inputNoSplits.pools, inputNoSplits.sharedResources, inputNoSplits.resourceLinks);
    const noSplitTiming = timingOf(noSplitSchedule, 'proj-a', 'tA');
    assert.equal(noSplitTiming.start, at(0, 14));
    assert.ok(splitTiming.end < noSplitTiming.end, 'la división autorizada debe terminar antes que el retraso completo');
    assert.equal(noSplitTiming.pauses.length, 0);
  });

  it('respeta las pausas manuales existentes y no las confunde con cortes de nivelación', () => {
    const manualCut = (): TaskCut => ({ id: 'u1', after: 240, gap: { basis: 'working', minutes: 60 }, reason: 'pausa manual', origin: { kind: 'user' } });
    const tA = mt('tA', 480, { resourceId: 'r-eng' });
    tA.cuts = [manualCut()];
    const fixed = project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', manual: { start: at(0, 8), end: at(0, 12) } })]);
    const input = standardInput([project('proj-a', [tA]), fixed], { policy: { evaluateAlternatives: false, allowSplits: false } });
    const res = levelGlobalSharedResources({ ...input, runId: 'run-manual-cut' });
    assert.equal(res.status, 'verified-feasible');
    const updated = applyUpdates(input.projects, res.proposedUpdates);
    const taskA = updated.find((p) => p.projectId === 'proj-a')!.project.professionalPlan!.tasks.find((t) => t.id === 'tA')!;
    assert.deepEqual(taskA.cuts, [manualCut()], 'el corte manual debe sobrevivir intacto');
    const { schedule } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks);
    const t = timingOf(schedule, 'proj-a', 'tA');
    assert.ok(t.start >= at(0, 12), 'la tarea debe empezar tras el bloqueo fijo');
    assert.equal(t.pauses.length, 1);
    assert.equal(t.segments.reduce((n, s) => n + (s.end - s.start), 0), 480);
  });

  it('cancela de forma cooperativa (antes y durante la ejecución) sin proponer cambios', () => {
    const input = standardInput([
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
    ], { policy: { evaluateAlternatives: true, maxAttempts: 3 } });
    const immediate = levelGlobalSharedResources({ ...input, runId: 'run-cancel-0', shouldCancel: () => true });
    assert.equal(immediate.status, 'cancelled');
    assert.equal(immediate.proposedUpdates.length, 0);
    assert.equal(immediate.alternatives.length, 0);
    // Cancel after a handful of checks (during the baseline joint schedule).
    let calls = 0;
    const midway = levelGlobalSharedResources({ ...input, runId: 'run-cancel-mid', shouldCancel: () => ++calls > 6 });
    assert.equal(midway.status, 'cancelled');
    assert.equal(midway.proposedUpdates.length, 0);
    assert.ok(midway.heuristic === true && midway.optimalityClaim === false);
  });

  it('informa budget-exhausted cuando el presupuesto de tiempo es insuficiente, sin fingir factibilidad', () => {
    const projects = ['pa', 'pb', 'pc'].map((id) => project(id, [
      mt('t1', 480, { resourceId: 'r-eng' }),
      mt('t2', 240, { resourceId: 'r-eng' }),
    ]));
    const input = standardInput(projects, { policy: { evaluateAlternatives: true, maxAttempts: 3, timeBudgetMs: 0 } });
    const res = levelGlobalSharedResources({ ...input, runId: 'run-budget' });
    assert.notEqual(res.status, 'verified-feasible');
    assert.ok(['budget-exhausted', 'cancelled'].includes(res.status), `estado inesperado: ${res.status}`);
    if (res.status === 'budget-exhausted') {
      assert.equal(res.proposedUpdates.length, 0, 'un resultado sin verificar no puede proponer cambios aplicables');
    }
    for (const alt of res.alternatives) {
      assert.equal(alt.feasible, false, 'ninguna alternativa sin verificación puede ser feasible');
      if (alt.status === 'budget-exhausted') assert.equal(alt.proposedUpdates.length, 0);
    }
  });

  it('es determinista y no muta las entradas', () => {
    const input = standardInput([
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' }), mt('tA2', 240, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 360, { resourceId: 'r-eng' })]),
    ], { policy: { evaluateAlternatives: true, maxAttempts: 4 } });
    const snapshot = JSON.stringify(input);
    const r1 = levelGlobalSharedResources({ ...input, runId: 'run-det' });
    const r2 = levelGlobalSharedResources({ ...input, runId: 'run-det' });
    assert.equal(JSON.stringify(input), snapshot, 'la entrada no debe mutarse');
    assert.deepEqual(r1.proposedUpdates, r2.proposedUpdates);
    assert.deepEqual(r1.decisions, r2.decisions);
    assert.equal(r1.status, r2.status);
    assert.equal(r1.selectedAlternativeId, r2.selectedAlternativeId);
    assert.deepEqual(r1.paretoFrontIds, r2.paretoFrontIds);
    assert.deepEqual(r1.alternatives.map((a) => [a.id, a.status, a.feasible, a.splitCount, a.movedTaskCount, a.metrics]), r2.alternatives.map((a) => [a.id, a.status, a.feasible, a.splitCount, a.movedTaskCount, a.metrics]));
    assert.equal(r1.runId, 'run-det');
    assert.ok(r1.status === 'verified-feasible');
  });

  it('respeta dependencias externas activas (FS/SS/FF) e ignora enlaces no vigentes', () => {
    const mk = () => [
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
    ];
    // FS (lag 0): B cannot start before A finishes (Tuesday 08:00 because A occupies Monday).
    {
      const links = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'FS' })];
      const input = standardInput(mk(), { externalLinks: links });
      const res = levelGlobalSharedResources({ ...input, runId: 'run-ext-fs' });
      assert.equal(res.status, 'verified-feasible');
      const { schedule } = scheduledMinutes(applyUpdates(input.projects, res.proposedUpdates), input.pools, input.sharedResources, input.resourceLinks, links);
      const a = timingOf(schedule, 'proj-a', 'tA');
      const b = timingOf(schedule, 'proj-b', 'tB');
      assert.equal(a.start, START);
      assert.ok(b.start >= a.end, 'FS: B debe empezar cuando termina A');
      assert.equal(b.start, at(1, 8));
    }
    // SS with 30 working-minute lag: B start >= shift(A start, +30).
    {
      const links = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'SS', lagMinutes: 30 })];
      const input = standardInput(mk(), { externalLinks: links });
      const res = levelGlobalSharedResources({ ...input, runId: 'run-ext-ss' });
      assert.equal(res.status, 'verified-feasible');
      const { schedule } = scheduledMinutes(applyUpdates(input.projects, res.proposedUpdates), input.pools, input.sharedResources, input.resourceLinks, links);
      const a = timingOf(schedule, 'proj-a', 'tA');
      const b = timingOf(schedule, 'proj-b', 'tB');
      assert.ok(b.start >= a.start + 30, 'SS+30: B debe respetar el lag de trabajo');
      assert.equal(a.start, START);
      assert.equal(b.start, at(1, 8));
    }
    // FF: B end >= A end.
    {
      const links = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'FF' })];
      const input = standardInput(mk(), { externalLinks: links });
      const res = levelGlobalSharedResources({ ...input, runId: 'run-ext-ff' });
      assert.equal(res.status, 'verified-feasible');
      const { schedule } = scheduledMinutes(applyUpdates(input.projects, res.proposedUpdates), input.pools, input.sharedResources, input.resourceLinks, links);
      const a = timingOf(schedule, 'proj-a', 'tA');
      const b = timingOf(schedule, 'proj-b', 'tB');
      assert.ok(b.end >= a.end, 'FF: B debe terminar cuando termina A o después');
      assertNoExcessOracle(res, input, input.sharedResources[0]!, input.pools[0]!, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]));
    }
    // Suspended external link is ignored: independent local resources, B still starts at START.
    {
      const independent = [
        project('proj-a', [mt('tA', 480, { resourceId: 'r-a' })], { resources: [localRes('r-a')] }),
        project('proj-b', [mt('tB', 480, { resourceId: 'r-b' })], { resources: [localRes('r-b')] }),
      ];
      const suspended = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'FS', status: 'suspended' })];
      const input = standardInput(independent, { externalLinks: suspended, resourceLinks: [], sharedResources: [] });
      const res = levelGlobalSharedResources({ ...input, runId: 'run-ext-suspended' });
      assert.equal(res.status, 'verified-feasible');
      const { schedule } = scheduledMinutes(applyUpdates(input.projects, res.proposedUpdates), input.pools, input.sharedResources, input.resourceLinks, suspended);
      assert.equal(timingOf(schedule, 'proj-b', 'tB').start, START, 'un enlace suspendido no debe imponer precedencia');
      // Same setup with an active FS link delays B until A finishes.
      const active = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'FS', status: 'valid' })];
      const inputActive = standardInput(independent, { externalLinks: active, resourceLinks: [], sharedResources: [] });
      const resActive = levelGlobalSharedResources({ ...inputActive, runId: 'run-ext-active' });
      assert.equal(resActive.status, 'verified-feasible');
      const { schedule: schedActive } = scheduledMinutes(applyUpdates(inputActive.projects, resActive.proposedUpdates), inputActive.pools, inputActive.sharedResources, inputActive.resourceLinks, active);
      assert.equal(timingOf(schedActive, 'proj-b', 'tB').start, at(1, 8), 'FS activo: B comienza en la siguiente ventana tras terminar A');
    }
  });

  it('nivela también recursos locales no enlazados dentro de cada proyecto', () => {
    const p = project('proj-a', [
      mt('t1', 480, { resourceId: 'r-own' }),
      mt('t2', 480, { resourceId: 'r-own' }),
    ], { resources: [localRes('r-own')] });
    const input = standardInput([p], { resourceLinks: [], sharedResources: [] });
    const res = levelGlobalSharedResources({ ...input, runId: 'run-local' });
    assert.equal(res.status, 'verified-feasible');
    assert.equal(res.proposedUpdates.length, 1);
    assert.equal(res.after?.localExcessUnitMinutes, 0);
    assert.ok((res.before.localExcessUnitMinutes ?? 0) > 0, 'la línea base local debe tener exceso');
    const { schedule } = scheduledMinutes(applyUpdates(input.projects, res.proposedUpdates), input.pools, input.sharedResources, input.resourceLinks);
    assert.equal(timingOf(schedule, 'proj-a', 't1').start, START);
    assert.equal(timingOf(schedule, 'proj-a', 't2').start, at(1, 8));
    assert.deepEqual(res.incompatibleRefs, []);
  });

  it('no inventa capacidad: recurso compartido con capacidad 0 o suspendido => infeasible-under-policy sin propuesta', () => {
    const variants = [
      { name: 'capacidad-cero', resource: shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person', capacityPct: 0 }) },
      { name: 'suspendido', resource: shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person', status: 'suspended' }) },
      { name: 'inactivo', resource: shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person', active: false }) },
    ];
    for (const v of variants) {
      const input = standardInput([
        project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
        project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
      ], { sharedResources: [v.resource] });
      const res = levelGlobalSharedResources({ ...input, runId: 'run-zero-' + v.name });
      assert.equal(res.status, 'infeasible-under-policy', `variante '${v.name}': estado ${res.status}`);
      assert.equal(res.proposedUpdates.length, 0, 'no debe proponer planes no verificables');
      assert.equal(res.alternatives.every((a) => a.feasible === false), true);
      assert.ok(res.verificationIssues.some((i) => i.code === 'shared-conflict' || i.code === 'shared-overload'));
    }
  });

  it('los materiales no se tratan como capacidad por intervalo ni bloquean la nivelación', () => {
    const steel = shared({ id: 'sr-steel', poolId: 'pool-main', name: 'Acero', kind: 'material', unit: 'kg', capacityPct: null });
    const proj = (id: string) => project(id, [mt('t' + id, 240, { resourceId: 'r-steel', amount: 100 })], { resources: [localRes('r-steel', 'material')] });
    const projects = [proj('a'), proj('b')];
    const links = projects.map((p) => rlink('lk-' + p.projectId, p.projectId, 'r-steel', 'sr-steel'));
    const input: GlobalLevelingInput = {
      projects, externalLinks: [], pools: [makePool('pool-main', [cal8('pool-cal')], 'pool-cal')],
      sharedResources: [steel], poolGroups: [], resourceLinks: links,
      policy: { evaluateAlternatives: false }, runId: 'run-material',
    };
    const res = levelGlobalSharedResources(input);
    assert.equal(res.status, 'verified-feasible');
    assert.equal(res.proposedUpdates.length, 0, 'el material no genera contención que desplace tareas');
    assert.equal(res.decisions.length, 0);
    assert.deepEqual(res.incompatibleRefs, []);
    const { schedule } = scheduledMinutes(projects, input.pools, input.sharedResources, links);
    assert.equal(timingOf(schedule, 'a', 'ta').start, START);
    assert.equal(timingOf(schedule, 'b', 'tb').start, START);
  });

  it('evalúa alternativas y calcula el frente de Pareto solo sobre candidatos factibles evaluados', () => {
    const fixed = project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', manual: { start: at(0, 10), end: at(0, 14) } })]);
    const flexible = project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]);
    const input = standardInput([flexible, fixed], {
      policy: { evaluateAlternatives: true, maxAttempts: 3, allowSplits: false, splitVsDelay: 'split-first', respectPriority: true },
    });
    const res = levelGlobalSharedResources({ ...input, runId: 'run-alt' });
    assert.equal(res.status, 'verified-feasible');
    assert.equal(res.heuristic, true);
    assert.equal(res.optimalityClaim, false);
    assert.equal(res.alternatives.length, 3);
    assert.deepEqual(res.alternatives.map((a) => a.id), ['policy', 'with-splits', 'no-priority']);
    const byId = new Map(res.alternatives.map((a) => [a.id, a]));
    assert.equal(byId.get('policy')!.splitCount, 0, 'la política base no autoriza divisiones');
    assert.ok(byId.get('with-splits')!.splitCount >= 1, 'la alternativa con divisiones debe dividir');
    assert.equal(byId.get('with-splits')!.feasible, true);
    assert.equal(res.selectedAlternativeId, 'policy', 'la política solicitada es factible y tiene preferencia');
    assert.ok(res.paretoFrontIds.includes('policy'));
    assert.ok(res.paretoFrontIds.includes('with-splits'));
    for (const id of res.paretoFrontIds) assert.equal(byId.get(id)!.feasible, true, 'el frente Pareto solo admite alternativas factibles');
    // Selecting a non-policy feasible alternative is only possible when it strictly wins the ranking,
    // and the result must say the policy did not reach feasibility.
    assert.equal(res.proposedUpdates.length, 1);
    const planA = res.proposedUpdates[0]!.project.professionalPlan!;
    assert.equal(planA.tasks.find((t) => t.id === 'tA')!.cuts, undefined, 'la propuesta seleccionada corresponde a la política base');
  });

  it('respeta contornos de asignación (sin aplanarlos) al colocar tareas en recursos compartidos', () => {
    const contour: ResourceContour = { kind: 'custom', weights: [1, 2, 2, 1], normalized: false };
    const profiled = mt('tA', 480, { resourceId: 'r-eng', amount: 40, contour });
    const flat = mt('tB', 480, { resourceId: 'r-eng', amount: 100 });
    const input = standardInput([
      project('proj-a', [profiled]),
      project('proj-b', [flat]),
    ]);
    const res = levelGlobalSharedResources({ ...input, runId: 'run-contour' });
    assert.equal(res.status, 'verified-feasible');
    assert.equal(res.proposedUpdates.length, 1);
    const updated = applyUpdates(input.projects, res.proposedUpdates);
    const taskA = updated.find((p) => p.projectId === 'proj-a')!.project.professionalPlan!.tasks[0]!;
    assert.deepEqual(taskA.assignments, profiled.assignments, 'el contorno y la cantidad no deben alterarse');
    assertNoExcessOracle(res, input, input.sharedResources[0]!, input.pools[0]!, new Map([['proj-a', 'r-eng'], ['proj-b', 'r-eng']]));
    const { schedule } = scheduledMinutes(updated, input.pools, input.sharedResources, input.resourceLinks);
    const a = timingOf(schedule, 'proj-a', 'tA');
    const b = timingOf(schedule, 'proj-b', 'tB');
    // 40% * weight 2 = 80% peak for A, flat 100% for B: they cannot overlap, so one is on Monday and the other Tuesday.
    assert.equal(a.start, START);
    assert.equal(b.start, at(1, 8));
  });

  it('sharedWorkingWindows proyecta las ventanas del pool en tiempo absoluto y respeta disponibilidad', () => {
    const pool = makePool('pool-main', [cal8('pool-cal'), cal247('pool-247')], 'pool-cal');
    const eng = shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'person' });
    const windows = sharedWorkingWindows(eng, pool, START, START + 3 * 1440);
    assert.ok(windows && windows.length >= 3);
    assert.deepEqual(windows[0], { start: START, end: at(0, 16) });
    assert.deepEqual(windows[1], { start: at(1, 8), end: at(1, 16) });
    for (const w of windows) {
      const epochDay = Math.floor(w.start / 1440);
      const weekday = (((epochDay + 4) % 7) + 7) % 7;
      assert.ok(weekday >= 1 && weekday <= 5, 'solo días laborables');
    }
    // Availability band with 0% removes capacity in that range (window split).
    const partial = shared({
      id: 'sr-part', poolId: 'pool-main', name: 'Parcial', kind: 'person',
      availability: [{ start: START + 120, end: START + 240, capacityPct: 0 }],
    });
    const partWindows = sharedWorkingWindows(partial, pool, START, START + 1440);
    assert.ok(partWindows);
    assert.deepEqual(partWindows, [
      { start: START, end: START + 120 },
      { start: START + 240, end: at(0, 16) },
    ]);
    // Material has no interval capacity; unresolved calendars return null (never guessed).
    assert.deepEqual(sharedWorkingWindows(shared({ id: 'sr-m', poolId: 'pool-main', name: 'M', kind: 'material' }), pool, START, START + 1440), []);
    assert.equal(sharedWorkingWindows(shared({ id: 'sr-n', poolId: 'pool-main', name: 'N', kind: 'person', calendarId: 'missing' }), pool, START, START + 1440), null);
  });

  it('el verificador independiente acepta la propuesta legítima y detecta manipulaciones', () => {
    const baseProjects = () => [
      project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]),
      project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })]),
    ];
    const base = standardInput(baseProjects());
    const partialPolicy = {
      protectManual: true, protectHardConstraints: true, requireZeroSharedExcess: true, requireZeroLocalExcess: true,
    };
    const run = (proposed: MultiProjectInputProject[], extra: Parameters<typeof verifyGlobalLeveling>[0]['policy'] = {}) =>
      verifyGlobalLeveling({
        baselineProjects: base.projects, proposedProjects: proposed, externalLinks: base.externalLinks,
        pools: base.pools, sharedResources: base.sharedResources, poolGroups: [], resourceLinks: base.resourceLinks,
        policy: { ...partialPolicy, ...extra },
      });

    // Sanity: unchanged baseline still overloads => never ok.
    const unchanged = run(JSON.parse(JSON.stringify(base.projects)) as MultiProjectInputProject[]);
    assert.equal(unchanged.ok, false);
    assert.equal(unchanged.status, 'no-solution-found');
    assert.ok(unchanged.issues.some((i) => i.code === 'shared-overload'));

    // Legitimate proposal from the leveler verifies ok (no new splits allowed here).
    const leveled = levelGlobalSharedResources({ ...base, runId: 'run-verify-ok' });
    assert.equal(leveled.status, 'verified-feasible');
    const good = run(applyUpdates(base.projects, leveled.proposedUpdates), { allowNewSplits: false, maxNewSplitsPerTask: 0 });
    assert.equal(good.ok, true);
    assert.equal(good.status, 'verified-feasible');
    assert.equal(good.metrics.sharedExcessUnitMinutes, 0);
    assert.ok(good.checkedTasks >= 2);

    // (a) structural field changed (duration).
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      proposed[0]!.project.professionalPlan!.tasks[0]!.duration = 240;
      const v = run(proposed, { allowNewSplits: false });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'protected-changed'));
    }
    // (b) assignment amount/contour changed.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      proposed[0]!.project.professionalPlan!.tasks[0]!.assignments[0]!.amount = 50;
      const v = run(proposed, { allowNewSplits: false });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'quantity-mismatch'));
    }
    // (c) new cut without leveling provenance.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      proposed[0]!.project.professionalPlan!.tasks[0]!.cuts = [{ id: 'c-sin-origen', after: 240, gap: { basis: 'working', minutes: 30 } }];
      const v = run(proposed, { allowNewSplits: true, maxNewSplitsPerTask: 2 });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'cut-unauthorized'));
    }
    // (d) new cut with wrong run identity.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      const plan = proposed[0]!.project.professionalPlan!;
      plan.leveling = { runId: 'run-otro', direction: 'forward', appliedAt: NOW_ISO, entries: [] };
      plan.tasks[0]!.cuts = [{
        id: 'c-run-malo', after: 240, gap: { basis: 'working', minutes: 30 },
        origin: { kind: 'leveling', runId: 'run-distinto', reason: 'x', createdAfter: 240, taskId: 'tA' },
      }];
      const v = run(proposed, { allowNewSplits: true, maxNewSplitsPerTask: 2 });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'cut-unauthorized'));
    }
    // (e) genuine leveling cut rejected when policy forbids new splits.
    {
      const fixed = project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', manual: { start: at(0, 10), end: at(0, 14) } })]);
      const flex = project('proj-a', [mt('tA', 480, { resourceId: 'r-eng' })]);
      const splitBase = standardInput([flex, fixed], {
        policy: { evaluateAlternatives: false, allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 },
      });
      const splitRes = levelGlobalSharedResources({ ...splitBase, runId: 'run-verify-split' });
      assert.equal(splitRes.status, 'verified-feasible');
      const proposed = applyUpdates(splitBase.projects, splitRes.proposedUpdates);
      const vOk = verifyGlobalLeveling({
        baselineProjects: splitBase.projects, proposedProjects: proposed, externalLinks: [], pools: splitBase.pools,
        sharedResources: splitBase.sharedResources, poolGroups: [], resourceLinks: splitBase.resourceLinks,
        policy: { ...partialPolicy, allowNewSplits: true, maxNewSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 },
      });
      assert.equal(vOk.ok, true);
      const vForbidden = verifyGlobalLeveling({
        baselineProjects: splitBase.projects, proposedProjects: proposed, externalLinks: [], pools: splitBase.pools,
        sharedResources: splitBase.sharedResources, poolGroups: [], resourceLinks: splitBase.resourceLinks,
        policy: { ...partialPolicy, allowNewSplits: false, maxNewSplitsPerTask: 0 },
      });
      assert.equal(vForbidden.ok, false);
      assert.ok(vForbidden.issues.some((i) => i.code === 'cut-unauthorized'));
    }
    // (f) protected task moved.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      proposed[1]!.project.professionalPlan!.tasks[0]!.leveledStart = at(2, 8);
      const v = run(proposed, { allowNewSplits: false, protectedTaskKeys: [taskKey('proj-b', 'tB')] });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'protected-changed'));
    }
    // (g) non-plan project data changed (historical/management fields).
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      (proposed[0]!.project as unknown as Record<string, unknown>).name = 'Nombre alterado';
      const v = run(proposed, { allowNewSplits: false });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'historical-changed'));
    }
    // (h) plan resources changed.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates));
      proposed[0]!.project.professionalPlan!.resources[0]!.capacityPct = 10;
      const v = run(proposed, { allowNewSplits: false });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'identity-changed'));
    }
    // (i) missing project.
    {
      const proposed = cloning(applyUpdates(base.projects, leveled.proposedUpdates)).slice(1);
      const v = run(proposed, { allowNewSplits: false });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'identity-changed'));
    }
    // (j) modified baseline cut (lost geometry).
    {
      const tA = mt('tA', 480, { resourceId: 'r-eng' });
      tA.cuts = [{ id: 'u1', after: 240, gap: { basis: 'working', minutes: 60 }, origin: { kind: 'user' } }];
      const withCut = standardInput([project('proj-a', [tA]), project('proj-b', [mt('tB', 480, { resourceId: 'r-eng' })])]);
      const proposed = cloning(withCut.projects);
      proposed[0]!.project.professionalPlan!.tasks[0]!.cuts![0]!.after = 120;
      const v = verifyGlobalLeveling({
        baselineProjects: withCut.projects, proposedProjects: proposed, externalLinks: [], pools: withCut.pools,
        sharedResources: withCut.sharedResources, poolGroups: [], resourceLinks: withCut.resourceLinks, policy: partialPolicy,
      });
      assert.equal(v.ok, false);
      assert.ok(v.issues.some((i) => i.code === 'cut-invalid'));
    }
    // (k) manual dates that violate an active external dependency: the joint schedule is infeasible and the verifier refuses.
    {
      const manualProjects = [
        project('proj-a', [mt('tA', 240, { resourceId: 'r-eng', manual: { start: at(0, 12), end: at(0, 16) } })]),
        project('proj-b', [mt('tB', 240, { resourceId: 'r-eng', manual: { start: at(0, 8), end: at(0, 12) } })]),
      ];
      const links = [xlink('x1', 'proj-a', 'tA', 'proj-b', 'tB', { type: 'FS' })];
      const input = standardInput(manualProjects, { externalLinks: links });
      const v = verifyGlobalLeveling({
        baselineProjects: input.projects, proposedProjects: cloning(input.projects), externalLinks: links, pools: input.pools,
        sharedResources: input.sharedResources, poolGroups: [], resourceLinks: input.resourceLinks, policy: partialPolicy,
      });
      assert.equal(v.ok, false);
      assert.equal(v.status, 'infeasible-under-policy');
      assert.ok(v.blockingReasons.length > 0);
    }
    // (l) kind mismatch link => incompatible-refs.
    {
      const tool = shared({ id: 'sr-eng', poolId: 'pool-main', name: 'Ana', kind: 'equipment' });
      const v = verifyGlobalLeveling({
        baselineProjects: base.projects, proposedProjects: cloning(applyUpdates(base.projects, leveled.proposedUpdates)),
        externalLinks: [], pools: base.pools, sharedResources: [tool], poolGroups: [], resourceLinks: base.resourceLinks, policy: partialPolicy,
      });
      assert.equal(v.ok, false);
      assert.equal(v.status, 'incompatible-refs');
      assert.ok(v.incompatibleRefs.some((i) => i.code === 'kind-mismatch'));
    }
  });
});
