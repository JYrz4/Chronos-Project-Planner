import { splitSummary } from './professional-splits.js';
import { seriesIndex } from './recurrence-model.js';
import { decimalPlaces, divideRoundedRatio, effectiveExecution, observations, projectEconomics } from './management-economics.js';
import { comparisonSnapshot, totalsByCurrency } from './management-planning.js';
import { xmlEscape } from './mspdi-xml.js';
import { CalendarIndex, ProjectClock, WorkAxis } from './professional-calendar.js';
import { serializeCsvRows, type CsvSeparator } from './professional-csv.js';
import { analyzeMinuteLoad, isOverload } from './professional-resources.js';
import { computeAllGroupAggregations, computeResourceHistogram, detectAvailabilityIssues } from './resource-analytics.js';
import { resolveTaskDurations, scheduleProfessional } from './professional-scheduler.js';
import { buildStyledXlsx } from './professional-xlsx.js';
import type { ChronosProject } from './types.js';

export const PROFESSIONAL_REPORT_KINDS = [
  { id: 'overview', label: 'Plan general' },
  { id: 'schedule', label: 'Cronograma' },
  { id: 'tasks', label: 'Tareas' },
  { id: 'milestones', label: 'Hitos' },
  { id: 'overdue', label: 'Tareas vencidas' },
  { id: 'responsibilities', label: 'Responsabilidades' },
  { id: 'resource-load', label: 'Carga de recursos' },
  { id: 'calendars', label: 'Calendarios' },
  { id: 'budget', label: 'Presupuesto' },
  { id: 'expenses', label: 'Gastos' },
  { id: 'evm', label: 'Valor ganado' },
  { id: 'variances', label: 'Desviaciones' },
  { id: 'status-at', label: 'Seguimiento a una fecha' },
  { id: 'risks-issues', label: 'Riesgos e incidencias' },
  { id: 'deliverables', label: 'Entregables' },
  { id: 'scenarios', label: 'Comparación de escenarios' },
  { id: 'portfolio', label: 'Cartera' },
] as const;

export type ProfessionalReportKind = typeof PROFESSIONAL_REPORT_KINDS[number]['id'];
export type ReportGroupBy = 'none' | 'parent' | 'owner' | 'status' | 'currency';

export interface ReportFilterSupport {
  owner: boolean;
  resourceId: boolean;
  status: boolean;
  critical: boolean;
  overdue: boolean;
  dateRange: boolean;
  note?: string;
}

const ALL_TASK_FILTERS: ReportFilterSupport = {
  owner: true, resourceId: true, status: true, critical: true, overdue: true, dateRange: true,
};

/** Declarative filter capability matrix shared by the report engine and Reports UI. */
export const REPORT_FILTER_SUPPORT: Record<ProfessionalReportKind, ReportFilterSupport> = {
  overview: ALL_TASK_FILTERS,
  schedule: ALL_TASK_FILTERS,
  tasks: ALL_TASK_FILTERS,
  milestones: ALL_TASK_FILTERS,
  overdue: ALL_TASK_FILTERS,
  responsibilities: ALL_TASK_FILTERS,
  'resource-load': { owner: false, resourceId: true, status: false, critical: false, overdue: false, dateRange: false, note: 'Admite filtro por recurso.' },
  calendars: { owner: false, resourceId: false, status: false, critical: false, overdue: false, dateRange: false, note: 'Muestra la definición completa de calendarios.' },
  budget: ALL_TASK_FILTERS,
  expenses: ALL_TASK_FILTERS,
  evm: { ...ALL_TASK_FILTERS, note: 'La fila «Global» siempre refleja el proyecto completo sin filtrar; si hay filtros activos se añade «Subconjunto filtrado».' },
  variances: ALL_TASK_FILTERS,
  'status-at': ALL_TASK_FILTERS,
  'risks-issues': { owner: true, resourceId: true, status: false, critical: true, overdue: false, dateRange: true, note: 'Filtra por responsable del registro, fechas (revisión/incidencia) o tareas vinculadas.' },
  deliverables: ALL_TASK_FILTERS,
  scenarios: { owner: false, resourceId: false, status: false, critical: false, overdue: false, dateRange: false, note: 'Compara instantáneas globales de escenarios.' },
  portfolio: { owner: false, resourceId: false, status: false, critical: false, overdue: false, dateRange: false, note: 'Agrega proyectos completos sin filtrar por tarea.' },
};

export interface ProfessionalReportConfig {
  kind: ProfessionalReportKind;
  title?: string;
  statusAt?: number;
  dateFrom?: string;
  dateTo?: string;
  filterStatus?: 'all' | 'pending' | 'active' | 'blocked' | 'done';
  onlyCritical?: boolean;
  onlyOverdue?: boolean;
  owner?: string;
  resourceId?: string;
  groupBy?: ReportGroupBy;
  columns?: string[];
  portfolioProjects?: readonly ChronosProject[];
  comparisonProject?: ChronosProject;
}

export interface ReportColumn {
  key: string;
  label: string;
  align?: 'left' | 'right';
}

export interface ReportKpi {
  label: string;
  value: string;
  kind: 'real' | 'planned' | 'simulation' | 'neutral';
}

export interface ProfessionalReportData {
  kind: ProfessionalReportKind;
  title: string;
  subtitle: string;
  projectName: string;
  projectCode: string;
  revisionLabel: string;
  timeZone: string;
  currency: string;
  referenceDate: string;
  generatedAt: string;
  dataOriginBadge: 'Datos reales y planificados' | 'Incluye simulación (escenario)';
  notes: string[];
  kpis: ReportKpi[];
  allColumns: ReportColumn[];
  columns: ReportColumn[];
  groups: Array<{ label: string; rows: Array<Record<string, string | number | null>> }>;
}

const TASK_STATE_ES: Record<string, string> = {
  pending: 'Pendiente',
  active: 'En curso',
  blocked: 'Bloqueada',
  done: 'Terminada',
};
const RISK_STATE_ES: Record<string, string> = {
  open: 'Abierto',
  mitigated: 'Mitigado',
  closed: 'Cerrado',
};
const ISSUE_STATE_ES: Record<string, string> = {
  open: 'Abierta',
  closed: 'Cerrada',
};
const RES_KIND_ES: Record<string, string> = {
  person: 'Persona',
  equipment: 'Equipo',
  material: 'Material',
  service: 'Servicio',
};
const COST_TYPE_ES: Record<string, string> = {
  work: 'Trabajo',
  fixed: 'Fijo',
  equipment: 'Equipo',
  facility: 'Instalación',
  material: 'Material',
  service: 'Servicio',
};

function fmtLocal(minute: number, clock: ProjectClock): string {
  return clock.localText(minute).replace('T', ' ');
}

function moneyDecimal(minor: number | null | undefined, currency: string): number | null {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return null;
  const places = decimalPlaces(currency);
  return Number((minor / 10 ** places).toFixed(places));
}

function fmtMoney(minor: number | null | undefined, currency: string): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '—';
  const places = decimalPlaces(currency);
  return `${(minor / 10 ** places).toLocaleString('es-ES', { minimumFractionDigits: places, maximumFractionDigits: places })} ${currency}`;
}

function htmlEsc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function svgEsc(text: string): string {
  return xmlEscape(text);
}

