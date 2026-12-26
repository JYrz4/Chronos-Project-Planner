import { splitSummary } from './professional-splits.js';
import { seriesIndex, seriesCells } from './recurrence-model.js';
import { strToU8, zipSync } from 'fflate';
import { decimalPlaces, divideRoundedRatio, effectiveExecution, projectEconomics, observations, replacedExecutionIds } from './management-economics.js';
import { comparisonSnapshot } from './management-planning.js';
import { stripInvalidXmlChars } from './mspdi-xml.js';
import { CalendarIndex, ProjectClock, WorkAxis } from './professional-calendar.js';
import { analyzeMinuteLoad } from './professional-resources.js';
import { resolveTaskDurations, scheduleProfessional } from './professional-scheduler.js';
import type { ChronosProject } from './types.js';
import { colLetter } from './xlsx.js';

export const PROFESSIONAL_XLSX_SHEETS = [
  'Resumen',
  'Tareas',
  'Dependencias',
  'Calendarios',
  'Recursos',
  'Asignaciones',
  'Gastos vigentes',
  'Ejecución',
  'Presupuestos',
  'Costes',
  'Compromisos',
  'Líneas base',
  'Valor ganado',
  'Riesgos',
  'Incidencias',
  'Entregables',
  'Escenarios',
  'Cronograma visual',
] as const;

export type ProfessionalXlsxSheetName = typeof PROFESSIONAL_XLSX_SHEETS[number];

export interface ProfessionalXlsxOptions {
  sheets?: readonly ProfessionalXlsxSheetName[];
  portfolioProjects?: readonly ChronosProject[];
}

export type XlsxStyle =
  | 'default'
  | 'number'
  | 'integer'
  | 'date'
  | 'datetime'
  | 'money'
  | 'percent'
  | 'header'
  | 'barNormal'
  | 'barCritical'
  | 'barSummary'
  | 'barMilestone';

export type XlsxCellInput =
  | string
  | number
  | null
  | undefined
  | { v: string | number | null | undefined; style?: XlsxStyle };

export interface XlsxSheetSpec {
  name: string;
  rows: XlsxCellInput[][];
  freezeTop?: boolean;
  autoFilter?: boolean;
  headerRow?: number;
  colWidths?: number[];
}

const STYLE_INDEX: Record<XlsxStyle, number> = {
  default: 0,
  number: 1,
  integer: 2,
  date: 3,
  datetime: 4,
  money: 5,
  percent: 6,
  header: 7,
  barNormal: 8,
  barCritical: 9,
  barSummary: 10,
  barMilestone: 11,
};

