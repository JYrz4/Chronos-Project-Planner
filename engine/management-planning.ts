import { createMinuteProject } from './professional-conversion.js';
import { isFlatContour } from './professional-contours.js';
import { analyzeMinuteLoad, editTaskQuantity } from './professional-resources.js';
import { scheduleProfessional, type MinuteSchedule } from './professional-scheduler.js';
import { emptyMinuteTask, planningFloor, type Interval, type MinuteDependency, type MinuteTask, type ProfessionalPlan } from './professional-types.js';
import { observations, projectEconomics } from './management-economics.js';
import { newManagement, type ComparisonSnapshot, type Forecast, type Management, type ScenarioEvent } from './management-types.js';
import type { ChronosProject } from './types.js';
import { validateProjectPayload } from './validation.js';

export function previewRemaining(plan: ProfessionalPlan, management: Management, now: string): {
  forecast: Forecast | null; issues: string[];
} {
  const asOf = management.statusAt;
  const actual = observations(management.execution, asOf);
  const parents = new Set(plan.tasks.map((task) => task.parentId));
  const tasks: MinuteTask[] = [];
  const anchors = new Map<string, string>();
  const issues: string[] = [];
  const cutWarnings: string[] = [];
  const existing = new Set(plan.tasks.map(({ id }) => id));
  const edgeIds = new Set(plan.dependencies.map(({ id }) => id));
  const distinct = (used: Set<string>, prefix: string, index: number) => {
    let id = prefix + index;
    while (used.has(id)) id += '_';
    used.add(id);
    return id;
  };
  for (const task of plan.tasks) {
    if (parents.has(task.id)) { tasks.push(task); continue; }
    const observed = actual.get(task.id);
    const progress = observed?.progress;
    if (progress?.state === 'done') {
      const { cuts: _doneCuts, ...withoutCuts } = task;
      tasks.push({ ...withoutCuts, type: 'fixed-duration', work: null, basis: 'elapsed',
        duration: progress.actualFinish! - progress.actualStart!, assignments: [], leveledStart: undefined,
        manual: { start: progress.actualStart!, end: progress.actualFinish! } });
      continue;
    }
    if (progress?.actualStart != null) {
      const remaining = observed?.remaining;
      if (remaining?.duration == null && remaining?.work == null) {
        issues.push(`${task.title} · indique duración o trabajo restante.`);
        continue;
      }
      if (task.manual) {
        issues.push(`${task.title} · revise sus fechas manuales antes de prever el trabajo pendiente.`);
        continue;
      }
      const id = distinct(existing, 'actual-start-', anchors.size);
      anchors.set(task.id, id);
      const startConstraint = ['SNET', 'SNLT', 'MSO'].includes(task.constraint.kind);
      const { cuts: origCuts, ...withoutCuts } = task;
      if (origCuts?.length) {
        cutWarnings.push(`${task.title} · las pausas originales sobre duración total no se extrapolan al tramo pendiente; revise o añada pausas sobre el trabajo restante.`);
      }
      if (task.assignments.some((a) => a.contour && !isFlatContour(a.contour))) {
        cutWarnings.push(`${task.title} · el perfil de dedicación variable se aplica desde el inicio del tramo pendiente; revise sus bandas si ya se ejecutó parte del trabajo.`);
      }
      tasks.push({ ...emptyMinuteTask(id, `${task.title} · inicio real`, 0),
        constraint: startConstraint ? task.constraint : { kind: 'ASAP', at: null },
        manual: { start: progress.actualStart, end: progress.actualStart } });
      tasks.push({ ...withoutCuts, leveledStart: Math.max(asOf, task.leveledStart ?? asOf),
        constraint: startConstraint ? { kind: 'ASAP', at: null } : task.constraint,
        type: remaining.duration === null ? 'fixed-work' : 'fixed-duration',
        work: remaining.duration === null ? remaining.work : null, duration: remaining.duration ?? task.duration });
      continue;
    }
    if (task.manual && task.manual.start < asOf) issues.push(`${task.title} · contiene fechas manuales anteriores al estado sin ejecución confirmada.`);
    tasks.push({ ...task, leveledStart: Math.max(asOf, task.leveledStart ?? asOf) });
  }
  if (issues.length) return { forecast: null, issues };
  const edges = plan.dependencies.map((edge) => ({
    ...edge,
    predecessorId: edge.type[0] === 'S' ? anchors.get(edge.predecessorId) ?? edge.predecessorId : edge.predecessorId,
    successorId: edge.type[1] === 'S' ? anchors.get(edge.successorId) ?? edge.successorId : edge.successorId,
  }));
  for (const [successorId, predecessorId] of anchors) {
    edges.push({ id: distinct(edgeIds, 'actual-anchor-', edges.length), predecessorId, successorId, type: 'FS', lag: 0, basis: 'elapsed' });
  }
  const schedule = scheduleProfessional({ ...plan, tasks, dependencies: edges });
  const names = new Map(tasks.map((task) => [task.id, task.title]));
  const messages = [...cutWarnings, ...schedule.conflicts.map((item) => `${names.get(item.taskIds[0]) ?? 'Plan'} · ${item.message}`)];
  if (!schedule.valid) return { forecast: null, issues: messages };
  return {
    forecast: { asOf, approvedAt: now, finish: schedule.finish,
      entries: plan.tasks.flatMap((task) => {
        const time = schedule.byTask.get(task.id);
        return time ? [{ taskId: task.id, start: time.start, end: time.end }] : [];
      }) },
    issues: messages,
  };
}

