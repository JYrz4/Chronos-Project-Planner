import { splitSummary } from './professional-splits.js';
import { seriesIndex, seriesCells } from './recurrence-model.js';
import { decimalPlaces, divideRoundedRatio, effectiveExecution, observations, projectEconomics, replacedExecutionIds } from './management-economics.js';
import { comparisonSnapshot } from './management-planning.js';
import { CalendarIndex, ProjectClock, WorkAxis } from './professional-calendar.js';
import { analyzeMinuteLoad } from './professional-resources.js';
import { computeAllGroupAggregations, computeResourceHistogram } from './resource-analytics.js';
import { resolveTaskDurations, scheduleProfessional } from './professional-scheduler.js';
import type { ChronosProject } from './types.js';

export const PROFESSIONAL_CSV_DATASETS = [
  { id: 'tasks', label: 'Tareas' },
  { id: 'dependencies', label: 'Dependencias' },
  { id: 'calendars', label: 'Calendarios' },
  { id: 'resources', label: 'Recursos' },
  { id: 'rbs-groups', label: 'Grupos RBS (agregado sin doble conteo)' },
  { id: 'assignments', label: 'Asignaciones' },
  { id: 'execution', label: 'Ejecución (histórico completo)' },
  { id: 'expenses-effective', label: 'Gastos vigentes (sin sustituidos)' },
  { id: 'budgets-costs', label: 'Presupuestos y Costes' },
  { id: 'commitments', label: 'Compromisos' },
  { id: 'evm', label: 'Valor ganado' },
  { id: 'risks', label: 'Riesgos' },
  { id: 'issues', label: 'Incidencias' },
  { id: 'deliverables', label: 'Entregables' },
  { id: 'scenarios', label: 'Escenarios' },
  { id: 'portfolio', label: 'Cartera' },
] as const;

export type ProfessionalCsvDataset = typeof PROFESSIONAL_CSV_DATASETS[number]['id'];
export type CsvSeparator = ';' | ',' | '\t';

export interface ProfessionalCsvOptions {
  dataset: ProfessionalCsvDataset;
  separator?: CsvSeparator;
  includeBom?: boolean;
  portfolioProjects?: readonly ChronosProject[];
}

export interface ProfessionalCsvResult {
  content: string;
  filename: string;
  rowCount: number;
  warning: string;
}

const NUMERIC_TEXT = /^-?\d+(?:[.,]\d+)?$/;

/**
 * Neutraliza fórmulas potencialmente peligrosas (=, +, -, @, tab, CR, LF),
 * incluso precedidas de espacios en blanco o NBSP, sin corromper números
 * negativos legítimos como -1000 o -1500.50.
 */