export function buildProfessionalReport(
  project: ChronosProject,
  config: ProfessionalReportConfig,
): ProfessionalReportData {
  const plan = project.professionalPlan;
  if (!plan && config.kind !== 'portfolio') {
    throw new Error('Los informes profesionales requieren un proyecto por minutos (Chronos 2.0).');
  }

  const mgmt = project.management;
  const currency = mgmt?.currency ?? 'EUR';
  const timeZone = plan?.timeZone ?? 'Europe/Madrid';
  const clock = new ProjectClock(timeZone);
  const occurrences = plan?.series ? seriesIndex(plan) : null;
  const hasCuts = Boolean(plan?.tasks.some((t) => (t.cuts?.length ?? 0) > 0));
  const hasLeveling = Boolean(plan?.leveling?.entries.length || plan?.tasks.some((t) => t.leveledStart !== undefined || t.leveledEnd !== undefined));
  const lvlMap = new Map((plan?.leveling?.entries ?? []).map((e) => [e.taskId, e]));
  const schedule = plan ? scheduleProfessional(plan) : null;
  const asOf = config.statusAt ?? mgmt?.statusAt ?? schedule?.start ?? Math.floor(Date.now() / 60000);
  const econ = plan && mgmt && schedule ? projectEconomics(plan, mgmt, schedule, asOf) : null;
  const obsMap = mgmt ? observations(mgmt.execution, asOf) : null;
  const load = plan && schedule ? analyzeMinuteLoad(plan, schedule) : null;
  const parents = new Set(plan?.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])) ?? []);
  const taskMap = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);
  const resMap = new Map(plan?.resources.map((r) => [r.id, r]) ?? []);
  const calIndex = plan ? new CalendarIndex(plan.timeZone, plan.calendars) : null;
  const projectCalIntervals = plan && calIndex ? calIndex.calendar(plan.calendarId) : null;
  const summaryWorkCache = new Map<string, number>();
  const summaryWorkingMinutes = (start: number, end: number): number => {
    if (!projectCalIntervals || end <= start) return 0;
    const key = `${start}:${end}`;
    const cached = summaryWorkCache.get(key);
    if (cached !== undefined) return cached;
    const total = new WorkAxis(start, end, projectCalIntervals, () => {}).between(start, end);
    summaryWorkCache.set(key, total);
    return total;
  };
  const taskTitleOf = (taskId: string): string =>
    taskMap.get(taskId)?.title ?? econ?.baseline?.plan.tasks.find((t) => t.id === taskId)?.title ?? taskId;

  const isScenario = Boolean(mgmt?.scenario);
  const referenceDate = plan ? fmtLocal(asOf, clock) : project.startDate;
  const kindMeta = PROFESSIONAL_REPORT_KINDS.find((k) => k.id === config.kind);
  const title = config.title?.trim() || `${kindMeta?.label ?? 'Informe'} · ${project.name}`;
  const notes: string[] = [];
  const kpis: ReportKpi[] = [];
  let allColumns: ReportColumn[] = [];
  const rawRows: Array<{ row: Record<string, string | number | null>; groupMeta: Record<string, string> }> = [];

  if (isScenario) {
    notes.push('ATENCIÓN: Este proyecto corresponde a un escenario simulado; sus fechas y costes representan una hipótesis separada del plan origen.');
  }

  const dateFromMin = config.dateFrom ? clock.startOfCivilDay(config.dateFrom) : null;
  const dateToMin = config.dateTo ? clock.startOfCivilDay(config.dateTo) + 1440 : null;
  const ownerFilter = config.owner?.trim().toLowerCase() ?? '';

  const matchTaskFilters = (taskId: string): boolean => {
    const t = taskMap.get(taskId);
    const timing = schedule?.byTask.get(taskId);
    if (!t || !timing) return false;
    if (config.onlyCritical && !timing.critical) return false;
    const obs = obsMap?.get(taskId);
    const state = obs?.progress?.state ?? 'pending';
    const overdue = state !== 'done' && timing.end < asOf;
    if (config.onlyOverdue && !overdue) return false;
    if (config.filterStatus && config.filterStatus !== 'all' && state !== config.filterStatus) return false;
    if (ownerFilter && !t.owner.toLowerCase().includes(ownerFilter)) return false;
    if (config.resourceId && !t.assignments.some((a) => a.resourceId === config.resourceId)) return false;
    if (dateFromMin !== null && timing.end <= dateFromMin) return false;
    if (dateToMin !== null && timing.start >= dateToMin) return false;
    return true;
  };

  const taskGroupMeta = (taskId: string): Record<string, string> => {
    const t = taskMap.get(taskId);
    const obs = obsMap?.get(taskId);
    return {
      parent: t?.parentId ? (taskMap.get(t.parentId)?.title ?? 'Sin grupo') : 'Nivel raíz',
      owner: t?.owner || 'Sin responsable',
      status: TASK_STATE_ES[obs?.progress?.state ?? 'pending'] ?? 'Pendiente',
      currency,
    };
  };

  if (plan && schedule) {
    kpis.push(
      { label: 'Inicio planificado', value: fmtLocal(schedule.start, clock), kind: isScenario ? 'simulation' : 'planned' },
      { label: 'Fin previsto', value: fmtLocal(schedule.finish, clock), kind: isScenario ? 'simulation' : 'planned' },
      { label: 'Fecha de referencia', value: referenceDate, kind: 'real' },
    );
    if (plan.backward) kpis.push({ label: 'Objetivo de fin · inversa', value: fmtLocal(plan.backward.finishBy, clock), kind: 'planned' });
    if (econ?.evm) {
      kpis.push(
        { label: 'BAC (Línea base)', value: fmtMoney(econ.evm.bac, currency), kind: 'planned' },
        { label: 'EV (Ganado)', value: fmtMoney(econ.evm.ev, currency), kind: 'real' },
        { label: 'AC (Real)', value: fmtMoney(econ.evm.ac, currency), kind: 'real' },
      );
    }
  }

  switch (config.kind) {
    case 'overview':
    case 'schedule':
    case 'tasks':
    case 'status-at': {
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea' },
        ...(occurrences ? [{key:'serie',label:'ID de serie'},{key:'nominal',label:'Fecha nominal'}] : []),
        ...(hasCuts ? [{ key: 'tramos', label: 'Tramos / pausas (min)' }] : []),
        ...(hasLeveling ? [{ key: 'nivelacion', label: 'Nivelación' }] : []),
        { key: 'tipo', label: 'Tipo' },
        { key: 'inicio', label: 'Inicio planificado' },
        { key: 'fin', label: 'Fin planificado' },
        { key: 'duracionH', label: 'Duración (h)', align: 'right' },
        { key: 'duracionTranscurridaH', label: 'Transcurrida (h)', align: 'right' },
        { key: 'holguraH', label: 'Holgura (h)', align: 'right' },
        { key: 'critica', label: 'Crítica' },
        { key: 'responsable', label: 'Responsable' },
        { key: 'estadoReal', label: 'Estado real' },
        { key: 'avanceReal', label: 'Avance real (%)', align: 'right' },
      ];
      for (const t of plan!.tasks) {
        if (!matchTaskFilters(t.id)) continue;
        const timing = schedule!.byTask.get(t.id)!;
        const obs = obsMap?.get(t.id);
        const isSummary = parents.has(t.id);
        const isMilestone = !isSummary && t.duration === 0 && (timing.workingMinutes ?? 0) === 0;
        const dur = resolveTaskDurations(t, timing, isSummary, summaryWorkingMinutes);
        rawRows.push({
          row: {
            codigo: t.code ?? '',
            tarea: t.title,
            ...(occurrences ? {serie:occurrences.get(t.id)?.series.id??'',nominal:occurrences.get(t.id)?.slot?.nominal??''} : {}),
            ...(hasCuts ? { tramos: timing.pauses?.length ? `${timing.segments.length} tramos · ${splitSummary(timing).explicitPauseMinutes} min pausa` : '1 tramo' } : {}),
            ...(hasLeveling ? { nivelacion: lvlMap.get(t.id)?.reason ?? (t.leveledEnd !== undefined ? 'Tope inverso' : t.leveledStart !== undefined ? 'Demora nivelación' : '') } : {}),
            tipo: isSummary ? 'Resumen' : isMilestone ? 'Hito' : 'Tarea',
            inicio: fmtLocal(timing.start, clock),
            fin: fmtLocal(timing.end, clock),
            duracionH: dur.scheduledMinutes != null ? Number((dur.scheduledMinutes / 60).toFixed(2)) : null,
            duracionTranscurridaH: dur.elapsedMinutes != null ? Number((dur.elapsedMinutes / 60).toFixed(2)) : null,
            holguraH: timing.floatMinutes != null ? Number((timing.floatMinutes / 60).toFixed(2)) : null,
            critica: timing.critical ? 'Sí' : 'No',
            responsable: t.owner || '—',
            estadoReal: obs?.progress ? (TASK_STATE_ES[obs.progress.state] ?? obs.progress.state) : 'Sin registro',
            avanceReal: obs?.progress ? Number((obs.progress.physical / 100).toFixed(1)) : null,
          },
          groupMeta: taskGroupMeta(t.id),
        });
      }
      notes.push(`Valores en columnas «Inicio/Fin planificado» proceden del motor temporal (${plan!.timeZone}); «Estado real» y «Avance real» provienen únicamente de registros de ejecución hasta ${referenceDate}.`);
      break;
    }

    case 'milestones': {
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'hito', label: 'Hito' },
        { key: 'fechaPlanificada', label: 'Fecha planificada' },
        { key: 'critico', label: 'Crítico' },
        { key: 'estadoReal', label: 'Estado real' },
        { key: 'fechaReal', label: 'Fin real' },
        { key: 'fechaLimite', label: 'Fecha límite' },
      ];
      for (const t of plan!.tasks) {
        const isSummary = parents.has(t.id);
        const timing = schedule!.byTask.get(t.id);
        if (isSummary || !timing || t.duration !== 0) continue;
        if (!matchTaskFilters(t.id)) continue;
        const obs = obsMap?.get(t.id);
        rawRows.push({
          row: {
            codigo: t.code ?? '',
            hito: t.title,
            fechaPlanificada: fmtLocal(timing.end, clock),
            critico: timing.critical ? 'Sí' : 'No',
            estadoReal: obs?.progress ? (TASK_STATE_ES[obs.progress.state] ?? obs.progress.state) : 'Sin registro',
            fechaReal: obs?.progress?.actualFinish != null ? fmtLocal(obs.progress.actualFinish, clock) : null,
            fechaLimite: t.deadline != null ? fmtLocal(t.deadline, clock) : null,
          },
          groupMeta: taskGroupMeta(t.id),
        });
      }
      break;
    }

    case 'overdue': {
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea vencida' },
        { key: 'finPlanificado', label: 'Fin planificado' },
        { key: 'retrasoHoras', label: 'Horas transcurridas desde fin', align: 'right' },
        { key: 'responsable', label: 'Responsable' },
        { key: 'estadoReal', label: 'Estado real' },
        { key: 'avanceReal', label: 'Avance real (%)', align: 'right' },
      ];
      for (const t of plan!.tasks) {
        if (parents.has(t.id)) continue;
        const timing = schedule!.byTask.get(t.id);
        if (!timing) continue;
        if (!matchTaskFilters(t.id)) continue;
        const obs = obsMap?.get(t.id);
        const state = obs?.progress?.state ?? 'pending';
        if (state === 'done' || timing.end >= asOf) continue;
        rawRows.push({
          row: {
            codigo: t.code ?? '',
            tarea: t.title,
            finPlanificado: fmtLocal(timing.end, clock),
            retrasoHoras: Number(((asOf - timing.end) / 60).toFixed(2)),
            responsable: t.owner || '—',
            estadoReal: TASK_STATE_ES[state] ?? state,
            avanceReal: obs?.progress ? Number((obs.progress.physical / 100).toFixed(1)) : null,
          },
          groupMeta: taskGroupMeta(t.id),
        });
      }
      notes.push(`Se consideran vencidas las tareas no terminadas cuyo fin planificado es anterior a ${referenceDate}.`);
      break;
    }

    case 'responsibilities': {
      allColumns = [
        { key: 'responsable', label: 'Responsable / Asignación' },
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea' },
        { key: 'recursos', label: 'Recursos asignados' },
        { key: 'inicio', label: 'Inicio' },
        { key: 'fin', label: 'Fin' },
        { key: 'estadoReal', label: 'Estado real' },
      ];
      for (const t of plan!.tasks) {
        if (parents.has(t.id) || !matchTaskFilters(t.id)) continue;
        const timing = schedule!.byTask.get(t.id)!;
        const obs = obsMap?.get(t.id);
        const resNames = t.assignments
          .map((a) => `${resMap.get(a.resourceId)?.name ?? a.resourceId} (${a.amount})`)
          .join(', ');
        rawRows.push({
          row: {
            responsable: t.owner || 'Sin responsable',
            codigo: t.code ?? '',
            tarea: t.title,
            recursos: resNames || '—',
            inicio: fmtLocal(timing.start, clock),
            fin: fmtLocal(timing.end, clock),
            estadoReal: obs?.progress ? (TASK_STATE_ES[obs.progress.state] ?? obs.progress.state) : 'Sin registro',
          },
          groupMeta: taskGroupMeta(t.id),
        });
      }
      break;
    }

    case 'resource-load': {
      const groupById = new Map((plan!.resourceGroups ?? []).map((g) => [g.id, g.name]));
      const availIssues = detectAvailabilityIssues(plan!.resources);
      const availCountByRes = new Map<string, number>();
      for (const ai of availIssues) availCountByRes.set(ai.resourceId, (availCountByRes.get(ai.resourceId) ?? 0) + 1);
      allColumns = [
        { key: 'recurso', label: 'Recurso' },
        { key: 'grupoRbs', label: 'Grupo RBS' },
        { key: 'tipo', label: 'Tipo' },
        { key: 'capacidad', label: 'Capacidad (%)', align: 'right' },
        { key: 'horasCapacidad', label: 'Capacidad (h-u)', align: 'right' },
        { key: 'horasAsignadas', label: 'Demanda (h-u)', align: 'right' },
        { key: 'utilizacionPct', label: 'Utilización (%)', align: 'right' },
        { key: 'horasExceso', label: 'Exceso (h-u)', align: 'right' },
        { key: 'picoDemandaPct', label: 'Pico demanda (%)', align: 'right' },
        { key: 'tramosSobrecarga', label: 'Tramos en sobrecarga', align: 'right' },
        { key: 'incidenciasDisp', label: 'Alertas disp.', align: 'right' },
        { key: 'estadoCarga', label: 'Diagnóstico' },
      ];
      for (const item of load?.resources ?? []) {
        if (config.resourceId && item.resourceId !== config.resourceId) continue;
        const r = resMap.get(item.resourceId);
        const hist = computeResourceHistogram(plan!, schedule!, item.resourceId, { scale: 'day' });
        const overloadIntervals = hist ? hist.conflicts.length : item.intervals.filter(isOverload).length;
        const excessUnit = hist ? hist.totals.excessUnitMinutes : item.excessMinutes;
        const demUnit = hist ? hist.totals.demandUnitMinutes : item.allocatedMinutes;
        const capUnit = hist ? hist.totals.capacityUnitMinutes : item.capacityMinutes;
        const utilPct = hist ? hist.totals.utilizationPct : (capUnit && demUnit !== null ? (demUnit / capUnit) * 100 : null);
        rawRows.push({
          row: {
            recurso: r?.name ?? item.resourceId,
            grupoRbs: r?.groupId ? (groupById.get(r.groupId) ?? r.groupId) : 'Sin grupo',
            tipo: r ? (RES_KIND_ES[r.kind] ?? r.kind) : '',
            capacidad: r?.capacityPct ?? null,
            horasCapacidad: capUnit !== null ? Number((capUnit / 60).toFixed(2)) : null,
            horasAsignadas: demUnit !== null ? Number((demUnit / 60).toFixed(2)) : null,
            utilizacionPct: utilPct !== null ? Number(utilPct.toFixed(1)) : null,
            horasExceso: Number((excessUnit / 60).toFixed(2)),
            picoDemandaPct: hist ? Number(hist.totals.peakDemandPct.toFixed(1)) : null,
            tramosSobrecarga: overloadIntervals,
            incidenciasDisp: availCountByRes.get(item.resourceId) ?? 0,
            estadoCarga: excessUnit > 0 ? 'Sobreasignado' : (capUnit === 0 && r?.kind !== 'material' ? 'Sin capacidad' : 'Dentro de capacidad'),
          },
          groupMeta: { parent: r?.groupId ? (groupById.get(r.groupId) ?? 'Sin grupo') : (r ? (RES_KIND_ES[r.kind] ?? r.kind) : ''), owner: r?.name ?? '', status: excessUnit > 0 ? 'Sobreasignado' : 'Normal', currency },
        });
      }
      if (!config.resourceId && (plan!.resourceGroups?.length ?? 0) > 0) {
        const aggs = computeAllGroupAggregations(plan!, schedule!, { scale: 'day' });
        for (const agg of aggs) {
          rawRows.push({
            row: {
              recurso: `[Grupo RBS] ${agg.groupName}`,
              grupoRbs: agg.groupName,
              tipo: `${agg.renewableCount} ren. / ${agg.materialCount} mat.`,
              capacidad: null,
              horasCapacidad: Number((agg.capacityUnitMinutes / 60).toFixed(2)),
              horasAsignadas: Number((agg.demandUnitMinutes / 60).toFixed(2)),
              utilizacionPct: agg.utilizationPct !== null ? Number(agg.utilizationPct.toFixed(1)) : null,
              horasExceso: Number((agg.excessUnitMinutes / 60).toFixed(2)),
              picoDemandaPct: Number(agg.peakDemandPct.toFixed(1)),
              tramosSobrecarga: agg.conflictedResourceIds.length,
              incidenciasDisp: 0,
              estadoCarga: agg.hiddenIndividualConflicts
                ? 'Conflictos individuales ocultos'
                : agg.excessUnitMinutes > 0
                  ? 'Sobreasignado'
                  : 'Dentro de capacidad',
            },
            groupMeta: { parent: 'Resumen RBS (sin doble conteo)', owner: agg.groupName, status: agg.hiddenIndividualConflicts ? 'Alerta oculta' : (agg.excessUnitMinutes > 0 ? 'Sobreasignado' : 'Normal'), currency },
          });
        }
      }
      break;
    }

    case 'calendars': {
      const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
      const fmt = (sList: Array<{ start: number; end: number }>) =>
        sList.length ? sList.map((s) => `${String(Math.floor(s.start / 60)).padStart(2, '0')}:${String(s.start % 60).padStart(2, '0')}–${String(Math.floor(s.end / 60)).padStart(2, '0')}:${String(s.end % 60).padStart(2, '0')}`).join(', ') : 'Cerrado';
      allColumns = [
        { key: 'calendario', label: 'Calendario' },
        { key: 'uso', label: 'Uso' },
        { key: 'horarioSemanal', label: 'Franjas semanales' },
        { key: 'excepciones', label: 'Excepciones / festivos', align: 'right' },
        { key: 'detalleExcepciones', label: 'Detalle de excepciones' },
      ];
      for (const cal of plan!.calendars) {
        rawRows.push({
          row: {
            calendario: cal.name,
            uso: cal.id === plan!.calendarId ? 'Calendario base del proyecto' : 'Calendario específico',
            horarioSemanal: cal.week.map((s, idx) => `${days[idx]}: ${fmt(s)}`).join(' · '),
            excepciones: cal.exceptions.length,
            detalleExcepciones: cal.exceptions.map((ex) => `${ex.date} (${ex.label})`).join('; ') || 'Ninguna',
          },
          groupMeta: { parent: 'Calendarios', owner: '—', status: cal.id === plan!.calendarId ? 'Base' : 'Específico', currency },
        });
      }
      break;
    }

    case 'budget': {
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea' },
        { key: 'moneda', label: 'Moneda' },
        { key: 'presupuesto', label: 'Presupuesto', align: 'right' },
        { key: 'costePlanificado', label: 'Coste planificado', align: 'right' },
        { key: 'costeFijo', label: 'Coste fijo', align: 'right' },
        { key: 'origen', label: 'Origen' },
      ];
      for (const row of econ?.rows ?? []) {
        if (!matchTaskFilters(row.taskId)) continue;
        const t = taskMap.get(row.taskId)!;
        const b = mgmt?.budgets.find((item) => item.taskId === row.taskId);
        rawRows.push({
          row: {
            codigo: t.code ?? '',
            tarea: t.title,
            moneda: currency,
            presupuesto: moneyDecimal(row.budget, currency),
            costePlanificado: moneyDecimal(row.plannedCost, currency),
            costeFijo: moneyDecimal(b?.fixed, currency),
            origen: b?.source ?? 'Cálculo según tarifas',
          },
          groupMeta: taskGroupMeta(row.taskId),
        });
      }
      break;
    }

    case 'expenses': {
      allColumns = [
        { key: 'fecha', label: 'Fecha' },
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea' },
        { key: 'clase', label: 'Clase de gasto' },
        { key: 'moneda', label: 'Moneda' },
        { key: 'importe', label: 'Importe real', align: 'right' },
        { key: 'origen', label: 'Referencia' },
      ];
      for (const e of mgmt ? effectiveExecution(mgmt.execution, asOf) : []) {
        if (e.kind !== 'cost') continue;
        if (!matchTaskFilters(e.taskId)) continue;
        const t = taskMap.get(e.taskId);
        rawRows.push({
          row: {
            fecha: fmtLocal(e.at, clock),
            codigo: t?.code ?? '',
            tarea: t?.title ?? e.taskId,
            clase: COST_TYPE_ES[e.costType] ?? e.costType,
            moneda: currency,
            importe: moneyDecimal(e.amount, currency),
            origen: e.source,
          },
          groupMeta: taskGroupMeta(e.taskId),
        });
      }
      notes.push('Solo incluye gastos reales vigentes (excluye registros sustituidos por correcciones y posteriores a la fecha de corte) filtrados según los criterios activos.');
      break;
    }

    case 'evm': {
      allColumns = [
        { key: 'nivel', label: 'Nivel' },
        { key: 'tarea', label: 'Concepto / Tarea' },
        { key: 'moneda', label: 'Moneda' },
        { key: 'bac', label: 'BAC', align: 'right' },
        { key: 'pv', label: 'PV', align: 'right' },
        { key: 'ev', label: 'EV', align: 'right' },
        { key: 'ac', label: 'AC', align: 'right' },
        { key: 'sv', label: 'SV', align: 'right' },
        { key: 'cv', label: 'CV', align: 'right' },
        { key: 'spi', label: 'SPI', align: 'right' },
        { key: 'cpi', label: 'CPI', align: 'right' },
        { key: 'eac', label: 'EAC', align: 'right' },
      ];
      const hasTaskFilters = Boolean(
        ownerFilter ||
          config.resourceId ||
          config.onlyCritical ||
          config.onlyOverdue ||
          (config.filterStatus && config.filterStatus !== 'all') ||
          dateFromMin !== null ||
          dateToMin !== null,
      );
      const evm = econ?.evm;
      if (evm) {
        rawRows.push({
          row: {
            nivel: 'Global (sin filtrar)',
            tarea: project.name,
            moneda: currency,
            bac: moneyDecimal(evm.bac, currency),
            pv: moneyDecimal(evm.pv, currency),
            ev: moneyDecimal(evm.ev, currency),
            ac: moneyDecimal(evm.ac, currency),
            sv: moneyDecimal(evm.sv, currency),
            cv: moneyDecimal(evm.cv, currency),
            spi: evm.spi != null ? Number(evm.spi.toFixed(4)) : null,
            cpi: evm.cpi != null ? Number(evm.cpi.toFixed(4)) : null,
            eac: moneyDecimal(evm.eac, currency),
          },
          groupMeta: { parent: 'Proyecto global', owner: '—', status: 'Global', currency },
        });
        const filteredRows = hasTaskFilters ? evm.rows.filter((r) => matchTaskFilters(r.taskId)) : evm.rows;
        if (hasTaskFilters) {
          const sumOrNull = (vals: Array<number | null>) =>
            vals.length && vals.every((v) => v !== null) ? vals.reduce<number>((a, b) => a + b!, 0) : null;
          const sBac = sumOrNull(filteredRows.map((r) => r.bac));
          const sPv = sumOrNull(filteredRows.map((r) => r.pv));
          const sEv = sumOrNull(filteredRows.map((r) => r.ev));
          const sAc = sumOrNull(filteredRows.map((r) => r.ac));
          const sSv = sEv !== null && sPv !== null ? sEv - sPv : null;
          const sCv = sEv !== null && sAc !== null ? sEv - sAc : null;
          const sSpi = sEv !== null && sPv !== null && sPv > 0 ? sEv / sPv : null;
          const sCpi = sEv !== null && sAc !== null && sAc > 0 ? sEv / sAc : null;
          const sEac = sBac !== null && sEv !== null && sAc !== null && sEv > 0 ? divideRoundedRatio(sBac, sAc, sEv) : null;
          rawRows.push({
            row: {
              nivel: 'Subconjunto filtrado',
              tarea: `${filteredRows.length} tarea(s) filtradas`,
              moneda: currency,
              bac: moneyDecimal(sBac, currency),
              pv: moneyDecimal(sPv, currency),
              ev: moneyDecimal(sEv, currency),
              ac: moneyDecimal(sAc, currency),
              sv: moneyDecimal(sSv, currency),
              cv: moneyDecimal(sCv, currency),
              spi: sSpi != null ? Number(sSpi.toFixed(4)) : null,
              cpi: sCpi != null ? Number(sCpi.toFixed(4)) : null,
              eac: moneyDecimal(sEac, currency),
            },
            groupMeta: { parent: 'Subconjunto filtrado', owner: '—', status: 'Filtrado', currency },
          });
          notes.push('La fila «Global (sin filtrar)» siempre muestra el proyecto completo; «Subconjunto filtrado» resume únicamente las tareas que cumplen los filtros activos.');
        }
        for (const r of filteredRows) {
          const sv = r.ev !== null && r.pv !== null ? r.ev - r.pv : null;
          const cv = r.ev !== null && r.ac !== null ? r.ev - r.ac : null;
          const spi = r.ev !== null && r.pv !== null && r.pv > 0 ? r.ev / r.pv : null;
          const cpi = r.ev !== null && r.ac !== null && r.ac > 0 ? r.ev / r.ac : null;
          const eac =
            r.bac !== null && r.ev !== null && r.ac !== null && r.ev > 0
              ? divideRoundedRatio(r.bac, r.ac, r.ev)
              : null;
          rawRows.push({
            row: {
              nivel: 'Tarea',
              tarea: taskTitleOf(r.taskId),
              moneda: currency,
              bac: moneyDecimal(r.bac, currency),
              pv: moneyDecimal(r.pv, currency),
              ev: moneyDecimal(r.ev, currency),
              ac: moneyDecimal(r.ac, currency),
              sv: moneyDecimal(sv, currency),
              cv: moneyDecimal(cv, currency),
              spi: spi != null ? Number(spi.toFixed(4)) : null,
              cpi: cpi != null ? Number(cpi.toFixed(4)) : null,
              eac: moneyDecimal(eac, currency),
            },
            groupMeta: taskGroupMeta(r.taskId),
          });
        }
      } else {
        notes.push('No hay línea base económica activa: los indicadores EVM permanecen vacíos sin sustituirse por ceros.');
      }
      break;
    }

    case 'variances': {
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'tarea', label: 'Tarea' },
        { key: 'inicioBase', label: 'Inicio línea base' },
        { key: 'inicioPlan', label: 'Inicio actual' },
        { key: 'finBase', label: 'Fin línea base' },
        { key: 'finPlan', label: 'Fin actual' },
        { key: 'desvFinHoras', label: 'Desviación fin (h)', align: 'right' },
        { key: 'desvCoste', label: 'Desviación coste', align: 'right' },
      ];
      const activeEconBase = mgmt?.baselines.find((b) => b.id === mgmt.activeBaselineId);
      const baseByTask = new Map<string, { start: number; end: number; budget: number | null }>(
        activeEconBase
          ? activeEconBase.entries.map((e) => [e.taskId, e])
          : (plan!.baseline?.entries ?? []).map((e) => [e.taskId, { ...e, budget: e.imported?.budget ?? null }]),
      );
      const currentCostByTask = new Map(econ?.rows.map((r) => [r.taskId, r.budget]) ?? []);
      for (const t of plan!.tasks) {
        if (parents.has(t.id) || !matchTaskFilters(t.id)) continue;
        const timing = schedule!.byTask.get(t.id)!;
        const base = baseByTask.get(t.id);
        const curBudget = currentCostByTask.get(t.id) ?? null;
        const costVar = base?.budget != null && curBudget != null ? curBudget - base.budget : null;
        rawRows.push({
          row: {
            codigo: t.code ?? '',
            tarea: t.title,
            inicioBase: base ? fmtLocal(base.start, clock) : null,
            inicioPlan: fmtLocal(timing.start, clock),
            finBase: base ? fmtLocal(base.end, clock) : null,
            finPlan: fmtLocal(timing.end, clock),
            desvFinHoras: base ? Number(((timing.end - base.end) / 60).toFixed(2)) : null,
            desvCoste: moneyDecimal(costVar, currency),
          },
          groupMeta: taskGroupMeta(t.id),
        });
      }
      break;
    }

    case 'risks-issues': {
      allColumns = [
        { key: 'clase', label: 'Registro' },
        { key: 'descripcion', label: 'Descripción' },
        { key: 'estado', label: 'Estado' },
        { key: 'nivel', label: 'Severidad / Exposición', align: 'right' },
        { key: 'responsable', label: 'Responsable' },
        { key: 'impactoEconomico', label: 'Coste impacto', align: 'right' },
        { key: 'planRespuesta', label: 'Prevención / Acción' },
      ];
      const matchLinkedTasks = (taskIds: string[]): boolean => {
        if (!config.resourceId && !config.onlyCritical) return true;
        if (!taskIds.length) return false;
        return taskIds.some((tid) => {
          const t = taskMap.get(tid);
          const timing = schedule?.byTask.get(tid);
          if (!t || !timing) return false;
          if (config.onlyCritical && !timing.critical) return false;
          if (config.resourceId && !t.assignments.some((a) => a.resourceId === config.resourceId)) return false;
          return true;
        });
      };
      for (const r of mgmt?.risks ?? []) {
        if (ownerFilter && !r.owner.toLowerCase().includes(ownerFilter)) continue;
        if (!matchLinkedTasks(r.taskIds)) continue;
        if (dateFromMin !== null && (r.reviewAt === null || r.reviewAt < dateFromMin)) continue;
        if (dateToMin !== null && (r.reviewAt === null || r.reviewAt >= dateToMin)) continue;
        rawRows.push({
          row: {
            clase: 'Riesgo',
            descripcion: r.description,
            estado: RISK_STATE_ES[r.state] ?? r.state,
            nivel: r.probability * r.impact,
            responsable: r.owner || '—',
            impactoEconomico: null,
            planRespuesta: r.prevention || r.contingency || '—',
          },
          groupMeta: { parent: 'Riesgos', owner: r.owner || '—', status: RISK_STATE_ES[r.state] ?? r.state, currency },
        });
      }
      for (const i of mgmt?.issues ?? []) {
        if (ownerFilter && !i.owner.toLowerCase().includes(ownerFilter)) continue;
        if (!matchLinkedTasks(i.taskIds)) continue;
        if (dateFromMin !== null && i.at < dateFromMin) continue;
        if (dateToMin !== null && i.at >= dateToMin) continue;
        rawRows.push({
          row: {
            clase: 'Incidencia',
            descripcion: i.description,
            estado: ISSUE_STATE_ES[i.state] ?? i.state,
            nivel: i.severity,
            responsable: i.owner || '—',
            impactoEconomico: moneyDecimal(i.cost, currency),
            planRespuesta: i.action || '—',
          },
          groupMeta: { parent: 'Incidencias', owner: i.owner || '—', status: ISSUE_STATE_ES[i.state] ?? i.state, currency },
        });
      }
      break;
    }

    case 'deliverables': {
      allColumns = [
        { key: 'clase', label: 'Tipo' },
        { key: 'tarea', label: 'Tarea' },
        { key: 'elemento', label: 'Entregable / Punto' },
        { key: 'estado', label: 'Estado' },
        { key: 'criterio', label: 'Criterio de aceptación' },
      ];
      for (const d of mgmt?.details ?? []) {
        if (!matchTaskFilters(d.taskId)) continue;
        const t = taskMap.get(d.taskId);
        for (const item of d.deliverables) {
          rawRows.push({
            row: {
              clase: 'Entregable',
              tarea: t?.title ?? d.taskId,
              elemento: item.title,
              estado: item.accepted ? 'Aceptado' : 'Pendiente',
              criterio: item.criteria || '—',
            },
            groupMeta: taskGroupMeta(d.taskId),
          });
        }
        for (const chk of d.checklist) {
          rawRows.push({
            row: {
              clase: 'Checklist',
              tarea: t?.title ?? d.taskId,
              elemento: chk.title,
              estado: chk.done ? 'Completado' : 'Pendiente',
              criterio: '—',
            },
            groupMeta: taskGroupMeta(d.taskId),
          });
        }
      }
      break;
    }

    case 'scenarios': {
      allColumns = [
        { key: 'origen', label: 'Escenario / Origen' },
        { key: 'nombre', label: 'Proyecto' },
        { key: 'inicio', label: 'Inicio' },
        { key: 'fin', label: 'Fin previsto' },
        { key: 'moneda', label: 'Moneda' },
        { key: 'estimado', label: 'Coste estimado', align: 'right' },
        { key: 'real', label: 'Coste real', align: 'right' },
        { key: 'sobrecargaH', label: 'Sobrecarga (h)', align: 'right' },
        { key: 'eventos', label: 'Eventos simulados', align: 'right' },
      ];
      if (mgmt?.scenario?.origin) {
        const o = mgmt.scenario.origin.summary;
        const oClock = new ProjectClock(o.timeZone);
        rawRows.push({
          row: {
            origen: 'Plan origen (real/planificado)',
            nombre: mgmt.scenario.origin.name,
            inicio: fmtLocal(o.start, oClock),
            fin: o.finish != null ? fmtLocal(o.finish, oClock) : null,
            moneda: o.currency,
            estimado: moneyDecimal(o.estimated, o.currency),
            real: moneyDecimal(o.actual, o.currency),
            sobrecargaH: o.excessMinutes != null ? Number((o.excessMinutes / 60).toFixed(2)) : null,
            eventos: 0,
          },
          groupMeta: { parent: 'Origen', owner: '—', status: 'Base', currency: o.currency },
        });
      }
      if (mgmt) {
        const snap = comparisonSnapshot(plan!, mgmt, schedule!);
        rawRows.push({
          row: {
            origen: mgmt.scenario ? 'Simulación activa' : 'Plan actual',
            nombre: project.name,
            inicio: fmtLocal(snap.start, clock),
            fin: snap.finish != null ? fmtLocal(snap.finish, clock) : null,
            moneda: snap.currency,
            estimado: moneyDecimal(snap.estimated, snap.currency),
            real: moneyDecimal(snap.actual, snap.currency),
            sobrecargaH: snap.excessMinutes != null ? Number((snap.excessMinutes / 60).toFixed(2)) : null,
            eventos: mgmt.scenario?.events.length ?? 0,
          },
          groupMeta: { parent: 'Simulación', owner: '—', status: 'Simulación', currency: snap.currency },
        });
      }
      if (config.comparisonProject?.professionalPlan && config.comparisonProject.management) {
        const cp = config.comparisonProject;
        const cClock = new ProjectClock(cp.professionalPlan!.timeZone);
        const cSnap = comparisonSnapshot(cp.professionalPlan!, cp.management!);
        rawRows.push({
          row: {
            origen: 'Proyecto comparado',
            nombre: cp.name,
            inicio: fmtLocal(cSnap.start, cClock),
            fin: cSnap.finish != null ? fmtLocal(cSnap.finish, cClock) : null,
            moneda: cSnap.currency,
            estimado: moneyDecimal(cSnap.estimated, cSnap.currency),
            real: moneyDecimal(cSnap.actual, cSnap.currency),
            sobrecargaH: cSnap.excessMinutes != null ? Number((cSnap.excessMinutes / 60).toFixed(2)) : null,
            eventos: cp.management?.scenario?.events.length ?? 0,
          },
          groupMeta: { parent: 'Comparación', owner: '—', status: 'Comparado', currency: cSnap.currency },
        });
      }
      break;
    }

    case 'portfolio': {
      const list = config.portfolioProjects?.length ? config.portfolioProjects : [project];
      allColumns = [
        { key: 'codigo', label: 'Código' },
        { key: 'proyecto', label: 'Proyecto' },
        { key: 'programa', label: 'Programa / Grupo' },
        { key: 'prioridad', label: 'Prioridad', align: 'right' },
        { key: 'inicio', label: 'Inicio' },
        { key: 'fin', label: 'Fin previsto' },
        { key: 'moneda', label: 'Moneda' },
        { key: 'presupuesto', label: 'Presupuesto', align: 'right' },
        { key: 'real', label: 'Coste real', align: 'right' },
        { key: 'tipo', label: 'Naturaleza' },
      ];
      const currencyItems: Array<{ currency: string; actual: number | null }> = [];
      for (const p of list) {
        if (p.professionalPlan) {
          const pClock = new ProjectClock(p.professionalPlan.timeZone);
          const pSched = scheduleProfessional(p.professionalPlan);
          const pMgmt = p.management;
          const pCur = pMgmt?.currency ?? 'EUR';
          const pEcon = pMgmt ? projectEconomics(p.professionalPlan, pMgmt, pSched, pMgmt.statusAt) : null;
          currencyItems.push({ currency: pCur, actual: pEcon?.actual ?? null });
          rawRows.push({
            row: {
              codigo: p.code,
              proyecto: p.name,
              programa: [pMgmt?.portfolio.program, pMgmt?.portfolio.group].filter(Boolean).join(' · ') || '—',
              prioridad: pMgmt?.portfolio.priority ?? null,
              inicio: fmtLocal(pSched.start, pClock),
              fin: fmtLocal(pSched.finish, pClock),
              moneda: pCur,
              presupuesto: moneyDecimal(pEcon?.budget ?? null, pCur),
              real: moneyDecimal(pEcon?.actual ?? null, pCur),
              tipo: pMgmt?.scenario ? 'Simulación' : 'Plan real',
            },
            groupMeta: {
              parent: pMgmt?.portfolio.program || 'Sin programa',
              owner: '—',
              status: pMgmt?.scenario ? 'Simulación' : 'Plan real',
              currency: pCur,
            },
          });
        } else {
          rawRows.push({
            row: {
              codigo: p.code,
              proyecto: p.name,
              programa: 'Modelo clásico diario',
              prioridad: null,
              inicio: p.startDate,
              fin: null,
              moneda: '',
              presupuesto: null,
              real: null,
              tipo: p.category === 'simulation' ? 'Simulación diaria' : 'Plan diario',
            },
            groupMeta: { parent: 'Modelo diario', owner: '—', status: 'Diario', currency: 'Sin moneda' },
          });
        }
      }
      const perCurrency = totalsByCurrency(currencyItems);
      if (perCurrency.size > 0) {
        notes.push(
          `Totales reales por moneda (sin mezclar divisas): ${[...perCurrency.entries()]
            .map(([cur, val]) => `${cur}: ${val !== null ? fmtMoney(val, cur) : 'parcial/sin dato completo'}`)
            .join(' | ')}.`,
        );
      }
      break;
    }
  }

  const columns = config.columns?.length
    ? allColumns.filter((col) => config.columns!.includes(col.key))
    : allColumns;
  const effectiveCols = columns.length ? columns : allColumns;

  const groupBy = config.groupBy ?? 'none';
  const groupsMap = new Map<string, Array<Record<string, string | number | null>>>();
  for (const item of rawRows) {
    const label = groupBy === 'none' ? 'Registros' : item.groupMeta[groupBy] || 'Sin agrupar';
    const bucket = groupsMap.get(label) ?? [];
    bucket.push(item.row);
    groupsMap.set(label, bucket);
  }
  const groups = [...groupsMap.entries()].map(([label, rows]) => ({ label, rows }));

  return {
    kind: config.kind,
    title,
    subtitle: `${project.name} (${project.code}) · ${kindMeta?.label ?? config.kind}`,
    projectName: project.name,
    projectCode: project.code,
    revisionLabel: project.revision ? `Rev. ${project.revision}` : 'Borrador local',
    timeZone,
    currency,
    referenceDate,
    generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
    dataOriginBadge: isScenario ? 'Incluye simulación (escenario)' : 'Datos reales y planificados',
    notes,
    kpis,
    allColumns,
    columns: effectiveCols,
    groups,
  };
}