export function comparisonSnapshot(plan: ProfessionalPlan, management: Management, calculated?: MinuteSchedule): ComparisonSnapshot {
  const schedule = calculated ?? scheduleProfessional(plan);
  const asOf = management.scenario?.clock ?? management.statusAt;
  const report = projectEconomics(plan, management, schedule, asOf);
  const load = analyzeMinuteLoad(plan, schedule);
  const updated = new Map(management.forecast?.entries.map((item) => [item.taskId, item]));
  const milestones = plan.tasks.flatMap((task) => {
    const timing = schedule.byTask.get(task.id);
    return timing && !timing.summary && timing.start === timing.end ? [{ taskId: task.id, name: task.title, at: updated.get(task.id)?.end ?? timing.end }] : [];
  });
  return {
    start: schedule.start, finish: schedule.valid ? management.forecast?.finish ?? schedule.finish : null,
    estimated: report.estimate, actual: report.actual, pendingWork: report.pendingWork, currency: management.currency, timeZone: plan.timeZone,
    milestones, excessMinutes: load.complete && schedule.valid ? load.resources.reduce((total, item) => total + item.excessMinutes, 0) : null,
    risks: management.risks.filter((item) => item.state === 'open').length,
    issues: management.issues.filter((item) => item.state === 'open' && item.at <= asOf).length,
  };
}

export function totalsByCurrency(items: ReadonlyArray<{ currency: string; actual: number | null }>): Map<string, number | null> {
  const totals = new Map<string, number | null>();
  for (const item of items) {
    const before = totals.has(item.currency) ? totals.get(item.currency)! : 0;
    const next = before === null || item.actual === null ? null : before + item.actual;
    totals.set(item.currency, next !== null && Number.isSafeInteger(next) ? next : null);
  }
  return totals;
}

export function makeScenario(project: ChronosProject, name: string, baselineId: string | null = null): ChronosProject {
  if (!project.professionalPlan || !project.management || !project.revision || !project.lineage) {
    throw new Error('Guarde primero el proyecto por minutos con gestión activada.');
  }
  const original = project.management;
  const baseline = baselineId ? original.baselines.find((item) => item.id === baselineId) : undefined;
  if (baselineId && !baseline) throw new Error('La línea base no existe.');
  const plan = baseline?.plan ?? project.professionalPlan;
  const data = baseline ? { ...newManagement(original.statusAt, baseline.currency), budgets: baseline.budgets, rates: baseline.rates } : original;
  const summary = comparisonSnapshot(plan, data);
  const copy = structuredClone(project);
  return { ...copy, id: `scenario-${crypto.randomUUID()}`, modelVersion: 4, name, category: 'simulation', isDemo: false,
    revision: undefined, lineage: undefined, professionalPlan: structuredClone(plan),
    management: { ...structuredClone(data), forecast: null, scenario: { clock: original.scenario?.clock ?? original.statusAt,
      origin: { projectId: project.id, name: project.name, revision: project.revision, lineage: project.lineage, baselineId, summary },
      events: [] } } };
}

