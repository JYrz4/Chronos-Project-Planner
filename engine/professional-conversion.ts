import { createQuickGanttProject } from './demoData.js';
import { ProjectClock } from './professional-calendar.js';
import { emptyMinuteTask, newProfessionalPlan, timeMinutes, type MinuteCalendar, type MinuteResource } from './professional-types.js';
import type { ChronosProject } from './types.js';

export function createMinuteProject(name: string, civilStart: string, timeZone: string): ChronosProject {
  const start = new ProjectClock(timeZone).parseLocal(civilStart);
  const shell = createQuickGanttProject(name, civilStart.slice(0, 10), []);
  return {
    ...shell, modelVersion: 3, category: 'professional', objective: '', description: '',
    phases: [], baselines: [], activeBaselineId: null, changeLog: [],
    professionalPlan: newProfessionalPlan(timeZone, start),
  };
}

export function previewMinuteConversion(source: ChronosProject, zone: string): { project: ChronosProject; notes: string[] } {
  if (source.professionalPlan) throw new Error('El proyecto ya utiliza el motor por minutos.');
  const clock = new ProjectClock(zone);
  const dayMinutes = timeMinutes(source.calendar.hoursPerDay, 'h', 'working', newProfessionalPlan(zone, 0));
  const open = dayMinutes > 16 * 60 ? 0 : 480;
  const localStart = (date: string) => clock.parseLocal(`${date}T${String(open / 60).padStart(2, '0')}:00`);
  const project = createMinuteProject(`${source.name.slice(0, 170)} · copia por minutos`, clock.localText(localStart(source.startDate)), zone);
  project.category = source.category === 'simulation' ? 'simulation' : 'professional';
  project.description = source.description;
  project.objective = source.objective;
  const plan = project.professionalPlan!;
  const days = source.calendar.dayMode === 'calendar' ? [0, 1, 2, 3, 4, 5, 6] : source.calendar.workingDays;
  plan.minutesPerDay = dayMinutes;
  plan.minutesPerWeek = dayMinutes * Math.max(1, days.length);
  const week = (duration: number): MinuteCalendar['week'] => Array.from({ length: 7 }, (_, day) =>
    days.includes(day) && duration > 0 ? [{ start: open, end: open + duration }] : []);
  plan.calendars = [{
    id: plan.calendarId, name: 'Jornada de conversión', week: week(dayMinutes),
    exceptions: source.calendar.dayMode === 'calendar' ? [] :
      [...new Map(source.calendar.holidays.map((item) => [item.date, item])).values()].map((item) => ({ date: item.date, shifts: [], label: item.name })),
  }];
  const notes = [
    `Equivalencia de conversión: un día = ${dayMinutes} minutos. Apertura local a las ${String(open / 60).padStart(2, '0')}:00.`,
    'La copia usa duración fija. El esfuerzo, el avance, las fases, las líneas base y PERT históricos se consultan en el original.',
  ];
  const parents = new Set(source.tasks.flatMap((task) => task.parentId ? [task.parentId] : []));
  const priority = { low: 25, medium: 50, high: 75, critical: 100 } as const;
  plan.tasks = [...source.tasks].sort((a, b) => a.order - b.order).map((task) => ({
    ...emptyMinuteTask(task.id, task.title, parents.has(task.id) || task.isMilestone ? 0 : task.durationDays * dayMinutes),
    code: task.code,
    parentId: task.parentId,
    owner: task.ownerName,
    priority: priority[task.priority],
    ...(task.constraintStartDate ? { constraint: { kind: 'SNET' as const, at: localStart(task.constraintStartDate) } } : {}),
    deadline: task.deadlineDate ? clock.parseLocal(new Date(Date.parse(task.deadlineDate + 'T00:00:00Z') + 86400000).toISOString().slice(0, 16)) : null,
  }));
  plan.dependencies = source.dependencies.map((edge) => ({
    id: edge.id, predecessorId: edge.predecessorId, successorId: edge.successorId,
    type: edge.type, lag: edge.lagDays * dayMinutes, basis: 'working',
  }));
  const mapped = new Map<string, MinuteResource>();
  const taskMap = new Map(plan.tasks.map((task) => [task.id, task]));
  for (const resource of source.resources) {
    if (resource.kind === 'material') {
      notes.push(`${resource.name}: la unidad y la cantidad deben indicarse en la copia. La dedicación anterior queda en el original.`);
      continue;
    }
    const calendarId = `resource-${plan.calendars.length}`;
    const minutes = timeMinutes(resource.dailyCapacityHours, 'h', 'working', plan);
    plan.calendars.push({ id: calendarId, name: resource.name, week: week(minutes),
      exceptions: [...new Set(resource.unavailableDates)].map((date) => ({ date, shifts: [], label: 'Ausencia importada' })) });
    const converted: MinuteResource = { id: resource.id, name: resource.name, kind: 'person', calendarId,
      capacityPct: 100, rate: resource.userHourlyCost, unit: '', availability: [] };
    mapped.set(resource.id, converted);
    plan.resources.push(converted);
  }
  for (const allocation of source.assignments) {
    if (!mapped.has(allocation.resourceId) || !allocation.allocationPct) continue;
    const task = taskMap.get(allocation.taskId);
    if (!task || !task.duration || parents.has(allocation.taskId)) {
      notes.push('Una asignación histórica a un hito o resumen se conserva en el original.');
      continue;
    }
    task.assignments.push({ resourceId: allocation.resourceId, amount: allocation.allocationPct });
  }
  return { project, notes: [...new Set(notes)] };
}
