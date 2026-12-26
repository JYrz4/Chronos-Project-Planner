import { IMPORT_FIELDS, type ImportField, type ReviewEdit, type ReviewRow } from './document-import.js';
import { ProjectClock } from './professional-calendar.js';
import { readDuration, readShifts } from './professional-input.js';
import { scheduleProfessional } from './professional-scheduler.js';
import { CONSTRAINTS, emptyMinuteTask, type ConstraintKind, type MinuteDependency, type MinuteTask } from './professional-types.js';
import { isValidActivityCode, parseDepType, parsePredecessorTokens } from './tabular.js';
import type { ChronosProject } from './types.js';
import { validateProjectPayload } from './validation.js';

type Values = Partial<Record<ImportField, string>>;
const number = (raw: string) => raw.trim() ? Number(raw.trim().replace(/%$/, '').replace(',', '.')) : NaN;
const dayList = (raw: string) => raw.split(/[,;\s]+/).filter(Boolean).map(Number);
function provenance(row: ReviewRow, values: Values): string {
  const refs = Object.entries(values).flatMap(([field, value]) => value ?
    [`${IMPORT_FIELDS[field as ImportField]} · ${[...new Set(row.options[field as ImportField]?.filter((option) => option.value === value).map((option) => option.source))].join(' / ') || 'Revisión manual'}`] : []);
  const source = [...new Set([...row.sources, ...refs])].join('\n');
  if (source.length > 2000) throw new Error('Las referencias superan el espacio disponible. Divide los documentos de origen.');
  return source;
}