export function blankScenario(name: string, start: string, zone: string, currency: string, example: boolean): ChronosProject {
  const project = createMinuteProject(name, start, zone);
  const plan = project.professionalPlan!;
  if (example) {
    plan.resources = [{ id: 'tech', name: 'Técnico de pruebas', kind: 'person', calendarId: null, capacityPct: 100, rate: 45, unit: '', availability: [] }];
    plan.tasks = [{ ...emptyMinuteTask('work', 'Preparar banco', 480), assignments: [{ resourceId: 'tech', amount: 100 }] },
      emptyMinuteTask('delivery', 'Entrega', 0)];
    plan.dependencies = [{ id: 'edge', predecessorId: 'work', successorId: 'delivery', type: 'FS', basis: 'working', lag: 0 }];
  }
  return { ...project, modelVersion: 4, category: 'simulation',
    management: { ...newManagement(plan.start, currency), scenario: { clock: plan.start, origin: null, events: [] } } };
}

type ScenarioAction =
  | { kind: 'absence' | 'breakdown'; resourceId: string; window: Interval }
  | { kind: 'delay' | 'deadline' | 'duration' | 'cost'; targetId: string; value: number }
  | { kind: 'scope'; task: MinuteTask }
  | { kind: 'dependency'; edge: MinuteDependency }
  | { kind: 'resource'; taskId: string; resourceId: string; amount: number }
  | { kind: 'completion'; taskId: string; actual: Interval };

export function simulateEvent(project: ChronosProject, action: ScenarioAction, info: Pick<ScenarioEvent, 'id' | 'description'>, recordedAt: string): ChronosProject {
  const data = project.management;
  const plan = project.professionalPlan;
  const scenario = data?.scenario;
  if (!data || !scenario || !plan) throw new Error('Abra un escenario para simular una consecuencia.');
  const now = scenario.clock;
  if (scenario.events.some((event) => event.id === info.id)) return project;
  let nextPlan = plan;
  let management = data;
  let target: string;
  const update = (id: string, change: (task: MinuteTask) => MinuteTask) => {
    if (!plan.tasks.some((task) => task.id === id)) throw new Error('Seleccione una tarea existente.');
    return { ...plan, tasks: plan.tasks.map((task) => task.id === id ? change(task) : task) };
  };
  switch (action.kind) {
    case 'absence':
    case 'breakdown': {
      target = action.resourceId;
      const { start, end } = action.window;
      const resource = plan.resources.find((item) => item.id === target);
      if (!resource || resource.kind === 'material' || start < now || end <= start) throw new Error('Indique un recurso renovable y una ventana futura válida.');
      const availability = resource.availability.flatMap((item) => {
        if (item.start >= end || item.end <= start) return [item];
        return [...(item.start < start ? [{ ...item, end: start }] : []), ...(item.end > end ? [{ ...item, start: end }] : [])];
      });
      availability.push({ start, end, capacityPct: 0 });
      availability.sort((a, b) => a.start - b.start);
      nextPlan = { ...plan, resources: plan.resources.map((item) => item.id === target ? { ...item, availability } : item) };
      break;
    }
    case 'delay':
      target = action.targetId;
      nextPlan = update(target, (task) => {
        if (task.manual) throw new Error('Revise las fechas manuales de la tarea antes de retrasarla.');
        return { ...task, leveledStart: Math.max(planningFloor(plan), task.leveledStart ?? planningFloor(plan), action.value) };
      });
      break;
    case 'deadline':
      target = action.targetId;
      nextPlan = update(target, (task) => ({ ...task, deadline: action.value }));
      break;
    case 'duration':
      target = action.targetId;
      nextPlan = update(target, (task) => editTaskQuantity(task, 'duration', action.value, new Map(plan.resources.map((resource) => [resource.id, resource]))));
      break;
    case 'cost':
      target = action.targetId;
      if (!plan.resources.some((item) => item.id === target)) throw new Error('Seleccione un recurso para actualizar la tarifa.');
      management = { ...data, rates: [...data.rates.filter((rate) => rate.resourceId !== target || rate.from !== now),
        { resourceId: target, from: now, amount: action.value, source: info.description }] };
      break;
    case 'scope':
      target = action.task.id;
      nextPlan = { ...plan, tasks: [...plan.tasks, action.task] };
      break;
    case 'dependency':
      target = action.edge.successorId;
      nextPlan = { ...plan, dependencies: [...plan.dependencies.filter((edge) => edge.id !== action.edge.id), action.edge] };
      break;
    case 'resource':
      target = action.taskId;
      nextPlan = update(target, (task) => ({ ...task, assignments: [...task.assignments.filter((item) => item.resourceId !== action.resourceId),
        ...(action.amount === 0 ? [] : [{ resourceId: action.resourceId, amount: action.amount }])] }));
      break;
    case 'completion':
      target = action.taskId;
      if (!plan.tasks.some((item) => item.id === target) || action.actual.end > now) throw new Error('Indique una tarea y un fin hasta el reloj simulado.');
      management = { ...data, execution: [...data.execution, { id: info.id, taskId: target, at: now, recordedAt,
        replaces: null, source: info.description, kind: 'progress', state: 'done', physical: 10000,
        actualStart: action.actual.start, actualFinish: action.actual.end }] };
      break;
  }
  const candidate = { ...project, professionalPlan: nextPlan, management: { ...management, forecast: null,
    scenario: { ...scenario, events: [...scenario.events, { ...info, at: now, kind: action.kind, target }] } } };
  const validation = validateProjectPayload(candidate);
  if (!validation.ok) throw new Error(validation.errors.join(' '));
  if (action.kind === 'completion') {
    const data = validation.project.management!;
    data.forecast = previewRemaining(nextPlan, { ...data, statusAt: now }, recordedAt).forecast;
  }
  return validation.project;
}

