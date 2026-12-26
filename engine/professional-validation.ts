import { effectiveTaskDuration } from './professional-splits.js';
import { isFlatContour, validateContour } from './professional-contours.js';
import { validateResourceGroups } from './resource-rbs.js';
import { checkRule } from './recurrence-model.js';
import { ProjectClock } from './professional-calendar.js';
import { MAX_MINOR } from './management-types.js';
import { topologicalSort } from './graph.js';
import { isValidIsoDate } from './calendar.js';
import { CONSTRAINTS, HORIZON_MINUTES, MAX_CUTS_PER_PLAN, MAX_CUTS_PER_TASK, MAX_INSTANT, MIN_INSTANT, PROFESSIONAL_ENGINE, RESOURCE_TYPES, TASK_TYPES, type ProfessionalPlan } from './professional-types.js';

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => typeof value === 'object' && value !== null && !Array.isArray(value);
const range = (value: unknown, min: number, max: number, integer = true): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
const text = (value: unknown, max: number, required = false): value is string =>
  typeof value === 'string' && value.length <= max && (!required || Boolean(value.trim()));
const id = (value: unknown): value is string =>
  text(value, 100, true) && !['__proto__', 'constructor', 'prototype'].includes(value);
const oneOf = (value: unknown, options: readonly string[]) => typeof value === 'string' && options.includes(value);
const basis = (value: unknown) => oneOf(value, ['working', 'elapsed']);
const instant = (value: unknown): value is number => range(value, MIN_INSTANT, MAX_INSTANT);
const interval = (value: unknown, allowsZero: boolean): value is Data & { start: number; end: number } =>
  object(value) && instant(value.start) && instant(value.end) && value.end >= value.start + Number(!allowsZero);
const date = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1900-01-01' && value <= '2399-12-31' && isValidIsoDate(value);
const list = (value: unknown, max: number): value is unknown[] => Array.isArray(value) && value.length <= max;
const shifts = (value: unknown) => list(value, 24) && value.every((shift) => object(shift) &&
  range(shift.start, 0, 1439) && range(shift.end, shift.start + 1, shift.start + 1440));