export function buildMinuteDocumentProject(base: ChronosProject, rows: ReviewRow[], edits: Readonly<Record<string, ReviewEdit>>,
  fragments: readonly string[] = []): { project: ChronosProject; warnings: string[] } | { errors: string[] } {
  if (!base.professionalPlan) return { errors: ['Elige un proyecto por minutos.'] };
  const plan = { ...base.professionalPlan, tasks: [...base.professionalPlan.tasks], dependencies: [...base.professionalPlan.dependencies],
    calendars: [...base.professionalPlan.calendars], resources: [...base.professionalPlan.resources] };
  const clock = new ProjectClock(plan.timeZone);
  const errors: string[] = [];
  const warnings: string[] = [];
  const selected = rows.filter((row) => edits[row.id]?.include ?? true)
    .map((row) => ({ row, values: { ...row.initial, ...edits[row.id]?.values }, source: row.sources.at(-1) ?? row.id }));
  if (!selected.length) return { errors: ['Seleccione al menos una tarea o recurso.'] };
  const resByName = new Map<string, string | null>();
  const normalize = (raw: string) => raw.trim().toLowerCase();
  for (const resource of plan.resources) {
    const key = normalize(resource.name);
    resByName.set(key, resByName.has(key) ? null : resource.id);
  }
  for (const { row, values, source } of selected) {
    for (const field of row.fields) if (values[field] === undefined) errors.push(`${source}: revise «${IMPORT_FIELDS[field]}».`);
    if (!row.resource) continue;
    try {
      const name = values.resource?.trim();
      if (!name || resByName.has(normalize(name))) throw new Error('Indique un nombre de recurso nuevo e inequívoco.');
      const shifts = values.hours ? readShifts(values.hours) : [];
      const days = dayList(values.workdays ?? '');
      if (shifts.length && (!days.length || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) {
        throw new Error('Indique los días del horario como números del 0 al 6, separados por comas.');
      }
      if ((values.capacity || days.length) && !shifts.length) {
        throw new Error('Los días o la capacidad en h/día requieren un horario explícito para crear la jornada.');
      }
      if (values.capacity && Number.isFinite(number(values.capacity))) {
        const sum = shifts.reduce((total, shift) => total + shift.end - shift.start, 0);
        if (number(values.capacity) * 60 !== sum) throw new Error('La capacidad en horas contradice las franjas declaradas.');
      } else if (values.capacity) throw new Error('La capacidad en h/día debe ser numérica.');
      const capacityPct = values.capacityPercent ? number(values.capacityPercent) : shifts.length ? 100 : NaN;
      if (!Number.isFinite(capacityPct)) throw new Error('Indique la capacidad porcentual o una jornada explícita.');
      const rate = values.rate ? number(values.rate) : null;
      const baseCalendar = plan.calendars.find((item) => item.id === plan.calendarId)!;
      const absences = [...new Set((values.unavailable ?? '').split(/[,;\s]+/).filter(Boolean))];
      const calendarId = shifts.length || absences.length ? crypto.randomUUID() : null;
      if (calendarId) plan.calendars.push({ id: calendarId, name,
        week: shifts.length ? Array.from({ length: 7 }, (_, index) => days.includes(index) ? shifts : []) : baseCalendar.week,
        exceptions: absences.map((date) => ({ date, shifts: [], label: 'Ausencia importada' })),
      });
      const id = crypto.randomUUID();
      plan.resources.push({ id, name, calendarId, kind: 'person', capacityPct, rate, unit: '', availability: [], source: provenance(row, values) });
      resByName.set(normalize(name), id);
    } catch (error) { errors.push(`${source}: ${(error as Error).message}`); }
  }
  const byCode = new Map(plan.tasks.filter((task) => task.code).map((task) => [normalize(task.code!), task.id]));
  const pending: Array<{ task: MinuteTask; values: Values; source: string }> = [];
  for (const { row, values, source } of selected) {
    if (row.resource) continue;
    try {
      const code = values.code?.trim() ?? '';
      if (!isValidActivityCode(code) || byCode.has(normalize(code))) throw new Error('Indique un código de tarea nuevo y válido.');
      if (!values.title?.trim()) throw new Error('Indique el nombre de la tarea.');
      const duration = readDuration(values.duration ?? '', 'working', plan, 'd');
      const task = { ...emptyMinuteTask(crypto.randomUUID(), values.title.trim(), duration), code, owner: values.owner ?? '', source: provenance(row, values) };
      const constraint = (values.constraint || (values.start ? 'SNET' : plan.backward ? 'ALAP' : 'ASAP')).trim().toUpperCase() as ConstraintKind;
      if (!CONSTRAINTS.includes(constraint)) throw new Error('Indique una restricción válida: ASAP, ALAP, SNET, SNLT, FNET, FNLT, MSO o MFO.');
      if (values.start && values.constraintDate && values.start !== values.constraintDate) throw new Error('El inicio y la fecha de restricción difieren.');
      const mandatoryDate = values.constraintDate || values.start || '';
      if (['ASAP', 'ALAP'].includes(constraint) && mandatoryDate) throw new Error('Esta restricción no admite una fecha obligatoria.');
      task.constraint = { kind: constraint, at: ['ASAP', 'ALAP'].includes(constraint) ? null : clock.parseLocal(mandatoryDate.replace(' ', 'T')) };
      if (values.deadline) {
        let due = values.deadline.replace(' ', 'T');
        if (/^\d{4}-\d{2}-\d{2}$/.test(due)) {
          clock.parseLocal(due + 'T12:00');
          due = new Date(Date.parse(due + 'T00:00:00Z') + 86400000).toISOString().slice(0, 16);
        }
        task.deadline = clock.parseLocal(due);
      }
      if (values.assigned || values.allocation) {
        const resource = resByName.get(normalize(values.assigned ?? ''));
        const amount = number(values.allocation ?? '');
        if (!resource || !Number.isFinite(amount)) throw new Error('Indique un recurso existente y su dedicación o cantidad explícita.');
        task.assignments = [{ resourceId: resource, amount }];
      }
      if (values.work) {
        const work = readDuration(values.work, 'working', plan, 'h');
        if (!task.assignments.length) throw new Error('El trabajo explícito requiere una asignación renovable para calcular las fechas.');
        const assigned = plan.resources.find((res) => res.id === task.assignments[0].resourceId);
        if (assigned?.kind === 'material' || Math.abs(task.duration * task.assignments[0].amount / 100 - work) > 1e-8) {
          throw new Error('El trabajo explícito contradice duración × dedicación.');
        }
        task.type = 'fixed-work';
        task.work = work;
      }
      const kept = (['phase', 'notes', 'requirement', 'deliverable', 'acceptance', 'progress', 'pertO', 'pertM', 'pertP'] as const)
        .flatMap((field) => values[field] ? [`${IMPORT_FIELDS[field]} · ${values[field]}`] : []);
      if (kept.length) {
        Object.assign(task, { notes: kept.join('\n') });
        warnings.push('Los campos descriptivos, el avance y las estimaciones PERT de la propuesta se conservan como notas.');
      }
      plan.tasks.push(task);
      byCode.set(normalize(code), task.id);
      pending.push({ task, values, source });
    } catch (error) { errors.push(`${source}: ${(error as Error).message}`); }
  }
  const known = new Set(byCode.keys());
  for (const { task, values, source } of pending) {
    try {
      const type = parseDepType(values.type);
      if (type === null) throw new Error('El tipo de dependencia debe ser FS, SS, FF o SF.');
      const lag = values.lag ? readDuration(values.lag, 'working', plan, 'd') : 0;
      const parsed = parsePredecessorTokens(values.predecessors ?? '', type ?? 'FS', 0, known);
      if (parsed.errors.length) throw new Error(parsed.errors.join(' '));
      warnings.push(...parsed.warnings);
      const dependencies: MinuteDependency[] = parsed.specs.map((edge) => ({
        id: crypto.randomUUID(), predecessorId: byCode.get(normalize(edge.code))!, successorId: task.id, type: edge.type,
        lag: edge.lagDays ? edge.lagDays * plan.minutesPerDay : lag, basis: 'working',
      }));
      if (values.lag && !dependencies.length) throw new Error('El desfase requiere una predecesora.');
      plan.dependencies.push(...dependencies);
    } catch (error) { errors.push(`${source}: ${(error as Error).message}`); }
  }
  if (errors.length) return { errors };
  const project = { ...base, professionalPlan: plan, description: [base.description, ...fragments].filter(Boolean).join('\n\n') };
  const checked = validateProjectPayload(project);
  if (!checked.ok) return { errors: checked.errors };
  const schedule = scheduleProfessional(plan);
  if (!schedule.valid) return { errors: schedule.conflicts.filter((issue) => issue.severity === 'error').map((issue) =>
    `${plan.tasks.find((task) => task.id === issue.taskIds[0])?.title ?? 'Plan'}: ${issue.message}`) };
  return { project: checked.project, warnings: [...new Set([...warnings, ...schedule.conflicts.map((item) => item.message)])] };
}