export function renderProfessionalReportHtml(report: ProfessionalReportData): string {
  const kpiHtml = report.kpis
    .map(
      (k) => `<div class="kpi kpi-${k.kind}"><span class="kpi-label">${htmlEsc(k.label)}</span><strong class="kpi-val">${htmlEsc(k.value)}</strong><small>${k.kind === 'real' ? 'Dato observado' : k.kind === 'simulation' ? 'Simulación' : 'Planificado'}</small></div>`,
    )
    .join('');

  const notesHtml = report.notes.length
    ? `<aside class="notes">${report.notes.map((n) => `<p>${htmlEsc(n)}</p>`).join('')}</aside>`
    : '';

  const groupsHtml = report.groups.length
    ? report.groups
        .map((group) => {
          const head = `<tr>${report.columns.map((c) => `<th${c.align === 'right' ? ' class="num"' : ''}>${htmlEsc(c.label)}</th>`).join('')}</tr>`;
          const body = group.rows
            .map(
              (row) =>
                `<tr>${report.columns
                  .map((c) => {
                    const val = row[c.key];
                    return `<td${c.align === 'right' ? ' class="num"' : ''}>${val === null || val === undefined || val === '' ? '—' : htmlEsc(String(val))}</td>`;
                  })
                  .join('')}</tr>`,
            )
            .join('');
          const heading = report.groups.length > 1 ? `<h2>${htmlEsc(group.label)} (${group.rows.length})</h2>` : '';
          return `${heading}<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
        })
        .join('')
    : '<p class="empty">No hay filas que coincidan con los filtros seleccionados para este informe.</p>';

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <title>${htmlEsc(report.title)} — Chronos</title>
  <style>
    @page { size: A4 landscape; margin: 14mm; }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; color: #162436; background: #faf8f3; margin: 0; padding: 24px; line-height: 1.4; }
    header { border-bottom: 2px solid #162436; padding-bottom: 12px; margin-bottom: 16px; display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
    h1 { margin: 0; font-size: 1.45rem; }
    .meta { font-size: 0.85rem; color: #475569; margin-top: 4px; }
    .badge { padding: 4px 10px; border-radius: 4px; font-weight: 600; font-size: 0.8rem; border: 1px solid #162436; background: #e8eef5; }
    .badge.sim { background: #fde8ec; border-color: #7d2234; color: #7d2234; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 10px; margin-bottom: 16px; }
    .kpi { background: #fff; border: 1px solid #d6d0c4; border-radius: 6px; padding: 10px 12px; }
    .kpi-real { border-left: 4px solid #1f6f54; }
    .kpi-planned { border-left: 4px solid #162436; }
    .kpi-simulation { border-left: 4px solid #7d2234; }
    .kpi-label { display: block; font-size: 0.78rem; color: #475569; }
    .kpi-val { display: block; font-size: 1.05rem; margin: 2px 0; }
    .kpi small { font-size: 0.72rem; color: #64748b; }
    .notes { background: #fff; border-left: 4px solid #7d2234; padding: 8px 12px; margin-bottom: 16px; font-size: 0.84rem; }
    .notes p { margin: 4px 0; }
    h2 { font-size: 1.05rem; margin: 18px 0 8px; }
    table { width: 100%; border-collapse: collapse; background: #fff; font-size: 0.83rem; margin-bottom: 18px; }
    thead { display: table-header-group; }
    th, td { border: 1px solid #d6d0c4; padding: 6px 8px; text-align: left; vertical-align: top; }
    th { background: #162436; color: #f7f4ec; font-weight: 600; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    tr { break-inside: avoid; }
    footer { margin-top: 20px; font-size: 0.76rem; color: #64748b; border-top: 1px solid #d6d0c4; padding-top: 8px; display: flex; justify-content: space-between; }
    @media print { body { background: #fff; padding: 0; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${htmlEsc(report.title)}</h1>
      <div class="meta">${htmlEsc(report.subtitle)} · ${htmlEsc(report.revisionLabel)} · Zona ${htmlEsc(report.timeZone)} · Referencia ${htmlEsc(report.referenceDate)}</div>
    </div>
    <span class="badge ${report.dataOriginBadge.includes('simulación') ? 'sim' : ''}">${htmlEsc(report.dataOriginBadge)}</span>
  </header>
  ${report.kpis.length ? `<section class="kpis">${kpiHtml}</section>` : ''}
  ${notesHtml}
  ${groupsHtml}
  <footer>
    <span>Chronos 2.0 · Informe reproducible (${htmlEsc(report.kind)})</span>
    <span>Generado ${htmlEsc(report.generatedAt)} UTC</span>
  </footer>
</body>
</html>`;
}

export function exportProfessionalReportCsv(report: ProfessionalReportData, separator: CsvSeparator = ';'): string {
  const rows: Array<Array<string | number | null>> = [];
  rows.push(['Informe', report.title, 'Proyecto', report.projectName, 'Zona', report.timeZone, 'Referencia', report.referenceDate, 'Naturaleza', report.dataOriginBadge]);
  const hasGroups = report.groups.length > 1;
  rows.push([...(hasGroups ? ['Grupo'] : []), ...report.columns.map((c) => c.label)]);
  for (const g of report.groups) {
    for (const r of g.rows) {
      rows.push([...(hasGroups ? [g.label] : []), ...report.columns.map((c) => r[c.key] ?? null)]);
    }
  }
  return serializeCsvRows(rows, separator, true);
}

export function exportProfessionalReportXlsx(report: ProfessionalReportData): Uint8Array {
  const metaRows = [
    ['Campo', 'Valor'],
    ['Informe', report.title],
    ['Proyecto', `${report.projectName} (${report.projectCode})`],
    ['Origen de datos', report.dataOriginBadge],
    ['Fecha de referencia', report.referenceDate],
    ['Zona horaria', report.timeZone],
    ['Moneda', report.currency],
    ...report.kpis.map((k) => [`KPI · ${k.label} (${k.kind})`, k.value]),
  ];
  const hasGroups = report.groups.length > 1;
  const header = [...(hasGroups ? ['Grupo'] : []), ...report.columns.map((c) => c.label)];
  const dataRows = report.groups.flatMap((g) =>
    g.rows.map((r) => [
      ...(hasGroups ? [g.label] : []),
      ...report.columns.map((c) => {
        const val = r[c.key];
        return val === undefined ? null : val;
      }),
    ]),
  );
  return buildStyledXlsx([
    { name: 'Datos del informe', rows: [header, ...dataRows], freezeTop: true },
    { name: 'Resumen', rows: metaRows, freezeTop: true, colWidths: [28, 42] },
  ]);
}

/** Genera SVG vectorial paginable para exportar cualquier informe a PDF multipágina sin cortes ni páginas en blanco. */
export function renderProfessionalReportSvg(report: ProfessionalReportData): string {
  const flatRows: Array<{ kind: 'group' | 'data'; groupLabel?: string; count?: number; row?: Record<string, string | number | null> }> = [];
  const hasMultipleGroups = report.groups.length > 1;
  for (const g of report.groups) {
    if (hasMultipleGroups) {
      flatRows.push({ kind: 'group', groupLabel: g.label, count: g.rows.length });
    }
    for (const r of g.rows) flatRows.push({ kind: 'data', row: r });
  }
  if (!flatRows.length) {
    flatRows.push({
      kind: 'data',
      row: Object.fromEntries(report.columns.map((c, idx) => [c.key, idx === 0 ? 'Sin registros con los filtros aplicados' : ''])),
    });
  }

  // Content-aware column widths to avoid crushing titles or wasting space on short codes.
  const colWidths = report.columns.map((c) => {
    let maxChars = c.label.length;
    for (const entry of flatRows) {
      if (entry.kind !== 'data' || !entry.row) continue;
      const val = entry.row[c.key];
      if (val === null || val === undefined || val === '') continue;
      const len = String(val).length;
      if (len > maxChars) maxChars = len;
    }
    const desired = Math.max(c.label.length * 7.6 + 24, maxChars * 6.4 + 22);
    return Math.round(Math.max(72, Math.min(280, desired)));
  });

  const leftFreeze = colWidths[0] ?? 110;
  const totalWidth = Math.max(960, colWidths.reduce((sum, w) => sum + w, 0) + 40);
  const topHeader = 72;
  const rowHeight = 30;
  const totalHeight = topHeader + flatRows.length * rowHeight + 24;

  let curX = 20;
  const colPositions = colWidths.map((w) => {
    const start = curX;
    curX += w;
    return { start, width: w };
  });
  const colBoundaries = [20, ...colPositions.map((p) => p.start + p.width)];

  const headersSvg = report.columns
    .map((c, idx) => {
      const pos = colPositions[idx]!;
      const maxHdrChars = Math.max(4, Math.floor((pos.width - 14) / 7));
      const hdrText = c.label.length > maxHdrChars ? `${c.label.slice(0, maxHdrChars - 1)}…` : c.label;
      return `<rect x="${pos.start}" y="38" width="${pos.width}" height="32" fill="#162436" stroke="#d6d0c4"/><text x="${pos.start + 8}" y="58" font-family="Segoe UI, Arial" font-size="11" font-weight="bold" fill="#f7f4ec">${svgEsc(hdrText)}</text>`;
    })
    .join('');

  let dataIdx = 0;
  const rowsSvg = flatRows
    .map((entry, rIdx) => {
      const y = topHeader + rIdx * rowHeight;
      if (entry.kind === 'group') {
        const rawLabel = `${entry.groupLabel ?? 'Sin agrupar'} (${entry.count ?? 0})`;
        const maxLeftChars = Math.max(4, Math.floor((leftFreeze - 14) / 6.2));
        const clippedGroup = rawLabel.length > maxLeftChars ? `${rawLabel.slice(0, maxLeftChars - 1)}…` : rawLabel;
        return `<rect x="20" y="${y}" width="${totalWidth - 40}" height="${rowHeight}" fill="#e6dfd1" stroke="#c8bfb0"/><text x="26" y="${y + 19}" font-family="Segoe UI, Arial" font-size="10" font-weight="bold" fill="#162436"><title>${svgEsc(rawLabel)}</title>${svgEsc(clippedGroup)}</text><rect data-chronos-content="1" x="20" y="${y}" width="${totalWidth - 40}" height="${rowHeight}" fill="none" stroke="none"/>`;
      }
      const bg = dataIdx % 2 === 0 ? '#ffffff' : '#f4f0e8';
      dataIdx++;
      const cells = report.columns
        .map((c, cIdx) => {
          const pos = colPositions[cIdx]!;
          const raw = entry.row![c.key];
          const text = raw === null || raw === undefined || raw === '' ? '—' : String(raw);
          const maxChars = Math.max(3, Math.floor((pos.width - 14) / 6.3));
          const clipped = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
          const anchor = c.align === 'right' ? `x="${pos.start + pos.width - 8}" text-anchor="end"` : `x="${pos.start + 8}"`;
          return `<rect x="${pos.start}" y="${y}" width="${pos.width}" height="${rowHeight}" fill="${bg}" stroke="#e2ddd2"/><text ${anchor} y="${y + 19}" font-family="Segoe UI, Arial" font-size="10.5" fill="#162436">${svgEsc(clipped)}</text>`;
        })
        .join('');
      const box = `<rect data-chronos-content="1" x="20" y="${y}" width="${totalWidth - 40}" height="${rowHeight}" fill="none" stroke="none"/>`;
      return `${cells}${box}`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}" data-chronos-frozen-left="${20 + leftFreeze}" data-chronos-frozen-top="${topHeader}" data-chronos-title-band="36" data-chronos-row-height="${rowHeight}" data-chronos-col-boundaries="${colBoundaries.join(',')}">
  <rect width="${totalWidth}" height="${totalHeight}" fill="#F7F4EC"/>
  <text x="20" y="24" font-family="Segoe UI, Arial" font-size="13" font-weight="bold" fill="#162436">${svgEsc(report.title)} · ${svgEsc(report.dataOriginBadge)}</text>
  ${headersSvg}
  ${rowsSvg}
</svg>`;
}