function xmlEscape(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSheetName(name: string, used: Set<string>): string {
  let clean = name.replace(/[\\/*?:[\]]/g, ' ').trim().slice(0, 31) || 'Hoja';
  let idx = 2;
  while (used.has(clean.toLowerCase())) {
    const suffix = ` (${idx++})`;
    clean = `${name.replace(/[\\/*?:[\]]/g, ' ').trim().slice(0, 31 - suffix.length)}${suffix}`;
  }
  used.add(clean.toLowerCase());
  return clean;
}

function sanitizeExcelText(raw: string): string {
  if (!raw) return '';
  const trimmedStart = raw.replace(/^[\u0020\u00A0]+/, '');
  if (/^[=+\-@\t\r\n]/.test(raw) || /^[=+\-@\t\r\n]/.test(trimmedStart)) {
    return `'${raw}`;
  }
  return raw;
}

function minuteToExcelSerial(minute: number, clock: ProjectClock): number {
  const civil = `${clock.localText(minute)}:00Z`;
  return Date.parse(civil) / 86_400_000 + 25569;
}

function isoDateToExcelSerial(isoDate: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return null;
  const parsed = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(parsed) ? parsed / 86_400_000 + 25569 : null;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="3">
    <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
    <numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/>
    <numFmt numFmtId="166" formatCode="#,##0.00"/>
  </numFmts>
  <fonts count="3">
    <font><sz val="10"/><color rgb="FF1A1E24"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFF7F4EC"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  </fonts>
  <fills count="7">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF162436"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF2D4C6E"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF9B2234"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF334155"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFC68B2C"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border><left style="thin"><color rgb="FFD0CBBF"/></left><right style="thin"><color rgb="FFD0CBBF"/></right><top style="thin"><color rgb="FFD0CBBF"/></top><bottom style="thin"><color rgb="FFD0CBBF"/></bottom><diagonal/></border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="12">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="2" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;
}

function buildSheetXml(spec: XlsxSheetSpec): string {
  const headerIdx = spec.headerRow ?? 0;
  const headerRowNum = headerIdx + 1;
  const colCount = Math.max(1, spec.rows[headerIdx]?.length ?? 1);
  const colsXml = spec.colWidths?.length
    ? `<cols>${spec.colWidths
        .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${Math.max(8, Math.min(60, w))}" customWidth="1"/>`)
        .join('')}</cols>`
    : '';

  const sheetViewsXml = spec.freezeTop
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRowNum}" topLeftCell="A${headerRowNum + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';

  const rowsXml = spec.rows
    .map((cells, rIdx) => {
      const rNum = rIdx + 1;
      const cellXml = cells
        .map((raw, cIdx) => {
          const obj = raw !== null && typeof raw === 'object' ? raw : { v: raw, style: rIdx === headerIdx ? 'header' as XlsxStyle : 'default' as XlsxStyle };
          const val = obj.v;
          const styleId = STYLE_INDEX[obj.style ?? (rIdx === headerIdx ? 'header' : 'default')];
          const ref = `${colLetter(cIdx)}${rNum}`;
          if (val === null || val === undefined || val === '') {
            return styleId ? `<c r="${ref}" s="${styleId}"/>` : '';
          }
          if (typeof val === 'number') {
            if (!Number.isFinite(val)) return '';
            const numStyle = obj.style ? styleId : STYLE_INDEX.number;
            return `<c r="${ref}" s="${numStyle}"><v>${val}</v></c>`;
          }
          const cleanText = sanitizeExcelText(String(val));
          return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(cleanText)}</t></is></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rNum}">${cellXml}</row>`;
    })
    .join('');

  const autoFilterXml = spec.autoFilter && spec.rows.length > headerIdx
    ? `<autoFilter ref="A${headerRowNum}:${colLetter(colCount - 1)}${Math.max(headerRowNum, spec.rows.length)}"/>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${sheetViewsXml}
  ${colsXml}
  <sheetData>${rowsXml}</sheetData>
  ${autoFilterXml}
</worksheet>`;
}

export function buildStyledXlsx(sheetsInput: XlsxSheetSpec[]): Uint8Array {
  const used = new Set<string>();
  const sheets = sheetsInput.map((s) => ({ ...s, name: sanitizeSheetName(s.name, used) }));

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets.map((_, idx) => `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets.map((s, idx) => `<sheet name="${xmlEscape(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets.map((_, idx) => `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    ),
    'xl/styles.xml': strToU8(buildStylesXml()),
  };

  sheets.forEach((s, idx) => {
    files[`xl/worksheets/sheet${idx + 1}.xml`] = strToU8(buildSheetXml(s));
  });

  return zipSync(files, { level: 6 });
}

function moneyDecimal(minor: number | null | undefined, currency: string): number | null {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return null;
  const places = decimalPlaces(currency);
  return Number((minor / 10 ** places).toFixed(places));
}

function dateCell(minute: number | null | undefined, clock: ProjectClock): XlsxCellInput {
  if (minute === null || minute === undefined) return null;
  return { v: minuteToExcelSerial(minute, clock), style: 'datetime' };
}

function isoDateCell(iso: string | null | undefined): XlsxCellInput {
  if (!iso) return null;
  const serial = isoDateToExcelSerial(iso);
  return serial !== null ? { v: serial, style: 'date' } : iso;
}

export function exportProfessionalXlsx(project: ChronosProject, options: ProfessionalXlsxOptions = {}): Uint8Array {
  const plan = project.professionalPlan;
  if (!plan) {
    throw new Error('La exportación XLSX profesional requiere un proyecto con motor por minutos (v2).');
  }

  const clock = new ProjectClock(plan.timeZone);
  const occurrences = plan?.series ? seriesIndex(plan) : null;
  const hasCuts = Boolean(plan?.tasks.some((t) => (t.cuts?.length ?? 0) > 0));
  const hasLeveling = Boolean(plan?.leveling?.entries.length || plan?.tasks.some((t) => t.leveledStart !== undefined || t.leveledEnd !== undefined));
  const lvlMap = new Map((plan?.leveling?.entries ?? []).map((e) => [e.taskId, e]));
  const schedule = scheduleProfessional(plan);
  const mgmt = project.management;
  const currency = mgmt?.currency ?? 'EUR';
  const econ = mgmt ? projectEconomics(plan, mgmt, schedule, mgmt.statusAt) : null;
  const obsMap = mgmt ? observations(mgmt.execution, mgmt.statusAt) : null;
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const taskMap = new Map(plan.tasks.map((t) => [t.id, t]));
  const resMap = new Map(plan.resources.map((r) => [r.id, r]));
  const calMap = new Map(plan.calendars.map((c) => [c.id, c]));
  const replacedIds = mgmt ? replacedExecutionIds(mgmt.execution, mgmt.statusAt) : new Set<string>();
  const calIndex = new CalendarIndex(plan.timeZone, plan.calendars);
  const projectCalIntervals = calIndex.calendar(plan.calendarId);
  const summaryWorkCache = new Map<string, number>();
  const summaryWorkingMinutes = (start: number, end: number): number => {
    if (end <= start) return 0;
    const key = `${start}:${end}`;
    const cached = summaryWorkCache.get(key);
    if (cached !== undefined) return cached;
    const total = new WorkAxis(start, end, projectCalIntervals, () => {}).between(start, end);
    summaryWorkCache.set(key, total);
    return total;
  };
  const taskTitleOf = (taskId: string): string =>
    taskMap.get(taskId)?.title ?? econ?.baseline?.plan.tasks.find((t) => t.id === taskId)?.title ?? taskId;
  const selected = new Set<ProfessionalXlsxSheetName>(options.sheets?.length ? options.sheets : PROFESSIONAL_XLSX_SHEETS);

  const specs: XlsxSheetSpec[] = [];

  if (selected.has('Resumen')) {
    const rows: XlsxCellInput[][] = [
      ['Campo', 'Valor', 'Unidad / Nota'],
      ['Proyecto', project.name, project.code],
      ['Versión de modelo', project.modelVersion ?? 3, plan.engine],
      ['Zona horaria IANA', plan.timeZone, 'Todas las fechas/horas reflejan este reloj'],
      ['Moneda', currency, `${decimalPlaces(currency)} decimales`],
      ['Inicio del plan', dateCell(schedule.start, clock), plan.timeZone],
      ...(plan.backward ? [['Objetivo de fin', dateCell(plan.backward.finishBy, clock), 'Programación inversa · usa JSON para restaurar el plan']] : []),
      ['Fin previsto', dateCell(schedule.finish, clock), schedule.valid ? 'Plan válido' : 'Contiene conflictos'],
      ['Fecha de estado', mgmt ? dateCell(mgmt.statusAt, clock) : null, mgmt ? 'Gestión activa' : 'Sin gestión económica'],
      ['Total de tareas', plan.tasks.length, `${parents.size} resúmenes`],
      ['Dependencias', plan.dependencies.length, 'FS / SS / FF / SF'],
      ['Recursos', plan.resources.length, 'Personas, equipos, materiales y servicios'],
      ['Presupuesto base (BAC)', econ?.evm ? { v: moneyDecimal(econ.evm.bac, currency), style: 'money' } : null, currency],
      ['Valor planificado (PV)', econ?.evm ? { v: moneyDecimal(econ.evm.pv, currency), style: 'money' } : null, currency],
      ['Valor ganado (EV)', econ?.evm ? { v: moneyDecimal(econ.evm.ev, currency), style: 'money' } : null, currency],
      ['Coste real (AC)', econ?.evm ? { v: moneyDecimal(econ.evm.ac, currency), style: 'money' } : null, currency],
      ['Índice SPI', econ?.evm?.spi ?? null, 'Vacío si no es calculable (PV = 0)'],
      ['Índice CPI', econ?.evm?.cpi ?? null, 'Vacío si no es calculable (AC = 0)'],
      ['Estimación al finalizar (EAC)', econ?.evm ? { v: moneyDecimal(econ.evm.eac, currency), style: 'money' } : null, currency],
      ['Advertencia de respaldo', 'Este libro XLSX es para consulta y entrega. No sustituye a una copia completa en JSON de Chronos.', 'Exportación sin macros ni fórmulas activas'],
    ];
    specs.push({ name: 'Resumen', rows, freezeTop: true, colWidths: [28, 36, 48] });
  }

  if (selected.has('Tareas')) {
    const rows: XlsxCellInput[][] = [
      ['ID', 'Codigo', 'Titulo', 'PadreID', 'TipoNodo', 'TipoProgramacion', 'BaseTiempo', 'DuracionMin', 'DuracionHoras', 'DuracionTranscurridaMin', 'DuracionIntroducidaMin', 'TrabajoHoras', 'Inicio', 'Fin', 'InicioTexto', 'FinTexto', 'ZonaHoraria', 'HolguraTotalMin', 'Critica', 'Restriccion', 'FechaRestriccion', 'FechaLimite', 'Manual', 'Responsable', 'Calendario', 'Prioridad', 'AvanceRealPct', 'Notas', ...(occurrences ? ['SerieID','Nominal','ZonaSerie'] : []), ...(hasCuts ? ['Cortes','TramosActivos','PausasExplicitasMin'] : []), ...(hasLeveling ? ['NivelacionTipo','NivelacionLimite','NivelacionMotivo'] : [])],
      ...plan.tasks.map((t) => {
        const isSummary = parents.has(t.id);
        const timing = schedule.byTask.get(t.id);
        const isMilestone = !isSummary && t.duration === 0 && (timing?.workingMinutes ?? 0) === 0;
        const obs = obsMap?.get(t.id);
        const dur = resolveTaskDurations(t, timing, isSummary, summaryWorkingMinutes);
        return [
          t.id,
          t.code ?? '',
          t.title,
          t.parentId ?? '',
          isSummary ? 'Resumen' : isMilestone ? 'Hito' : 'Tarea',
          t.type,
          t.basis === 'elapsed' ? 'Transcurrido' : 'Laborable',
          dur.scheduledMinutes,
          dur.scheduledMinutes != null ? Number((dur.scheduledMinutes / 60).toFixed(2)) : null,
          dur.elapsedMinutes,
          dur.enteredMinutes,
          t.work != null ? Number((t.work / 60).toFixed(2)) : timing?.workMinutes != null ? Number((timing.workMinutes / 60).toFixed(2)) : null,
          dateCell(timing?.start, clock),
          dateCell(timing?.end, clock),
          timing ? clock.localText(timing.start) : '',
          timing ? clock.localText(timing.end) : '',
          plan.timeZone,
          timing?.floatMinutes ?? null,
          timing?.critical ? 'SI' : 'NO',
          t.constraint.kind,
          dateCell(t.constraint.at, clock),
          dateCell(t.deadline, clock),
          t.manual ? 'SI' : 'NO',
          t.owner,
          t.calendarId ? calMap.get(t.calendarId)?.name ?? t.calendarId : calMap.get(plan.calendarId)?.name ?? '',
          { v: t.priority, style: 'integer' as XlsxStyle },
          obs?.progress ? { v: obs.progress.physical / 10000, style: 'percent' as XlsxStyle } : null,
          t.notes ?? '',
          ...(occurrences ? seriesCells(occurrences,t.id) : []),
          ...(hasCuts ? [{ v: t.cuts?.length ?? 0, style: 'integer' as XlsxStyle }, { v: timing ? timing.segments.length : 0, style: 'integer' as XlsxStyle }, { v: timing ? splitSummary(timing).explicitPauseMinutes : 0, style: 'integer' as XlsxStyle }] : []),
          ...(hasLeveling ? [
            lvlMap.get(t.id)?.boundKind ?? (t.leveledEnd !== undefined ? 'finishNotAfter' : t.leveledStart !== undefined ? 'startNotBefore' : ''),
            (t.leveledEnd ?? t.leveledStart) !== undefined ? clock.localText((t.leveledEnd ?? t.leveledStart)!) : '',
            lvlMap.get(t.id)?.reason ?? '',
          ] : []),
        ];
      }),
    ];
    specs.push({ name: 'Tareas', rows, freezeTop: true, autoFilter: true, colWidths: [20, 14, 34, 18, 12, 16, 14, 14, 14, 18, 18, 14, 18, 18, 18, 18, 16, 14, 10, 12, 18, 18, 10, 20, 20, 10, 14, 32, ...(occurrences ? [18, 18, 16] : []), ...(hasCuts ? [10, 14, 20] : []), ...(hasLeveling ? [16, 18, 36] : [])] });
  }

  if (selected.has('Dependencias')) {
    const rows: XlsxCellInput[][] = [
      ['ID', 'PredecesoraID', 'PredecesoraCodigo', 'PredecesoraTitulo', 'SucesoraID', 'SucesoraCodigo', 'SucesoraTitulo', 'Tipo', 'DesfaseMinutos', 'DesfaseHoras', 'Base'],
      ...plan.dependencies.map((d) => {
        const pred = taskMap.get(d.predecessorId);
        const succ = taskMap.get(d.successorId);
        return [
          d.id,
          d.predecessorId,
          pred?.code ?? '',
          pred?.title ?? '',
          d.successorId,
          succ?.code ?? '',
          succ?.title ?? '',
          d.type,
          { v: d.lag, style: 'integer' as XlsxStyle },
          Number((d.lag / 60).toFixed(2)),
          d.basis === 'elapsed' ? 'Transcurrido' : 'Laborable',
        ];
      }),
    ];
    specs.push({ name: 'Dependencias', rows, freezeTop: true, colWidths: [18, 18, 16, 28, 18, 16, 28, 10, 14, 14, 14] });
  }

  if (selected.has('Calendarios')) {
    const dayNames = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
    const fmtShifts = (shifts: Array<{ start: number; end: number }>) =>
      shifts.length
        ? shifts.map((s) => `${String(Math.floor(s.start / 60)).padStart(2, '0')}:${String(s.start % 60).padStart(2, '0')}-${String(Math.floor(s.end / 60)).padStart(2, '0')}:${String(s.end % 60).padStart(2, '0')}`).join(', ')
        : 'No laborable';
    const rows: XlsxCellInput[][] = [
      ['CalendarioID', 'Nombre', 'Tipo', 'ZonaHoraria', 'DetalleSemanal', 'FechaExcepcion', 'FranjasExcepcion', 'Etiqueta'],
    ];
    for (const cal of plan.calendars) {
      const weekStr = cal.week.map((s, idx) => `${dayNames[idx]}: ${fmtShifts(s)}`).join(' | ');
      if (!cal.exceptions.length) {
        rows.push([cal.id, cal.name, cal.id === plan.calendarId ? 'Base del proyecto' : 'Específico', plan.timeZone, weekStr, null, '', '']);
      } else {
        for (const ex of cal.exceptions) {
          rows.push([cal.id, cal.name, cal.id === plan.calendarId ? 'Base del proyecto' : 'Específico', plan.timeZone, weekStr, isoDateCell(ex.date), fmtShifts(ex.shifts), ex.label]);
        }
      }
    }
    specs.push({ name: 'Calendarios', rows, freezeTop: true, colWidths: [18, 24, 18, 16, 54, 14, 24, 24] });
  }

  if (selected.has('Recursos')) {
    const load = analyzeMinuteLoad(plan, schedule);
    const loadByRes = new Map(load.resources.map((r) => [r.resourceId, r]));
    const rows: XlsxCellInput[][] = [
      ['ID', 'Nombre', 'Tipo', 'CapacidadPct', 'Unidad', 'Calendario', 'TarifaNominal', 'Moneda', 'MinutosAsignados', 'MinutosSobreasignados'],
      ...plan.resources.map((r) => {
        const resLoad = loadByRes.get(r.id);
        return [
          r.id,
          r.name,
          r.kind,
          r.capacityPct,
          r.unit || (r.kind === 'material' ? 'ud' : '%'),
          r.calendarId ? calMap.get(r.calendarId)?.name ?? r.calendarId : calMap.get(plan.calendarId)?.name ?? '',
          r.rate,
          r.rate != null ? currency : '',
          resLoad && resLoad.allocatedMinutes !== null ? { v: resLoad.allocatedMinutes, style: 'integer' as XlsxStyle } : null,
          resLoad ? { v: resLoad.excessMinutes, style: 'integer' as XlsxStyle } : null,
        ];
      }),
    ];
    specs.push({ name: 'Recursos', rows, freezeTop: true, colWidths: [18, 24, 14, 14, 12, 22, 14, 10, 18, 20] });
  }

  if (selected.has('Asignaciones')) {
    const rows: XlsxCellInput[][] = [
      ['TareaID', 'TareaCodigo', 'TareaTitulo', 'RecursoID', 'RecursoNombre', 'TipoRecurso', 'CantidadOUso', 'Unidad', 'IgnoraCalendario'],
    ];
    for (const t of plan.tasks) {
      for (const a of t.assignments) {
        const r = resMap.get(a.resourceId);
        rows.push([
          t.id,
          t.code ?? '',
          t.title,
          a.resourceId,
          r?.name ?? a.resourceId,
          r?.kind ?? '',
          a.amount,
          r?.kind === 'material' ? (r.unit || 'ud') : '%',
          a.ignoreCalendar ? 'SI' : 'NO',
        ]);
      }
    }
    specs.push({ name: 'Asignaciones', rows, freezeTop: true, colWidths: [18, 14, 30, 18, 24, 14, 14, 10, 16] });
  }

  if (selected.has('Gastos vigentes')) {
    const effectiveCosts = mgmt
      ? effectiveExecution(mgmt.execution, mgmt.statusAt).filter((e) => e.kind === 'cost')
      : [];
    const rows: XlsxCellInput[][] = [
      [{ v: `GASTOS VIGENTES HASTA ${clock.localText(mgmt?.statusAt ?? schedule.start).replace('T', ' ')} (${plan.timeZone}): excluye registros sustituidos y futuros. Esta columna es sumable directamente sin doble contabilización.`, style: 'default' }],
      ['RegistroID', 'FechaEfectiva', 'ZonaHoraria', 'TareaID', 'TareaCodigo', 'TareaTitulo', 'ClaseGasto', 'ImporteVigente', 'Moneda', 'CompromisoID', 'Origen'],
      ...effectiveCosts.map((e) => {
        const cost = e as Extract<typeof e, { kind: 'cost' }>;
        return [
          cost.id,
          dateCell(cost.at, clock),
          plan.timeZone,
          cost.taskId,
          taskMap.get(cost.taskId)?.code ?? '',
          taskMap.get(cost.taskId)?.title ?? cost.taskId,
          cost.costType,
          { v: moneyDecimal(cost.amount, currency), style: 'money' as XlsxStyle },
          currency,
          cost.commitmentId ?? '',
          cost.source,
        ];
      }),
    ];
    specs.push({ name: 'Gastos vigentes', rows, freezeTop: true, headerRow: 1, autoFilter: true, colWidths: [18, 18, 16, 18, 14, 28, 14, 16, 10, 18, 28] });
  }

  if (selected.has('Ejecución')) {
    const rows: XlsxCellInput[][] = [
      [{ v: 'HISTÓRICO DE AUDITORÍA: incluye registros sustituidos (Vigente=NO) y futuros (Vigente=FUTURO). NO sume la columna ImporteMonetario directamente; use ImporteEfectivo o la hoja «Gastos vigentes».', style: 'default' }],
      ['RegistroID', 'Tipo', 'Vigente', 'TareaID', 'TareaTitulo', 'FechaEfectiva', 'RegistradoAt', 'ZonaHoraria', 'Estado', 'AvancePct', 'MinutosTrabajo', 'ImporteMonetario', 'ImporteEfectivo', 'Moneda', 'ClaseCoste', 'InicioReal', 'FinReal', 'ReemplazaID', 'Origen'],
      ...(mgmt?.execution ?? []).map((e) => {
        const isFuture = e.at > mgmt!.statusAt;
        const status = isFuture ? 'FUTURO' : replacedIds.has(e.id) ? 'NO' : 'SI';
        return [
          e.id,
          e.kind,
          status,
          e.taskId,
          taskMap.get(e.taskId)?.title ?? e.taskId,
          dateCell(e.at, clock),
          e.recordedAt,
          plan.timeZone,
          e.kind === 'progress' ? e.state : '',
          e.kind === 'progress' ? { v: e.physical / 10000, style: 'percent' as XlsxStyle } : null,
          e.kind === 'work' ? { v: e.minutes, style: 'integer' as XlsxStyle } : e.kind === 'remaining' ? e.work : null,
          e.kind === 'cost' ? { v: moneyDecimal(e.amount, currency), style: 'money' as XlsxStyle } : null,
          e.kind === 'cost' ? { v: status === 'SI' ? moneyDecimal(e.amount, currency) : 0, style: 'money' as XlsxStyle } : null,
          e.kind === 'cost' ? currency : '',
          e.kind === 'cost' ? e.costType : '',
          e.kind === 'progress' ? dateCell(e.actualStart, clock) : null,
          e.kind === 'progress' ? dateCell(e.actualFinish, clock) : null,
          e.replaces ?? '',
          e.source,
        ];
      }),
    ];
    specs.push({ name: 'Ejecución', rows, freezeTop: true, headerRow: 1, autoFilter: true, colWidths: [18, 12, 10, 18, 28, 18, 22, 16, 12, 12, 14, 16, 16, 10, 14, 18, 18, 18, 28] });
  }

  if (selected.has('Presupuestos')) {
    const rows: XlsxCellInput[][] = [
      ['TareaID', 'TareaCodigo', 'TareaTitulo', 'Moneda', 'PresupuestoAsignado', 'CostePlanificado', 'CosteFijo', 'Origen'],
      ...(econ?.rows ?? []).map((row) => {
        const b = mgmt?.budgets.find((item) => item.taskId === row.taskId);
        const t = taskMap.get(row.taskId);
        return [
          row.taskId,
          t?.code ?? '',
          t?.title ?? row.taskId,
          currency,
          { v: moneyDecimal(row.budget, currency), style: 'money' as XlsxStyle },
          { v: moneyDecimal(row.plannedCost, currency), style: 'money' as XlsxStyle },
          { v: moneyDecimal(b?.fixed, currency), style: 'money' as XlsxStyle },
          b?.source ?? 'Cálculo por tarifas',
        ];
      }),
    ];
    specs.push({ name: 'Presupuestos', rows, freezeTop: true, colWidths: [18, 14, 30, 10, 20, 20, 16, 26] });
  }

  if (selected.has('Costes')) {
    const rows: XlsxCellInput[][] = [
      [{ v: 'HISTÓRICO DE COSTES: contiene registros sustituidos (Vigente=NO) y futuros (Vigente=FUTURO). NO sume la columna Importe directamente; use ImporteEfectivo o la hoja «Gastos vigentes».', style: 'default' }],
      ['RegistroID', 'Vigente', 'Fecha', 'ZonaHoraria', 'TareaID', 'TareaTitulo', 'ClaseGasto', 'Importe', 'ImporteEfectivo', 'Moneda', 'CompromisoID', 'ReemplazaID', 'Origen'],
      ...(mgmt?.execution.filter((e) => e.kind === 'cost') ?? []).map((e) => {
        const cost = e as Extract<typeof e, { kind: 'cost' }>;
        const isFuture = cost.at > mgmt!.statusAt;
        const status = isFuture ? 'FUTURO' : replacedIds.has(cost.id) ? 'NO' : 'SI';
        return [
          cost.id,
          status,
          dateCell(cost.at, clock),
          plan.timeZone,
          cost.taskId,
          taskMap.get(cost.taskId)?.title ?? cost.taskId,
          cost.costType,
          { v: moneyDecimal(cost.amount, currency), style: 'money' as XlsxStyle },
          { v: status === 'SI' ? moneyDecimal(cost.amount, currency) : 0, style: 'money' as XlsxStyle },
          currency,
          cost.commitmentId ?? '',
          cost.replaces ?? '',
          cost.source,
        ];
      }),
    ];
    specs.push({ name: 'Costes', rows, freezeTop: true, headerRow: 1, autoFilter: true, colWidths: [18, 10, 18, 16, 18, 28, 14, 16, 16, 10, 18, 18, 28] });
  }

  if (selected.has('Compromisos')) {
    const rows: XlsxCellInput[][] = [
      ['CompromisoID', 'Fecha', 'ZonaHoraria', 'TareaID', 'TareaTitulo', 'Importe', 'Moneda', 'Pendiente', 'Descripción'],
      ...(econ?.commitmentBalance ?? []).map((c) => [
        c.id,
        dateCell(c.at, clock),
        plan.timeZone,
        c.taskId,
        taskMap.get(c.taskId)?.title ?? c.taskId,
        { v: moneyDecimal(c.amount, currency), style: 'money' as XlsxStyle },
        currency,
        { v: moneyDecimal(c.outstanding, currency), style: 'money' as XlsxStyle },
        c.description,
      ]),
    ];
    specs.push({ name: 'Compromisos', rows, freezeTop: true, colWidths: [18, 18, 16, 18, 28, 16, 10, 16, 36] });
  }

  if (selected.has('Líneas base')) {
    const rows: XlsxCellInput[][] = [
      ['LineaBaseID', 'Nombre', 'Activa', 'CapturadaAt', 'Moneda', 'TareaID', 'TareaTitulo', 'InicioBase', 'FinBase', 'PresupuestoBase', 'MinutosLaborablesBase'],
    ];
    for (const bl of mgmt?.baselines ?? []) {
      const blClock = new ProjectClock(bl.plan.timeZone);
      for (const e of bl.entries) {
        rows.push([
          bl.id,
          bl.name,
          bl.id === mgmt?.activeBaselineId ? 'SI' : 'NO',
          bl.capturedAt,
          bl.currency,
          e.taskId,
          bl.plan.tasks.find((t) => t.id === e.taskId)?.title ?? e.taskId,
          dateCell(e.start, blClock),
          dateCell(e.end, blClock),
          { v: moneyDecimal(e.budget, bl.currency), style: 'money' as XlsxStyle },
          e.working,
        ]);
      }
    }
    if (!mgmt?.baselines.length && plan.baseline) {
      for (const e of plan.baseline.entries) {
        rows.push([
          'temporal-baseline',
          plan.baseline.name,
          'SI',
          plan.baseline.capturedAt,
          currency,
          e.taskId,
          taskMap.get(e.taskId)?.title ?? e.taskId,
          dateCell(e.start, clock),
          dateCell(e.end, clock),
          null,
          null,
        ]);
      }
    }
    specs.push({ name: 'Líneas base', rows, freezeTop: true, colWidths: [18, 26, 8, 24, 10, 18, 28, 18, 18, 18, 20] });
  }

  if (selected.has('Valor ganado')) {
    const evm = econ?.evm;
    const rows: XlsxCellInput[][] = [
      ['Nivel', 'TareaID', 'TareaTitulo', 'FechaEstado', 'Moneda', 'BAC', 'PV', 'EV', 'AC', 'SV', 'CV', 'SPI', 'CPI', 'EAC', 'ETC', 'VAC'],
    ];
    if (evm) {
      rows.push([
        'Proyecto global',
        '',
        project.name,
        dateCell(mgmt!.statusAt, clock),
        currency,
        { v: moneyDecimal(evm.bac, currency), style: 'money' },
        { v: moneyDecimal(evm.pv, currency), style: 'money' },
        { v: moneyDecimal(evm.ev, currency), style: 'money' },
        { v: moneyDecimal(evm.ac, currency), style: 'money' },
        { v: moneyDecimal(evm.sv, currency), style: 'money' },
        { v: moneyDecimal(evm.cv, currency), style: 'money' },
        evm.spi,
        evm.cpi,
        { v: moneyDecimal(evm.eac, currency), style: 'money' },
        { v: moneyDecimal(evm.etc, currency), style: 'money' },
        { v: moneyDecimal(evm.vac, currency), style: 'money' },
      ]);
      for (const row of evm.rows) {
        const sv = row.ev !== null && row.pv !== null ? row.ev - row.pv : null;
        const cv = row.ev !== null && row.ac !== null ? row.ev - row.ac : null;
        const spi = row.ev !== null && row.pv !== null && row.pv > 0 ? row.ev / row.pv : null;
        const cpi = row.ev !== null && row.ac !== null && row.ac > 0 ? row.ev / row.ac : null;
        const eac =
          row.bac !== null && row.ev !== null && row.ac !== null && row.ev > 0
            ? divideRoundedRatio(row.bac, row.ac, row.ev)
            : null;
        const etc = eac !== null && row.ac !== null ? eac - row.ac : null;
        const vac = eac !== null && row.bac !== null ? row.bac - eac : null;
        rows.push([
          'Tarea',
          row.taskId,
          taskTitleOf(row.taskId),
          dateCell(mgmt!.statusAt, clock),
          currency,
          { v: moneyDecimal(row.bac, currency), style: 'money' },
          { v: moneyDecimal(row.pv, currency), style: 'money' },
          { v: moneyDecimal(row.ev, currency), style: 'money' },
          { v: moneyDecimal(row.ac, currency), style: 'money' },
          { v: moneyDecimal(sv, currency), style: 'money' },
          { v: moneyDecimal(cv, currency), style: 'money' },
          spi,
          cpi,
          { v: moneyDecimal(eac, currency), style: 'money' },
          { v: moneyDecimal(etc, currency), style: 'money' },
          { v: moneyDecimal(vac, currency), style: 'money' },
        ]);
      }
    }
    specs.push({ name: 'Valor ganado', rows, freezeTop: true, colWidths: [16, 18, 28, 18, 10, 14, 14, 14, 14, 14, 14, 10, 10, 14, 14, 14] });
  }

  if (selected.has('Riesgos')) {
    const rows: XlsxCellInput[][] = [
      ['RiesgoID', 'Descripción', 'Categoría', 'Probabilidad', 'Impacto', 'Exposición', 'Estado', 'Propietario', 'FechaRevisión', 'Prevención', 'Contingencia', 'TareasAfectadas'],
      ...(mgmt?.risks ?? []).map((r) => [
        r.id,
        r.description,
        r.category,
        { v: r.probability, style: 'integer' as XlsxStyle },
        { v: r.impact, style: 'integer' as XlsxStyle },
        { v: r.probability * r.impact, style: 'integer' as XlsxStyle },
        r.state,
        r.owner,
        dateCell(r.reviewAt, clock),
        r.prevention,
        r.contingency,
        r.taskIds.join(', '),
      ]),
    ];
    specs.push({ name: 'Riesgos', rows, freezeTop: true, colWidths: [18, 34, 16, 12, 12, 12, 12, 18, 18, 28, 28, 22] });
  }

  if (selected.has('Incidencias')) {
    const rows: XlsxCellInput[][] = [
      ['IncidenciaID', 'Descripción', 'Fecha', 'Gravedad', 'Estado', 'Responsable', 'DemoraMinutos', 'CosteAsociado', 'Moneda', 'Acción', 'TareasAfectadas'],
      ...(mgmt?.issues ?? []).map((i) => [
        i.id,
        i.description,
        dateCell(i.at, clock),
        { v: i.severity, style: 'integer' as XlsxStyle },
        i.state,
        i.owner,
        i.delay,
        { v: moneyDecimal(i.cost, currency), style: 'money' as XlsxStyle },
        i.cost != null ? currency : '',
        i.action,
        i.taskIds.join(', '),
      ]),
    ];
    specs.push({ name: 'Incidencias', rows, freezeTop: true, colWidths: [18, 34, 18, 12, 12, 18, 14, 16, 10, 30, 22] });
  }

  if (selected.has('Entregables')) {
    const rows: XlsxCellInput[][] = [
      ['TipoElemento', 'TareaID', 'TareaTitulo', 'ElementoID', 'Título', 'EstadoOAceptación', 'CriterioONotas'],
    ];
    for (const d of mgmt?.details ?? []) {
      const tName = taskMap.get(d.taskId)?.title ?? d.taskId;
      for (const deliv of d.deliverables) {
        rows.push(['Entregable', d.taskId, tName, deliv.id, deliv.title, deliv.accepted ? 'Aceptado' : 'Pendiente', deliv.criteria]);
      }
      for (const chk of d.checklist) {
        rows.push(['Lista de verificación', d.taskId, tName, chk.id, chk.title, chk.done ? 'Completado' : 'Pendiente', '']);
      }
    }
    specs.push({ name: 'Entregables', rows, freezeTop: true, colWidths: [20, 18, 28, 18, 30, 16, 36] });
  }

  if (selected.has('Escenarios')) {
    const snap = mgmt ? comparisonSnapshot(plan, mgmt, schedule) : null;
    const rows: XlsxCellInput[][] = [
      ['Elemento', 'Proyecto', 'Inicio', 'FinPrevisto', 'Estimado', 'Real', 'Moneda', 'MinutosExceso', 'RiesgosAbiertos', 'IncidenciasAbiertas', 'EventosSimulación'],
    ];
    if (mgmt?.scenario) {
      if (mgmt.scenario.origin) {
        const o = mgmt.scenario.origin.summary;
        rows.push([
          'Plan origen',
          mgmt.scenario.origin.name,
          dateCell(o.start, new ProjectClock(o.timeZone)),
          dateCell(o.finish, new ProjectClock(o.timeZone)),
          { v: moneyDecimal(o.estimated, o.currency), style: 'money' },
          { v: moneyDecimal(o.actual, o.currency), style: 'money' },
          o.currency,
          o.excessMinutes,
          o.risks,
          o.issues,
          0,
        ]);
      }
      if (snap) {
        rows.push([
          'Escenario simulado',
          project.name,
          dateCell(snap.start, clock),
          dateCell(snap.finish, clock),
          { v: moneyDecimal(snap.estimated, snap.currency), style: 'money' },
          { v: moneyDecimal(snap.actual, snap.currency), style: 'money' },
          snap.currency,
          snap.excessMinutes,
          snap.risks,
          snap.issues,
          mgmt.scenario.events.length,
        ]);
      }
    }
    specs.push({ name: 'Escenarios', rows, freezeTop: true, colWidths: [18, 26, 18, 18, 16, 16, 10, 14, 14, 16, 16] });
  }

  if (selected.has('Cronograma visual')) {
    let minStart = schedule.start;
    let maxEnd = schedule.finish;
    for (const timing of schedule.byTask.values()) {
      minStart = Math.min(minStart, timing.start);
      maxEnd = Math.max(maxEnd, timing.end);
    }
    const spanMin = Math.max(1, maxEnd - minStart);
    const totalDays = Math.max(1, Math.ceil(spanMin / 1440));
    const maxSlots = 48;
    const stepDays = Math.max(1, Math.ceil(totalDays / maxSlots));
    const stepMin = stepDays * 1440;
    const slotCount = Math.min(maxSlots, Math.max(1, Math.ceil(spanMin / stepMin)));
    const header: XlsxCellInput[] = ['Código', 'Tarea', 'Inicio', 'Fin'];
    for (let i = 0; i < slotCount; i++) {
      const slotStart = minStart + i * stepMin;
      header.push(clock.localText(slotStart).slice(5, 10));
    }
    const rows: XlsxCellInput[][] = [header];
    for (const t of plan.tasks) {
      const timing = schedule.byTask.get(t.id);
      const isSummary = parents.has(t.id);
      const isMilestone = !isSummary && t.duration === 0 && (timing?.workingMinutes ?? 0) === 0;
      const row: XlsxCellInput[] = [
        t.code ?? '',
        t.title,
        timing ? clock.localText(timing.start) : '',
        timing ? clock.localText(timing.end) : '',
      ];
      for (let i = 0; i < slotCount; i++) {
        const s0 = minStart + i * stepMin;
        const s1 = s0 + stepMin;
        const overlaps = timing && (isMilestone ? timing.start >= s0 && timing.start < s1 : timing.start < s1 && timing.end > s0);
        if (overlaps) {
          const style: XlsxStyle = isMilestone ? 'barMilestone' : isSummary ? 'barSummary' : timing.critical ? 'barCritical' : 'barNormal';
          row.push({ v: isMilestone ? '◆' : '■', style });
        } else {
          row.push('');
        }
      }
      rows.push(row);
    }
    specs.push({ name: 'Cronograma visual', rows, freezeTop: true, colWidths: [12, 30, 16, 16, ...Array.from({ length: slotCount }, () => 7)] });
  }

  if (!specs.length) {
    throw new Error('Selecciona al menos una hoja para generar el libro XLSX profesional.');
  }
  return buildStyledXlsx(specs);
}