export function previewIssueEffect(project: ChronosProject, issueId: string, decisionAt: string): ChronosProject {
  const management = project.management;
  const plan = project.professionalPlan;
  const issue = management?.issues.find((item) => item.id === issueId);
  if (!management || !plan || !issue || issue.taskIds.length !== 1 || (issue.cost === null && issue.delay === null)) {
    throw new Error('Indique una tarea y al menos un impacto para preparar la propuesta.');
  }
  if (management.changes.some((item) => item.issueId === issueId && item.decision === 'approved')) throw new Error('La consecuencia ya se aplicó.');
  const id = issue.taskIds[0];
  const original = scheduleProfessional(plan);
  const previous = original.byTask.get(id);
  if (!original.valid || !previous || previous.summary) throw new Error('La consecuencia requiere una tarea calculable.');
  const observed = observations(management.execution, management.statusAt).get(id);
  if (issue.delay !== null && (observed?.progress?.actualStart != null || observed?.work || plan.tasks.find((item) => item.id === id)?.manual)) {
    throw new Error('La tarea tiene fechas protegidas. Use la previsión de trabajo pendiente.');
  }
  const nextPlan = issue.delay === null ? plan : { ...plan, tasks: plan.tasks.map((item) => item.id === id ?
    { ...item, leveledStart: Math.max(previous.start, management.statusAt) + issue.delay! } : item) };
  const updated = scheduleProfessional(nextPlan);
  if (!updated.valid) throw new Error(updated.conflicts.filter((issue) => issue.severity === 'error').map((issue) => issue.message).join(' '));
  const budget = management.budgets.find((entry) => entry.taskId === id);
  const existing = budget?.fixed ?? 0;
  const budgets = issue.cost === null ? management.budgets : [
    ...management.budgets.filter((entry) => entry.taskId !== id), {
      taskId: id, total: budget?.total ?? null, fixed: existing + issue.cost, source: issue.description,
    },
  ];
  const change = {
    id: crypto.randomUUID(), issueId, before: `Fin del proyecto ${new Date(original.finish * 60000).toISOString()}`,
    proposal: `Consecuencia de ${issue.description}`, reason: issue.action, impact: `Fin del proyecto ${new Date(updated.finish * 60000).toISOString()}`,
    decision: 'approved' as const, decisionAt, at: management.statusAt, taskIds: [id],
  };
  const checked = validateProjectPayload({ ...project, professionalPlan: nextPlan, management: { ...management, budgets,
    changes: [...management.changes, change], forecast: null } });
  if (!checked.ok) throw new Error(checked.errors.join(' '));
  return checked.project;
}