export function formatSafeCsvCell(value: string | number | boolean | null | undefined, separator: CsvSeparator): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'SI' : 'NO';
  }
  let text = String(value);
  const trimmedStart = text.replace(/^[\u0020\u00A0]+/, '');
  if (
    /^[=+\@\t\r\n]/.test(text) ||
    /^[=+\@\t\r\n]/.test(trimmedStart) ||
    ((trimmedStart.startsWith('-') && !NUMERIC_TEXT.test(text)))
  ) {
    text = `'${text}`;
  }
  if (text.includes('"') || text.includes(separator) || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function serializeCsvRows(
  rows: Array<Array<string | number | boolean | null | undefined>>,
  separator: CsvSeparator = ';',
  includeBom = true,
): string {
  const body = rows.map((row) => row.map((cell) => formatSafeCsvCell(cell, separator)).join(separator)).join('\r\n');
  return includeBom ? `\uFEFF${body}` : body;
}

function moneyDecimal(minor: number | null | undefined, currency: string): number | null {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return null;
  const places = decimalPlaces(currency);
  return Number((minor / 10 ** places).toFixed(places));
}

export function exportProfessionalCsv(
  project: ChronosProject,
  options: ProfessionalCsvOptions,
): ProfessionalCsvResult {
  const plan = project.professionalPlan;
  if (!plan && options.dataset !== 'portfolio') {
    throw new Error('La exportación CSV profesional requiere un proyecto con motor por minutos (v2).');
  }

  const separator: CsvSeparator = options.separator ?? ';';
  const includeBom = options.includeBom !== false;
  const clock = plan ? new ProjectClock(plan.timeZone) : new ProjectClock('Europe/Madrid');
  const occurrences = plan?.series ? seriesIndex(plan) : null;
  const hasCuts = Boolean(plan?.tasks.some((t) => (t.cuts?.length ?? 0) > 0));
  const hasLeveling = Boolean(plan?.leveling?.entries.length || plan?.tasks.some((t) => t.leveledStart !== undefined || t.leveledEnd !== undefined));
  const lvlMap = new Map((plan?.leveling?.entries ?? []).map((e) => [e.taskId, e]));
  const schedule = plan ? scheduleProfessional(plan) : null;
  const mgmt = project.management;
  const currency = mgmt?.currency ?? 'EUR';
  const econ = plan && mgmt && schedule ? projectEconomics(plan, mgmt, schedule, mgmt.statusAt) : null;
  const obsMap = mgmt ? observations(mgmt.execution, mgmt.statusAt) : null;
  const parents = new Set(plan?.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])) ?? []);
  const taskMap = new Map(plan?.tasks.map((t) => [t.id, t]) ?? []);
  const resMap = new Map(plan?.resources.map((r) => [r.id, r]) ?? []);
  const calMap = new Map(plan?.calendars.map((c) => [c.id, c]) ?? []);
  const replacedIds = mgmt ? replacedExecutionIds(mgmt.execution, mgmt.statusAt) : new Set<string>();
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

  let rows: Array<Array<string | number | boolean | null | undefined>> = [];

  switch (options.dataset) {
    case 'tasks': {
      rows = [
        ['ID', 'Codigo', 'Titulo', 'PadreID', 'TipoNodo', 'TipoProgramacion', 'Base', 'DuracionMin', 'DuracionTranscurridaMin', 'DuracionIntroducidaMin', 'Inicio', 'Fin', 'ZonaHoraria', 'HolguraTotalMin', 'Critica', 'Restriccion', 'FechaRestriccion', 'FechaLimite', 'Responsable', 'AvanceRealPct', 'Notas', ...(occurrences ? ['SerieID','Nominal','ZonaSerie'] : []), ...(hasCuts ? ['Cortes','TramosActivos','PausasExplicitasMin'] : []), ...(hasLeveling ? ['NivelacionTipo','NivelacionLimite','NivelacionMotivo'] : []), ...(plan!.backward ? ['Direccion','ObjetivoFin','InicioMinimo','HolguraLibreMin'] : [])],
        ...plan!.tasks.map((t) => {
          const timing = schedule!.byTask.get(t.id);
          const isSummary = parents.has(t.id);
          const isMilestone = !isSummary && t.duration === 0 && (timing?.workingMinutes ?? 0) === 0;
          const dur = resolveTaskDurations(t, timing, isSummary, summaryWorkingMinutes);
          const obs = obsMap?.get(t.id);
          return [
            t.id,
            t.code ?? '',
            t.title,
            t.parentId ?? '',
            isSummary ? 'Resumen' : isMilestone ? 'Hito' : 'Tarea',
            t.type,
            t.basis,
            dur.scheduledMinutes,
            dur.elapsedMinutes,
            dur.enteredMinutes,
            timing ? clock.localText(timing.start) : '',
            timing ? clock.localText(timing.end) : '',
            plan!.timeZone,
            timing?.floatMinutes ?? null,
            Boolean(timing?.critical),
            t.constraint.kind,
            t.constraint.at != null ? clock.localText(t.constraint.at) : '',
            t.deadline != null ? clock.localText(t.deadline) : '',
            t.owner,
            obs?.progress ? Number((obs.progress.physical / 100).toFixed(2)) : null,
            t.notes ?? '',
          ...(occurrences ? seriesCells(occurrences,t.id) : []),
            ...(hasCuts ? [t.cuts?.length ?? 0, timing ? timing.segments.length : 0, timing ? splitSummary(timing).explicitPauseMinutes : 0] : []),
            ...(hasLeveling ? [
              lvlMap.get(t.id)?.boundKind ?? (t.leveledEnd !== undefined ? 'finishNotAfter' : t.leveledStart !== undefined ? 'startNotBefore' : ''),
              t.leveledEnd !== undefined ? clock.localText(t.leveledEnd) : t.leveledStart !== undefined ? clock.localText(t.leveledStart) : '',
              lvlMap.get(t.id)?.reason ?? '',
            ] : []),
            ...(plan!.backward ? ['Inversa', clock.localText(plan!.backward.finishBy),
              plan!.backward.useStart ? clock.localText(plan!.start) : '', timing?.freeFloatMinutes ?? null] : []),
          ];
        }),
      ];
      break;
    }

    case 'dependencies': {
      rows = [
        ['ID', 'PredecesoraID', 'PredecesoraCodigo', 'PredecesoraTitulo', 'SucesoraID', 'SucesoraCodigo', 'SucesoraTitulo', 'Tipo', 'DesfaseMinutos', 'Base'],
        ...plan!.dependencies.map((d) => [
          d.id,
          d.predecessorId,
          taskMap.get(d.predecessorId)?.code ?? '',
          taskMap.get(d.predecessorId)?.title ?? '',
          d.successorId,
          taskMap.get(d.successorId)?.code ?? '',
          taskMap.get(d.successorId)?.title ?? '',
          d.type,
          d.lag,
          d.basis,
        ]),
      ];
      break;
    }

    case 'calendars': {
      const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
      const fmt = (sList: Array<{ start: number; end: number }>) =>
        sList.length ? sList.map((s) => `${Math.floor(s.start / 60)}:${String(s.start % 60).padStart(2, '0')}-${Math.floor(s.end / 60)}:${String(s.end % 60).padStart(2, '0')}`).join(', ') : 'No laborable';
      rows = [['CalendarioID', 'Nombre', 'ZonaHoraria', 'Semana', 'ExcepcionFecha', 'ExcepcionFranjas', 'Etiqueta']];
      for (const c of plan!.calendars) {
        const w = c.week.map((s, i) => `${days[i]} ${fmt(s)}`).join(' | ');
        if (!c.exceptions.length) rows.push([c.id, c.name, plan!.timeZone, w, '', '', '']);
        else for (const ex of c.exceptions) rows.push([c.id, c.name, plan!.timeZone, w, ex.date, fmt(ex.shifts), ex.label]);
      }
      break;
    }

    case 'resources': {
      const load = analyzeMinuteLoad(plan!, schedule!);
      const byRes = new Map(load.resources.map((r) => [r.resourceId, r]));
      const groupById = new Map((plan!.resourceGroups ?? []).map((g) => [g.id, g.name]));
      rows = [
        ['ID', 'Nombre', 'Tipo', 'CapacidadPct', 'Unidad', 'Calendario', 'TarifaNominal', 'Moneda', 'MinutosAsignados', 'MinutosExceso', 'GrupoRBS', 'Codigo', 'Categoria', 'Activo', 'Alcance', 'ProyectoID', 'UtilizacionPct'],
        ...plan!.resources.map((r) => {
          const hist = computeResourceHistogram(plan!, schedule!, r.id, { scale: 'day' });
          return [
            r.id,
            r.name,
            r.kind,
            r.capacityPct,
            r.unit || (r.kind === 'material' ? 'ud' : '%'),
            r.calendarId ? calMap.get(r.calendarId)?.name ?? r.calendarId : calMap.get(plan!.calendarId)?.name ?? '',
            r.rate,
            r.rate != null ? currency : '',
            byRes.get(r.id)?.allocatedMinutes ?? null,
            byRes.get(r.id)?.excessMinutes ?? null,
            r.groupId ? groupById.get(r.groupId) ?? r.groupId : '',
            r.code ?? '',
            r.category ?? '',
            r.active !== false,
            r.scope ?? 'local',
            r.projectId ?? '',
            hist?.totals.utilizationPct != null ? Number(hist.totals.utilizationPct.toFixed(2)) : null,
          ];
        }),
      ];
      break;
    }

    case 'rbs-groups': {
      const groupById = new Map((plan!.resourceGroups ?? []).map((g) => [g.id, g.name]));
      const aggs = computeAllGroupAggregations(plan!, schedule!, { scale: 'day' });
      rows = [
        ['GrupoID', 'GrupoNombre', 'GrupoPadre', 'RenovablesUnicos', 'Activos', 'Materiales', 'CapacidadMinUnidad', 'DemandaMinUnidad', 'ExcesoMinUnidad', 'UtilizacionPct', 'PicoDemandaPct', 'ConflictosOcultos', 'RecursosEnConflicto'],
        ...aggs.map((a) => {
          const g = (plan!.resourceGroups ?? []).find((x) => x.id === a.groupId);
          return [
            a.groupId,
            a.groupName,
            g?.parentId ? groupById.get(g.parentId) ?? g.parentId : '',
            a.renewableCount,
            a.activeRenewableCount,
            a.materialCount,
            Number(a.capacityUnitMinutes.toFixed(2)),
            Number(a.demandUnitMinutes.toFixed(2)),
            Number(a.excessUnitMinutes.toFixed(2)),
            a.utilizationPct !== null ? Number(a.utilizationPct.toFixed(2)) : null,
            Number(a.peakDemandPct.toFixed(2)),
            a.hiddenIndividualConflicts,
            a.conflictedResourceIds.length,
          ];
        }),
      ];
      break;
    }

    case 'assignments': {
      rows = [['TareaID', 'TareaCodigo', 'TareaTitulo', 'RecursoID', 'RecursoNombre', 'CantidadOUso', 'Unidad', 'IgnoraCalendario']];
      for (const t of plan!.tasks) {
        for (const a of t.assignments) {
          const r = resMap.get(a.resourceId);
          rows.push([t.id, t.code ?? '', t.title, a.resourceId, r?.name ?? a.resourceId, a.amount, r?.kind === 'material' ? r.unit || 'ud' : '%', Boolean(a.ignoreCalendar)]);
        }
      }
      break;
    }

    case 'execution': {
      rows = [
        ['RegistroID', 'Tipo', 'Vigente', 'TareaID', 'TareaTitulo', 'FechaEfectiva', 'RegistradoAt', 'ZonaHoraria', 'Estado', 'AvancePct', 'MinutosTrabajo', 'Importe', 'ImporteVigente', 'Moneda', 'ClaseCoste', 'ReemplazaID', 'Origen'],
        ...(mgmt?.execution ?? []).map((e) => {
          const isFuture = e.at > mgmt!.statusAt;
          const isReplaced = replacedIds.has(e.id);
          const status = isFuture ? 'FUTURO' : isReplaced ? 'NO' : 'SI';
          const effectiveAmount = e.kind === 'cost' ? (status === 'SI' ? moneyDecimal(e.amount, currency) : 0) : null;
          return [
            e.id,
            e.kind,
            status,
            e.taskId,
            taskMap.get(e.taskId)?.title ?? e.taskId,
            clock.localText(e.at),
            e.recordedAt,
            plan!.timeZone,
            e.kind === 'progress' ? e.state : '',
            e.kind === 'progress' ? Number((e.physical / 100).toFixed(2)) : null,
            e.kind === 'work' ? e.minutes : e.kind === 'remaining' ? e.work : null,
            e.kind === 'cost' ? moneyDecimal(e.amount, currency) : null,
            effectiveAmount,
            e.kind === 'cost' ? currency : '',
            e.kind === 'cost' ? e.costType : '',
            e.replaces ?? '',
            e.source,
          ];
        }),
      ];
      break;
    }

    case 'expenses-effective': {
      rows = [
        ['RegistroID', 'FechaEfectiva', 'ZonaHoraria', 'TareaID', 'TareaCodigo', 'TareaTitulo', 'ClaseCoste', 'ImporteVigente', 'Moneda', 'CompromisoID', 'Origen'],
        ...(mgmt ? effectiveExecution(mgmt.execution, mgmt.statusAt) : [])
          .filter((e) => e.kind === 'cost')
          .map((e) => {
            const cost = e as Extract<typeof e, { kind: 'cost' }>;
            return [
              cost.id,
              clock.localText(cost.at),
              plan!.timeZone,
              cost.taskId,
              taskMap.get(cost.taskId)?.code ?? '',
              taskMap.get(cost.taskId)?.title ?? cost.taskId,
              cost.costType,
              moneyDecimal(cost.amount, currency),
              currency,
              cost.commitmentId ?? '',
              cost.source,
            ];
          }),
      ];
      break;
    }

    case 'budgets-costs': {
      rows = [
        ['TareaID', 'TareaCodigo', 'TareaTitulo', 'Moneda', 'Presupuesto', 'CostePlanificado', 'CosteFijo', 'CosteRealAcumulado'],
        ...(econ?.rows ?? []).map((row) => {
          const b = mgmt?.budgets.find((item) => item.taskId === row.taskId);
          const obs = obsMap?.get(row.taskId);
          return [
            row.taskId,
            taskMap.get(row.taskId)?.code ?? '',
            taskMap.get(row.taskId)?.title ?? row.taskId,
            currency,
            moneyDecimal(row.budget, currency),
            moneyDecimal(row.plannedCost, currency),
            moneyDecimal(b?.fixed, currency),
            moneyDecimal(obs?.actual ?? null, currency),
          ];
        }),
      ];
      break;
    }

    case 'commitments': {
      rows = [
        ['CompromisoID', 'Fecha', 'ZonaHoraria', 'TareaID', 'TareaTitulo', 'Importe', 'Moneda', 'Pendiente', 'Descripción'],
        ...(econ?.commitmentBalance ?? []).map((c) => [
          c.id,
          clock.localText(c.at),
          plan!.timeZone,
          c.taskId,
          taskMap.get(c.taskId)?.title ?? c.taskId,
          moneyDecimal(c.amount, currency),
          currency,
          moneyDecimal(c.outstanding, currency),
          c.description,
        ]),
      ];
      break;
    }

    case 'evm': {
      const evm = econ?.evm;
      rows = [['Nivel', 'TareaID', 'TareaTitulo', 'FechaEstado', 'ZonaHoraria', 'Moneda', 'BAC', 'PV', 'EV', 'AC', 'SV', 'CV', 'SPI', 'CPI', 'EAC', 'ETC', 'VAC']];
      if (evm) {
        rows.push([
          'Proyecto global',
          '',
          project.name,
          clock.localText(mgmt!.statusAt),
          plan!.timeZone,
          currency,
          moneyDecimal(evm.bac, currency),
          moneyDecimal(evm.pv, currency),
          moneyDecimal(evm.ev, currency),
          moneyDecimal(evm.ac, currency),
          moneyDecimal(evm.sv, currency),
          moneyDecimal(evm.cv, currency),
          evm.spi != null ? Number(evm.spi.toFixed(4)) : null,
          evm.cpi != null ? Number(evm.cpi.toFixed(4)) : null,
          moneyDecimal(evm.eac, currency),
          moneyDecimal(evm.etc, currency),
          moneyDecimal(evm.vac, currency),
        ]);
        for (const r of evm.rows) {
          const sv = r.ev !== null && r.pv !== null ? r.ev - r.pv : null;
          const cv = r.ev !== null && r.ac !== null ? r.ev - r.ac : null;
          const spi = r.ev !== null && r.pv !== null && r.pv > 0 ? r.ev / r.pv : null;
          const cpi = r.ev !== null && r.ac !== null && r.ac > 0 ? r.ev / r.ac : null;
          const eac =
            r.bac !== null && r.ev !== null && r.ac !== null && r.ev > 0
              ? divideRoundedRatio(r.bac, r.ac, r.ev)
              : null;
          const etc = eac !== null && r.ac !== null ? eac - r.ac : null;
          const vac = eac !== null && r.bac !== null ? r.bac - eac : null;
          rows.push([
            'Tarea',
            r.taskId,
            taskTitleOf(r.taskId),
            clock.localText(mgmt!.statusAt),
            plan!.timeZone,
            currency,
            moneyDecimal(r.bac, currency),
            moneyDecimal(r.pv, currency),
            moneyDecimal(r.ev, currency),
            moneyDecimal(r.ac, currency),
            moneyDecimal(sv, currency),
            moneyDecimal(cv, currency),
            spi != null ? Number(spi.toFixed(4)) : null,
            cpi != null ? Number(cpi.toFixed(4)) : null,
            moneyDecimal(eac, currency),
            moneyDecimal(etc, currency),
            moneyDecimal(vac, currency),
          ]);
        }
      }
      break;
    }

    case 'risks': {
      rows = [
        ['RiesgoID', 'Descripción', 'Categoría', 'Probabilidad', 'Impacto', 'Exposición', 'Estado', 'Propietario', 'FechaRevisión', 'Prevención', 'Contingencia'],
        ...(mgmt?.risks ?? []).map((r) => [
          r.id,
          r.description,
          r.category,
          r.probability,
          r.impact,
          r.probability * r.impact,
          r.state,
          r.owner,
          r.reviewAt != null ? clock.localText(r.reviewAt) : '',
          r.prevention,
          r.contingency,
        ]),
      ];
      break;
    }

    case 'issues': {
      rows = [
        ['IncidenciaID', 'Descripción', 'Fecha', 'ZonaHoraria', 'Gravedad', 'Estado', 'Responsable', 'DemoraMinutos', 'Coste', 'Moneda', 'Acción'],
        ...(mgmt?.issues ?? []).map((i) => [
          i.id,
          i.description,
          clock.localText(i.at),
          plan!.timeZone,
          i.severity,
          i.state,
          i.owner,
          i.delay,
          moneyDecimal(i.cost, currency),
          i.cost != null ? currency : '',
          i.action,
        ]),
      ];
      break;
    }

    case 'deliverables': {
      rows = [['Tipo', 'TareaID', 'TareaTitulo', 'ElementoID', 'Título', 'Estado', 'Criterio']];
      for (const d of mgmt?.details ?? []) {
        const title = taskMap.get(d.taskId)?.title ?? d.taskId;
        for (const deliv of d.deliverables) rows.push(['Entregable', d.taskId, title, deliv.id, deliv.title, deliv.accepted ? 'Aceptado' : 'Pendiente', deliv.criteria]);
        for (const chk of d.checklist) rows.push(['Checklist', d.taskId, title, chk.id, chk.title, chk.done ? 'Completado' : 'Pendiente', '']);
      }
      break;
    }

    case 'scenarios': {
      const snap = mgmt ? comparisonSnapshot(plan!, mgmt, schedule!) : null;
      rows = [['Elemento', 'Nombre', 'Inicio', 'FinPrevisto', 'Estimado', 'Real', 'Moneda', 'ExcesoMinutos', 'Eventos']];
      if (mgmt?.scenario) {
        if (mgmt.scenario.origin) {
          const o = mgmt.scenario.origin.summary;
          const oClock = new ProjectClock(o.timeZone);
          rows.push(['Origen', mgmt.scenario.origin.name, oClock.localText(o.start), o.finish != null ? oClock.localText(o.finish) : '', moneyDecimal(o.estimated, o.currency), moneyDecimal(o.actual, o.currency), o.currency, o.excessMinutes, 0]);
        }
        if (snap) {
          rows.push(['Simulación', project.name, clock.localText(snap.start), snap.finish != null ? clock.localText(snap.finish) : '', moneyDecimal(snap.estimated, snap.currency), moneyDecimal(snap.actual, snap.currency), snap.currency, snap.excessMinutes, mgmt.scenario.events.length]);
        }
      }
      break;
    }

    case 'portfolio': {
      const items = options.portfolioProjects?.length ? options.portfolioProjects : [project];
      rows = [
        ['ProyectoID', 'Codigo', 'Nombre', 'Programa', 'Grupo', 'Prioridad', 'Inicio', 'FinPrevisto', 'ZonaHoraria', 'Moneda', 'Presupuesto', 'CosteReal', 'Escenario'],
        ...items.map((p) => {
          if (p.professionalPlan) {
            const pClock = new ProjectClock(p.professionalPlan.timeZone);
            const pSched = scheduleProfessional(p.professionalPlan);
            const pMgmt = p.management;
            const pCur = pMgmt?.currency ?? 'EUR';
            const pEcon = pMgmt ? projectEconomics(p.professionalPlan, pMgmt, pSched, pMgmt.statusAt) : null;
            return [
              p.id,
              p.code,
              p.name,
              pMgmt?.portfolio.program ?? '',
              pMgmt?.portfolio.group ?? '',
              pMgmt?.portfolio.priority ?? null,
              pClock.localText(pSched.start),
              pClock.localText(pSched.finish),
              p.professionalPlan.timeZone,
              pCur,
              moneyDecimal(pEcon?.budget ?? null, pCur),
              moneyDecimal(pEcon?.actual ?? null, pCur),
              Boolean(pMgmt?.scenario),
            ];
          }
          return [p.id, p.code, p.name, '', '', null, p.startDate, '', 'Modelo diario', '', null, null, false];
        }),
      ];
      break;
    }
  }

  const ext = separator === '\t' ? 'tsv' : 'csv';
  const code = (project.code || 'proyecto').toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
  const warning =
    options.dataset === 'execution'
      ? 'ATENCIÓN: Ejecución incluye registros históricos sustituidos (Vigente=NO) y futuros (Vigente=FUTURO). Para sumar costes sin doble contabilización utilice la columna ImporteVigente o exporte «Gastos vigentes». CSV no constituye una copia completa (use JSON).'
      : 'CSV es una exportación tabular parcial de un único conjunto de datos; no constituye una copia completa del proyecto (use JSON de Chronos para respaldo íntegro).';
  return {
    content: serializeCsvRows(rows, separator, includeBom),
    filename: `chronos-${code}-${options.dataset}.${ext}`,
    rowCount: Math.max(0, rows.length - 1),
    warning,
  };
}