export function validateProfessionalPlan(value: unknown): { plan: ProfessionalPlan } | { error: string } {
  const error = (field: string) => ({ error: `Plan profesional · ${field} contiene un valor no válido.` });
  if (!object(value)) return error('plan');
  const v3 = value.engine === 'working-minutes/v3';
  const v4 = value.engine === 'working-minutes/v4';
  const v5 = value.engine === 'working-minutes/v5';
  const v6 = value.engine === 'working-minutes/v6';
  const supportsV5 = v5 || v6;
  const supportsCuts = v4 || supportsV5;
  const supportsSeries = v3 || v4 || supportsV5;
  const backwards = object(value.backward) && instant(value.backward.finishBy) && typeof value.backward.useStart === 'boolean';
  const validEngineShape = supportsCuts
    ? (value.backward === undefined || backwards) && (value.series === undefined || (list(value.series, 500) && value.series.length > 0))
    : v3
      ? list(value.series, 500) && value.series.length > 0 && (value.backward === undefined || backwards)
      : value.series === undefined && (value.engine === PROFESSIONAL_ENGINE ? value.backward === undefined : value.engine === 'working-minutes/v2' && backwards);
  if (!validEngineShape || !instant(value.start) ||
      !text(value.timeZone, 100, true) || /^[+-]/.test(value.timeZone) ||
      !range(value.minutesPerDay, 1, 1440) || !range(value.minutesPerWeek, 1, 10080)) {
    return error('motor, inicio, zona o equivalencias');
  }
  try { new Intl.DateTimeFormat('es', { timeZone: value.timeZone }); }
  catch { return error('zona horaria IANA'); }
  const origin = (value as unknown as ProfessionalPlan).backward?.finishBy ?? value.start;
  const horizon = (point: unknown) => instant(point) && Math.abs(point - origin) <= HORIZON_MINUTES;
  if (object(value.backward) && value.backward.useStart && !horizon(value.start)) return error('horizonte desde el objetivo');
  if (!list(value.calendars, 500) || !list(value.tasks, 5000) || !list(value.dependencies, 25_000) || !list(value.resources, 500)) {
    return error('listas de calendarios, tareas, dependencias o recursos');
  }
  const calendars = new Set<string>();
  for (const [index, item] of value.calendars.entries()) {
    if (!object(item) || !id(item.id) || calendars.has(item.id) || !text(item.name, 200, true) ||
        !list(item.week, 7) || item.week.length !== 7 || !item.week.every(shifts) || !list(item.exceptions, 5000)) {
      return error(`calendario ${index + 1}`);
    }
    calendars.add(item.id);
    const dates = new Set<string>();
    for (const exception of item.exceptions) {
      if (!object(exception) || !date(exception.date) || dates.has(exception.date) ||
          !shifts(exception.shifts) || !text(exception.label, 200)) return error(`excepciones de ${item.name}`);
      dates.add(exception.date);
    }
  }
  const calendarId = (candidate: unknown) => id(candidate) && calendars.has(candidate);
  if (!calendarId(value.calendarId)) return error('calendario del proyecto');
  if (value.resourceGroups !== undefined) {
    if (!v6) return error('jerarquía RBS (resourceGroups) requiere motor working-minutes/v6');
    if (!list(value.resourceGroups, 1000)) return error('resourceGroups');
    for (const [gi, g] of value.resourceGroups.entries()) {
      if (!object(g) || !id(g.id) || !text(g.name, 200, true) ||
          (g.parentId !== null && !id(g.parentId)) ||
          (g.code !== undefined && !text(g.code, 80)) ||
          (g.category !== undefined && !text(g.category, 120)) ||
          (g.order !== undefined && !range(g.order, -1_000_000, 1_000_000)) ||
          (g.notes !== undefined && !text(g.notes, 4000)) ||
          (g.collapsed !== undefined && typeof g.collapsed !== 'boolean') ||
          (g.projectId !== undefined && !id(g.projectId)) ||
          (g.scope !== undefined && g.scope !== 'local' && g.scope !== 'shared-candidate')) {
        return error(`grupo RBS ${gi + 1}`);
      }
    }
  }
  const resources = new Map<string, unknown>();
  for (const [index, item] of value.resources.entries()) {
    if (!object(item) || !id(item.id) || resources.has(item.id) || !text(item.name, 200, true) ||
        !oneOf(item.kind, RESOURCE_TYPES) || (item.rate !== null && !range(item.rate, 0, 1e9, false)) ||
        !text(item.unit, 30) || !list(item.availability, 5000) ||
        (item.source !== undefined && !text(item.source, 2000)) ||
        (item.code !== undefined && !text(item.code, 80)) ||
        (item.groupId !== undefined && item.groupId !== null && !id(item.groupId)) ||
        (item.category !== undefined && !text(item.category, 120)) ||
        (item.active !== undefined && typeof item.active !== 'boolean') ||
        (item.owner !== undefined && !text(item.owner, 200)) ||
        (item.skills !== undefined && (!list(item.skills, 50) || !item.skills.every((s) => text(s, 80, true)))) ||
        (item.notes !== undefined && !text(item.notes, 4000)) ||
        (item.costPerUnit !== undefined && item.costPerUnit !== null && !range(item.costPerUnit, 0, 1e9, false)) ||
        (item.projectId !== undefined && !id(item.projectId)) ||
        (item.scope !== undefined && item.scope !== 'local' && item.scope !== 'shared-candidate')) return error(`recurso ${index + 1}`);
    const hasV6ResFields = item.code !== undefined || item.groupId !== undefined || item.category !== undefined ||
      item.active !== undefined || item.owner !== undefined || item.skills !== undefined ||
      item.notes !== undefined || item.costPerUnit !== undefined || item.projectId !== undefined || item.scope !== undefined;
    if (hasV6ResFields && !v6) return error(`metadatos RBS/extendidos de ${item.name} requieren motor working-minutes/v6`);
    if (item.kind === 'material' ? item.calendarId !== null || item.capacityPct !== null || item.availability.length > 0 || !item.unit.trim()
      : (item.calendarId !== null && !calendarId(item.calendarId)) || !range(item.capacityPct, 0, 10_000, false)) {
      return error(`calendario, unidad o capacidad de ${item.name}`);
    }
    let end = MIN_INSTANT;
    for (const window of item.availability) {
      if (!interval(window, false) || window.start < end || !range(window.capacityPct, 0, 10_000, false)) return error(`disponibilidad de ${item.name}`);
      end = window.end;
    }
    resources.set(item.id, item.kind);
  }
  const tasks = new Set<string>();
  const taskCodes = new Set<string>();
  let assignmentCount = 0;
  for (const [index, item] of value.tasks.entries()) {
    if (!object(item) || !id(item.id) || tasks.has(item.id) || !text(item.title, 500, true) ||
        (item.code !== undefined && !text(item.code, 80, true)) ||
        (item.notes !== undefined && !text(item.notes, 10_000)) ||
        !text(item.owner, 200) || (item.parentId !== null && !id(item.parentId)) ||
        (item.calendarId !== null && !calendarId(item.calendarId)) || !range(item.duration, 0, HORIZON_MINUTES) ||
        !basis(item.basis) || !oneOf(item.type, TASK_TYPES) || (item.work !== null && !range(item.work, 0, 1e9, false)) ||
        !range(item.priority, 0, 100) || (item.deadline !== null && !horizon(item.deadline)) ||
        (item.leveledStart !== undefined && !horizon(item.leveledStart)) ||
        (item.leveledEnd !== undefined && !horizon(item.leveledEnd)) ||
        (item.source !== undefined && !text(item.source, 2000)) ||
        !list(item.assignments, 500) || (item.manual !== null &&
          (!interval(item.manual, true) || !horizon(item.manual.start) || !horizon(item.manual.end)))) return error(`tarea ${index + 1}`);
    tasks.add(item.id);
    if (typeof item.code === 'string') {
      const code = item.code.trim().toLowerCase();
      if (taskCodes.has(code)) return error(`código duplicado de ${item.title}`);
      taskCodes.add(code);
    }
    const constraint = item.constraint;
    if (!object(constraint) || !oneOf(constraint.kind, CONSTRAINTS) ||
        ((constraint.kind === 'ASAP' || constraint.kind === 'ALAP') ? constraint.at !== null : !horizon(constraint.at))) {
      return error(`restricción de ${item.title}`);
    }
    if (item.type === 'fixed-duration' && item.work !== null) return error(`trabajo almacenado de ${item.title}`);
    assignmentCount += item.assignments.length;
    if (assignmentCount > 25_000) return error('límite de asignaciones');
    const assigned = new Set<string>();
    for (const allocation of item.assignments) {
      if (!object(allocation) || !id(allocation.resourceId) || !resources.has(allocation.resourceId)) {
        return error(`asignaciones de ${item.title}`);
      }
      const isMat = resources.get(allocation.resourceId) === 'material';
      if (assigned.has(allocation.resourceId) || (allocation.ignoreCalendar !== undefined && typeof allocation.ignoreCalendar !== 'boolean') ||
          !range(allocation.amount, 0.000001, isMat ? 1e9 : 10_000, false)) {
        return error(`asignaciones de ${item.title}`);
      }
      if (allocation.contour !== undefined) {
        const contourErr = validateContour(allocation.contour, isMat);
        if (contourErr) return error(`${contourErr} en ${item.title}`);
        if (!supportsV5 && !isFlatContour(allocation.contour as unknown as import('./professional-types.js').ResourceContour)) {
          return error(`perfiles variables de dedicación de ${item.title} requieren motor working-minutes/v5 o superior`);
        }
      }
      assigned.add(allocation.resourceId);
    }
  }
  const plan = value as unknown as ProfessionalPlan;
  const parents = new Set<string>();
  const hierarchy = [];
  for (const task of plan.tasks) {
    if (task.parentId === null) continue;
    if (!tasks.has(task.parentId)) return error(`tarea superior de ${task.title}`);
    parents.add(task.parentId);
    hierarchy.push({ predecessorId: task.parentId, successorId: task.id });
  }
  if (topologicalSort([...tasks], hierarchy).hasCycles) return error('jerarquía cíclica');
  for (const task of plan.tasks) {
    if (parents.has(task.id) && (task.manual || task.assignments.length || task.constraint.kind !== 'ASAP' ||
        task.deadline !== null || task.leveledStart !== undefined || task.leveledEnd !== undefined || task.work !== null || task.calendarId !== null ||
        (task.cuts !== undefined && task.cuts.length > 0))) return error(`campos de resumen de ${task.title}`);
  }
  const resourceKindMap = new Map(plan.resources.map((res) => [res.id, { kind: res.kind }]));
  let totalCuts = 0;
  let hasLevelingCutProvenance = false;
  const hasNonFlatContour = plan.tasks.some((t) =>
    t.assignments.some((a) => a.contour !== undefined && !isFlatContour(a.contour)),
  );
  for (const task of plan.tasks) {
    if (task.cuts === undefined) continue;
    if (!supportsCuts) return error(`cortes de ${task.title} requieren motor working-minutes/v4 o v5`);
    if (!list(task.cuts, MAX_CUTS_PER_TASK)) return error(`número de cortes de ${task.title} (máximo ${MAX_CUTS_PER_TASK})`);
    if (task.cuts.length === 0) return error(`lista de cortes vacía en ${task.title}`);
    if (parents.has(task.id)) return error(`los resúmenes no admiten cortes (${task.title})`);
    const effDuration = effectiveTaskDuration(task, resourceKindMap);
    if (effDuration === null || effDuration <= 0) return error(`duración efectiva no válida para dividir ${task.title}`);
    totalCuts += task.cuts.length;
    if (totalCuts > MAX_CUTS_PER_PLAN) return error(`límite global de cortes (${MAX_CUTS_PER_PLAN})`);
    const cutIds = new Set<string>();
    let prevAfter = 0;
    for (const cut of task.cuts) {
      if (!object(cut) || !id(cut.id) || cutIds.has(cut.id) ||
          !range(cut.after, prevAfter + 1, effDuration - 1) ||
          (cut.reason !== undefined && !text(cut.reason, 300)) ||
          !object(cut.gap)) {
        return error(`corte de ${task.title}`);
      }
      const gap = cut.gap;
      if (gap.basis === 'working' || gap.basis === 'elapsed') {
        if (!range(gap.minutes, 1, HORIZON_MINUTES)) return error(`duración de pausa de ${task.title}`);
      } else if (gap.basis === 'resumeNotBefore') {
        if (!horizon(gap.at)) return error(`fecha de reanudación de ${task.title}`);
      } else {
        return error(`base de pausa de ${task.title}`);
      }
      if (cut.origin !== undefined) {
        if (!object(cut.origin)) return error(`procedencia de corte de ${task.title}`);
        if (cut.origin.kind === 'user') {
          // valid
        } else if (cut.origin.kind === 'leveling') {
          if (!supportsV5) return error(`procedencia de corte automático de ${task.title} requiere motor working-minutes/v5 o superior`);
          if (!id(cut.origin.runId) || !text(cut.origin.reason, 400)) return error(`metadatos de procedencia de corte de ${task.title}`);
          if (cut.origin.createdAfter !== undefined && !range(cut.origin.createdAfter, 1, HORIZON_MINUTES)) {
            return error(`createdAfter de corte de ${task.title}`);
          }
          if (cut.origin.createdGap !== undefined) {
            if (!object(cut.origin.createdGap)) return error(`createdGap de corte de ${task.title}`);
            const cg = cut.origin.createdGap;
            if (cg.basis === 'working' || cg.basis === 'elapsed') {
              if (!range(cg.minutes, 1, HORIZON_MINUTES)) return error(`createdGap de corte de ${task.title}`);
            } else if (cg.basis === 'resumeNotBefore') {
              if (!horizon(cg.at)) return error(`createdGap de corte de ${task.title}`);
            } else {
              return error(`createdGap de corte de ${task.title}`);
            }
          }
          if (cut.origin.modifiedByUser !== undefined && typeof cut.origin.modifiedByUser !== 'boolean') {
            return error(`modifiedByUser de corte de ${task.title}`);
          }
          if (cut.origin.taskId !== undefined && !id(cut.origin.taskId)) {
            return error(`taskId de procedencia de corte de ${task.title}`);
          }
          hasLevelingCutProvenance = true;
        } else {
          return error(`tipo de procedencia de corte de ${task.title}`);
        }
      }
      cutIds.add(cut.id);
      prevAfter = cut.after;
    }
  }
  if (v4 && totalCuts === 0) return error('el motor working-minutes/v4 requiere al menos una tarea dividida');
  const edges = new Set<string>();
  for (const [index, item] of value.dependencies.entries()) {
    if (!object(item) || !id(item.id) || edges.has(item.id) || !id(item.predecessorId) || !id(item.successorId) ||
        !tasks.has(item.predecessorId) || !tasks.has(item.successorId) || parents.has(item.predecessorId) || parents.has(item.successorId) ||
        !oneOf(item.type, ['FS', 'SS', 'FF', 'SF']) || !basis(item.basis) || !range(item.lag, -HORIZON_MINUTES, HORIZON_MINUTES)) {
      return error(`dependencia ${index + 1}`);
    }
    edges.add(item.id);
  }
  if (value.baseline !== undefined) {
    const baseline = value.baseline;
    if (!object(baseline) || !text(baseline.name, 200, true) || !text(baseline.capturedAt, 60, true) ||
        !Number.isFinite(Date.parse(baseline.capturedAt)) || !list(baseline.entries, 5000)) return error('línea base');
    const entries = new Set<string>();
    for (const item of baseline.entries) {
      if (!interval(item, true) || !id(item.taskId) || entries.has(item.taskId)) return error('fechas de línea base');
      if (item.segments !== undefined) {
        if (!list(item.segments, 5000)) return error('segmentos de línea base');
        let segPrev = item.start;
        for (const seg of item.segments) {
          if (!interval(seg, false) || seg.start < segPrev || seg.end > item.end) return error('intervalo de segmento de línea base');
          segPrev = seg.end;
        }
      }
      const imported = item.imported;
      if (imported !== undefined && (!object(imported) || !basis(imported.basis) ||
          typeof imported.currency !== 'string' || !/^[A-Z]{3}$/.test(imported.currency) ||
          (imported.budget !== null && !range(imported.budget, 0, MAX_MINOR)) ||
          (imported.duration !== null && !range(imported.duration, 0, HORIZON_MINUTES)) ||
          (imported.work !== null && !range(imported.work, 0, 1e9)))) return error('datos de línea base importada');
      entries.add(item.taskId);
    }
  }
  if (supportsSeries && (v3 || plan.series !== undefined)) {
    const byId=new Map(plan.tasks.map(t=>[t.id,t]));
    const all=new Set<string>();
    const roots=new Set<string>();
    const active=new Set<string>();
    const clock=new ProjectClock(plan.timeZone);
    let versions=0, slots=0, members=0;
    for(const series of plan.series!){
      if(!series || !id(series.id) || all.has(series.id) || series.zone!==plan.timeZone ||
        typeof series.ended!=='boolean' || !Array.isArray(series.revisions) || !series.revisions.length ||
        (versions+=series.revisions.length)>2000 || !Array.isArray(series.slots) || !series.slots.length ||
        (slots+=series.slots.length)>20000) return error('serie, zona o límite histórico (2.000 revisiones, 20.000 fechas)');
      roots.add(series.id);
      all.add(series.id);
      for(const revision of series.revisions){
        try {
          checkRule(revision.rule);
          clock.parseLocal(revision.rule.start,revision.rule.fold);
          if(revision.from!==null) clock.parseLocal(revision.from);
        } catch {return error('regla de recurrencia');}
        const t=revision.template;
        if(!t || Object.keys(t).some(k=>!['title','owner','basis','duration','calendarId','assignments'].includes(k)) ||
          !text(t.title,500,true) || !text(t.owner,200) || !basis(t.basis) || !range(t.duration,0,HORIZON_MINUTES) ||
          (t.calendarId!==null&&!calendarId(t.calendarId)) || !Array.isArray(t.assignments) ||
          t.assignments.length>500 || (members+=t.assignments.length)>25000) return error('plantilla de serie');
        const assigned=new Set<string>();
        for(const a of t.assignments){
          if(!a || !resources.has(a.resourceId) || assigned.has(a.resourceId) ||
            !range(a.amount,0.000001,resources.get(a.resourceId)==='material'?1e9:10000,false) ||
            (a.ignoreCalendar!==undefined&&typeof a.ignoreCalendar!=='boolean')) return error('asignación de plantilla');
          assigned.add(a.resourceId);
        }
      }
      const dates=new Set<string>();
      let count=0;
      for(const slot of series.slots){
        if(!slot || !id(slot.id) || all.has(slot.id) || !instant(slot.instant) ||
          !range(slot.revision,0,series.revisions.length-1) || !oneOf(slot.state,['active','retired','cancelled','omitted']) ||
          !text(slot.nominal,16,true) || dates.has(slot.nominal) || clock.localText(slot.instant)!==slot.nominal)
          return error('identidad o fecha de ocurrencia');
        const {rule,from}=series.revisions[slot.revision];
        if(slot.nominal<rule.start || (from!==null && rule.start<from) ||
          slot.nominal.slice(10)!==rule.start.slice(10) || (rule.until && slot.nominal.slice(0,10)>rule.until) ||
          clock.parseLocal(slot.nominal,rule.fold)!==slot.instant) return error('fecha nominal y revisión');
        all.add(slot.id);
        dates.add(slot.nominal);
        if(slot.state==='active'){
          if(!horizon(slot.instant) || byId.get(slot.id)?.parentId!==series.id || parents.has(slot.id))
            return error('ocurrencia sin hoja propia. Utiliza el editor de recurrencias');
          active.add(slot.id);
          count++;
        } else if(tasks.has(slot.id)) return error('ocurrencia inactiva vinculada');
      }
      if(Boolean(count)!==tasks.has(series.id) || (count && byId.get(series.id)?.parentId!==null))
        return error('resumen de serie');
    }
    for(const t of plan.tasks) if(t.parentId && roots.has(t.parentId) && !active.has(t.id))
      return error('una serie sólo admite sus propias ocurrencias');
  }
  if (value.leveling !== undefined) {
    const lvl = value.leveling;
    if (
      !object(lvl) || !id(lvl.runId) || !oneOf(lvl.direction, ['forward', 'backward']) ||
      !text(lvl.appliedAt, 60, true) || !Number.isFinite(Date.parse(lvl.appliedAt)) ||
      (lvl.sourceRevision !== undefined && (!range(lvl.sourceRevision, 1, Number.MAX_SAFE_INTEGER))) ||
      !list(lvl.entries, 5000)
    ) {
      return error('metadatos de nivelación');
    }
    const seenLvl = new Set<string>();
    let hasCreatedCuts = false;
    for (const entry of lvl.entries) {
      if (
        !object(entry) || !id(entry.taskId) || !tasks.has(entry.taskId) || seenLvl.has(entry.taskId) ||
        !oneOf(entry.boundKind, ['startNotBefore', 'finishNotAfter']) || !horizon(entry.boundAt) ||
        (entry.previousLeveledStart !== undefined && !horizon(entry.previousLeveledStart)) ||
        (entry.previousLeveledEnd !== undefined && !horizon(entry.previousLeveledEnd)) ||
        (entry.createdCutIds !== undefined && (!list(entry.createdCutIds, MAX_CUTS_PER_TASK) || !entry.createdCutIds.every(id))) ||
        !text(entry.reason, 400)
      ) {
        return error('decisión de nivelación');
      }
      if (Array.isArray(entry.createdCutIds) && entry.createdCutIds.length > 0) {
        if (!supportsV5) return error('cortes generados por nivelación requieren motor working-minutes/v5 o superior');
        hasCreatedCuts = true;
      }
      seenLvl.add(entry.taskId);
    }
    if (v5 && !hasNonFlatContour && !hasLevelingCutProvenance && !hasCreatedCuts) {
      return error('el motor working-minutes/v5 requiere perfiles variables o cortes automáticos');
    }
  } else if (v5 && !hasNonFlatContour && !hasLevelingCutProvenance) {
    return error('el motor working-minutes/v5 requiere perfiles variables o cortes automáticos');
  }
  if (v6) {
    const rbsErrors = validateResourceGroups(plan.resourceGroups, plan.resources);
    if (rbsErrors.length > 0) return { error: `Plan profesional · ${rbsErrors[0]}` };
  }
  return { plan };
}
