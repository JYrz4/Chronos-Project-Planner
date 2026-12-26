import { decimalPlaces, earnedValue, observations, plannedAt, projectEconomics } from './management-economics.js';
import { comparisonSnapshot } from './management-planning.js';
import { xmlEscape } from './mspdi-xml.js';
import { ProjectClock } from './professional-calendar.js';
import { analyzeMinuteLoad, isOverload } from './professional-resources.js';
import { scheduleProfessional } from './professional-scheduler.js';
import type { MinuteTask } from './professional-types.js';
import type { ChronosProject } from './types.js';

export type ProfessionalVisualKind =
  | 'gantt-hours'
  | 'calendars'
  | 'resource-load'
  | 'economic-curves'
  | 'baseline-comparison'
  | 'scenario-comparison'
  | 'network';

export const PROFESSIONAL_VISUAL_KINDS = [
  { id: 'gantt-hours', label: 'Gantt por horas' },
  { id: 'calendars', label: 'Calendarios' },
  { id: 'resource-load', label: 'Carga de recursos' },
  { id: 'economic-curves', label: 'Curvas económicas (PV / EV / AC)' },
  { id: 'baseline-comparison', label: 'Comparación de líneas base' },
  { id: 'scenario-comparison', label: 'Comparación de escenarios' },
  { id: 'network', label: 'Red de precedencias (AON)' },
] as const;

function esc(value: string): string {
  return xmlEscape(value);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function fmtMoneyShort(minor: number, currency: string): string {
  const places = decimalPlaces(currency);
  return `${(minor / 10 ** places).toLocaleString('es-ES', { useGrouping: true, maximumFractionDigits: places })} ${currency}`;
}

export interface ProfessionalGanttOptions {
  zoom?: 'hour' | 'day' | 'week' | 'month';
  showBaseline?: boolean;
  windowStart?: number;
  windowEnd?: number;
  maxTicks?: number;
}

function formatScaleLabel(zoomMin: number): string {
  if (zoomMin === 60) return 'por horas (1 h)';
  if (zoomMin < 1440) return `cada ${zoomMin / 60} h`;
  if (zoomMin === 1440) return 'diaria (1 d)';
  if (zoomMin === 2880) return 'cada 2 días';
  if (zoomMin === 10080) return 'semanal';
  if (zoomMin === 20160) return 'quincenal';
  if (zoomMin === 43200) return 'mensual';
  return `cada ${Math.round(zoomMin / 1440)} días`;
}

export function renderProfessionalGanttSvg(
  project: ChronosProject,
  options: ProfessionalGanttOptions = {},
): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('El Gantt por horas requiere un proyecto por minutos.');
  const clock = new ProjectClock(plan.timeZone);
  const schedule = scheduleProfessional(plan);
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const mgmt = project.management;
  const activeEconBase = mgmt?.baselines.find((b) => b.id === mgmt.activeBaselineId);
  const baseEntries: Array<{ taskId: string; start: number; end: number }> = plan.baseline?.entries?.length
    ? plan.baseline.entries
    : (activeEconBase?.entries ?? []);
  const baseMap = new Map(baseEntries.map((e) => [e.taskId, e]));

  let fullStart = schedule.start;
  let fullFinish = schedule.finish;
  for (const timing of schedule.byTask.values()) {
    fullStart = Math.min(fullStart, timing.start);
    fullFinish = Math.max(fullFinish, timing.end);
  }
  if (options.showBaseline !== false) {
    for (const b of baseEntries) {
      fullStart = Math.min(fullStart, b.start);
      fullFinish = Math.max(fullFinish, b.end);
    }
  }

  const hasExplicitWindow = options.windowStart !== undefined || options.windowEnd !== undefined;
  const viewStart = options.windowStart !== undefined ? Math.max(fullStart, options.windowStart) : fullStart;
  const viewEndRaw = options.windowEnd !== undefined ? Math.min(fullFinish, options.windowEnd) : fullFinish;
  const viewEnd = Math.max(viewStart + 60, viewEndRaw);

  const zoom = options.zoom ?? 'day';
  const requestedZoomMin = zoom === 'hour' ? 60 : zoom === 'day' ? 1440 : zoom === 'week' ? 10080 : 43200;
  const maxTicks = Math.max(24, options.maxTicks ?? 360);
  const spanMin = Math.max(requestedZoomMin, viewEnd - viewStart);
  const stepLadder = [60, 120, 240, 360, 720, 1440, 2880, 10080, 20160, 43200, 129600];
  let effectiveZoomMin = stepLadder.find((step) => step >= requestedZoomMin && Math.ceil(spanMin / step) + 1 <= maxTicks)
    ?? stepLadder.at(-1)!;
  const scaleAdapted = effectiveZoomMin !== requestedZoomMin;
  const pxPerTick = effectiveZoomMin <= 60 ? 32 : effectiveZoomMin <= 720 ? 44 : effectiveZoomMin <= 1440 ? 88 : 110;
  const tickCount = Math.max(2, Math.ceil(spanMin / effectiveZoomMin) + 1);

  const leftFrozen = 310;
  const topFrozen = 76;
  const rowHeight = 36;
  const timelineW = tickCount * pxPerTick;
  const width = Math.max(980, leftFrozen + timelineW + 24);
  const rows = plan.tasks;
  const height = topFrozen + Math.max(1, rows.length) * rowHeight + 48;

  const xOf = (minute: number) => leftFrozen + ((minute - viewStart) / effectiveZoomMin) * pxPerTick;
  const maxX = leftFrozen + timelineW;

  const gridAndTicks: string[] = [];
  let lastDateShown = '';
  let lastDateX = -999;
  const hourEvery = pxPerTick >= 44 ? 2 : 3;
  for (let i = 0; i <= tickCount; i++) {
    const x = leftFrozen + i * pxPerTick;
    const tMin = viewStart + i * effectiveZoomMin;
    const localStr = clock.localText(tMin);
    const dateStr = localStr.slice(0, 10);
    const hourStr = localStr.slice(11, 16);
    gridAndTicks.push(`<line x1="${x}" y1="${topFrozen}" x2="${x}" y2="${height - 32}" stroke="#e2ddd2" stroke-width="1"/>`);
    if (i < tickCount) {
      if (effectiveZoomMin < 1440) {
        if ((dateStr !== lastDateShown || i % 8 === 0) && x - lastDateX >= 72) {
          gridAndTicks.push(`<text x="${x + 4}" y="26" font-family="Segoe UI, Arial" font-size="10.5" font-weight="bold" fill="#162436">${esc(dateStr)}</text>`);
          lastDateShown = dateStr;
          lastDateX = x;
        }
        if (i % hourEvery === 0) {
          gridAndTicks.push(`<text x="${x + 4}" y="${topFrozen - 14}" font-family="Segoe UI, Arial" font-size="10" font-weight="bold" fill="#334155">${esc(hourStr)}</text>`);
        }
      } else {
        gridAndTicks.push(`<text x="${x + 6}" y="${topFrozen - 14}" font-family="Segoe UI, Arial" font-size="10.5" font-weight="bold" fill="#162436">${esc(dateStr)}</text>`);
      }
    }
  }

  const rowSvg = rows
    .map((task, idx) => {
      const y = topFrozen + idx * rowHeight;
      const timing = schedule.byTask.get(task.id);
      const isSummary = parents.has(task.id);
      const isMilestone = !isSummary && task.duration === 0;
      const fillBg = idx % 2 === 0 ? '#ffffff' : '#f9f6ef';
      const label = `${task.code ? `${task.code} ` : ''}${task.title}`;
      const barColor = isSummary ? '#334155' : timing?.critical ? '#9B2234' : '#2D4C6E';
      let shape = '';
      let contentBox = `<rect data-chronos-content="1" x="${leftFrozen + 2}" y="${y + 4}" width="60" height="${rowHeight - 8}" fill="none"/>`;
      if (timing) {
        const visibleTask = timing.end >= viewStart && timing.start <= viewEnd;
        if (visibleTask) {
          const rawX1 = xOf(timing.start);
          const rawX2 = xOf(timing.end);
          const x1 = Math.max(leftFrozen, Math.min(maxX - 4, rawX1));
          const x2 = Math.max(x1 + 3, Math.min(maxX, rawX2));
          if (isMilestone) {
            const cy = y + rowHeight / 2;
            shape = `<polygon points="${x1},${cy - 7} ${x1 + 7},${cy} ${x1},${cy + 7} ${x1 - 7},${cy}" fill="#C68B2C" stroke="#162436" stroke-width="1"/>`;
            contentBox = `<rect data-chronos-content="1" x="${Math.max(leftFrozen, x1 - 10)}" y="${y + 4}" width="24" height="${rowHeight - 8}" fill="none"/>`;
          } else {
            const h = isSummary ? 10 : 18;
            const by = y + (rowHeight - h) / 2;
            shape = `<rect x="${x1.toFixed(1)}" y="${by}" width="${(x2 - x1).toFixed(1)}" height="${h}" rx="${isSummary ? 2 : 4}" fill="${barColor}"/>`;
            contentBox = `<rect data-chronos-content="1" x="${x1.toFixed(1)}" y="${by}" width="${Math.max(20, x2 - x1).toFixed(1)}" height="${h}" fill="none"/>`;
          }
        }
        const base = options.showBaseline !== false ? baseMap.get(task.id) : undefined;
        if (base && base.end >= viewStart && base.start <= viewEnd) {
          const bx1 = Math.max(leftFrozen, Math.min(maxX - 3, xOf(base.start)));
          const bx2 = Math.max(bx1 + 2, Math.min(maxX, xOf(base.end)));
          shape = `<rect x="${bx1.toFixed(1)}" y="${y + rowHeight - 7}" width="${(bx2 - bx1).toFixed(1)}" height="4" rx="2" fill="#94a3b8"/>${shape}`;
        }
      }
      return [
        `<rect x="0" y="${y}" width="${width}" height="${rowHeight}" fill="${fillBg}"/>`,
        `<line x1="0" y1="${y + rowHeight}" x2="${width}" y2="${y + rowHeight}" stroke="#e7e2d8"/>`,
        `<text x="14" y="${y + 22}" font-family="Segoe UI, Arial" font-size="11" font-weight="${isSummary ? 'bold' : 'normal'}" fill="#162436">${esc(clip(label, 38))}</text>`,
        shape,
        contentBox,
      ].join('');
    })
    .join('');

  const scaleTxt = scaleAdapted
    ? `Escala adaptada automáticamente a ${formatScaleLabel(effectiveZoomMin)} (rango completo sin truncado)`
    : `Escala ${formatScaleLabel(effectiveZoomMin)}`;
  const rangeTxt = `${hasExplicitWindow ? 'Ventana ' : 'Inicio '}${clock.localText(viewStart)} -> ${clock.localText(viewEnd)}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" data-chronos-frozen-left="${leftFrozen}" data-chronos-frozen-top="${topFrozen}" data-chronos-row-height="${rowHeight}" data-chronos-effective-zoom-min="${effectiveZoomMin}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect x="0" y="0" width="${width}" height="${topFrozen}" fill="#EFEAE0"/>
  <text x="14" y="26" font-family="Segoe UI, Arial" font-size="13" font-weight="bold" fill="#162436">${esc(clip(project.name, 28))}</text>
  <text x="14" y="44" font-family="Segoe UI, Arial" font-size="10" fill="#475569">Reloj: ${esc(clip(plan.timeZone, 24))} · Azul: normal | Rojo: crítica</text>
  <text x="14" y="${topFrozen - 14}" font-family="Segoe UI, Arial" font-size="11" font-weight="bold" fill="#162436">Tarea</text>
  <text x="${leftFrozen + 8}" y="44" font-family="Segoe UI, Arial" font-size="10" fill="#475569">${esc(scaleTxt)} · ${esc(rangeTxt)}</text>
  ${gridAndTicks.join('')}
  ${rowSvg}
</svg>`;
}

export function renderCalendarsSvg(project: ChronosProject): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('El diagrama de calendarios requiere un proyecto por minutos.');
  const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const rowHeight = 32;
  const topFrozen = 72;
  const leftFrozen = 220;
  const chartW = 720;
  const width = leftFrozen + chartW + 240;
  const totalRows = Math.max(1, plan.calendars.length * 7);
  const height = topFrozen + totalRows * rowHeight + 36;
  const xHour = (min: number) => leftFrozen + (Math.min(1440, min) / 1440) * chartW;

  const hourMarks = [0, 4, 8, 12, 16, 20, 24]
    .map((h) => {
      const x = leftFrozen + (h / 24) * chartW;
      return `<line x1="${x}" y1="${topFrozen}" x2="${x}" y2="${height - 20}" stroke="#e2ddd2"/><text x="${x}" y="${topFrozen - 12}" text-anchor="middle" font-family="Segoe UI, Arial" font-size="10" fill="#162436">${String(h).padStart(2, '0')}:00</text>`;
    })
    .join('');

  const rows: string[] = [];
  let rowIndex = 0;
  for (const cal of plan.calendars) {
    cal.week.forEach((shifts, dayIdx) => {
      const y = topFrozen + rowIndex * rowHeight;
      rowIndex++;
      const bars = shifts
        .map((s) => {
          const x1 = xHour(s.start);
          const x2 = xHour(s.end);
          return `<rect x="${x1.toFixed(1)}" y="${y + 7}" width="${Math.max(4, x2 - x1).toFixed(1)}" height="18" rx="3" fill="${s.end > 1440 ? '#7D2234' : '#1F6F54'}"/>`;
        })
        .join('');
      const exNote = dayIdx === 0 && cal.exceptions.length ? `${cal.exceptions.length} excepción(es)` : '';
      rows.push(
        `<rect x="0" y="${y}" width="${width}" height="${rowHeight}" fill="${rowIndex % 2 === 0 ? '#ffffff' : '#f9f6ef'}"/>` +
          `<text x="14" y="${y + 20}" font-family="Segoe UI, Arial" font-size="10.5" fill="#162436">${esc(clip(`${cal.name} · ${days[dayIdx]}`, 30))}</text>` +
          `${bars}` +
          `<text x="${leftFrozen + chartW + 14}" y="${y + 20}" font-family="Segoe UI, Arial" font-size="10" fill="#475569">${esc(exNote)}</text>` +
          `<rect data-chronos-content="1" x="${leftFrozen}" y="${y + 4}" width="${chartW}" height="${rowHeight - 8}" fill="none"/>`,
      );
    });
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" data-chronos-frozen-left="${leftFrozen}" data-chronos-frozen-top="${topFrozen}" data-chronos-row-height="${rowHeight}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect width="${width}" height="${topFrozen}" fill="#EFEAE0"/>
  <text x="14" y="28" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Calendarios y franjas horarias</text>
  <text x="14" y="48" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">Reloj IANA: ${esc(plan.timeZone)} · Verde: jornada intra-día | Burdeos: turno nocturno</text>
  ${hourMarks}
  ${rows.join('')}
</svg>`;
}

export function renderResourceLoadSvg(project: ChronosProject): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('La carga de recursos requiere un proyecto por minutos.');
  const schedule = scheduleProfessional(plan);
  const clock = new ProjectClock(plan.timeZone);
  const load = analyzeMinuteLoad(plan, schedule);
  const rowHeight = 64;
  const topFrozen = 72;
  const leftFrozen = 220;
  const barAreaW = 680;
  const width = leftFrozen + barAreaW + 160;
  const resources = load.resources;
  const height = topFrozen + Math.max(1, resources.length) * rowHeight + 36;

  let minStart = schedule.start;
  let maxEnd = schedule.finish;
  for (const res of resources) {
    for (const interval of res.intervals) {
      minStart = Math.min(minStart, interval.start);
      maxEnd = Math.max(maxEnd, interval.end);
    }
  }
  const span = Math.max(1, maxEnd - minStart);
  const xOf = (minute: number) => leftFrozen + ((minute - minStart) / span) * barAreaW;
  const tickCount = 5;
  const dateTicks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const t = Math.round(minStart + (span * i) / tickCount);
    const x = xOf(t);
    return `<line x1="${x.toFixed(1)}" y1="${topFrozen}" x2="${x.toFixed(1)}" y2="${height - 22}" stroke="#e2ddd2"/><text x="${x.toFixed(1)}" y="${topFrozen - 8}" text-anchor="${i === 0 ? 'start' : i === tickCount ? 'end' : 'middle'}" font-family="Segoe UI, Arial" font-size="9.5" fill="#475569">${esc(clock.localText(t).slice(5, 10))}</text>`;
  }).join('');

  const rows = resources.length
    ? resources
        .map((res, idx) => {
          const y = topFrozen + idx * rowHeight;
          const rDef = plan.resources.find((r) => r.id === res.resourceId);
          const cap = Math.max(0, rDef?.capacityPct ?? 100);
          const maxScale = Math.max(
            cap * 1.25,
            ...res.intervals.map((i) => Math.max(i.loadPct, i.capacityPct)),
            100,
          );
          const yOfPct = (pct: number) => y + 54 - (Math.max(0, pct) / maxScale) * 44;
          const bars = res.intervals
            .map((interval) => {
              const x1 = Math.max(leftFrozen, xOf(interval.start));
              const x2 = Math.min(leftFrozen + barAreaW, xOf(interval.end));
              const w = Math.max(3, x2 - x1);
              const h = Math.max(2, (interval.loadPct / maxScale) * 44);
              const over = isOverload(interval);
              return `<rect x="${x1.toFixed(1)}" y="${(y + 54 - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${over ? '#9B2234' : '#2D4C6E'}"/>`;
            })
            .join('');
          const capPoints: string[] = [];
          const availWindows = (rDef?.availability ?? [])
            .filter((av) => av.end > minStart && av.start < maxEnd)
            .sort((a, b) => a.start - b.start);
          if (availWindows.length) {
            let cursor = minStart;
            for (const av of availWindows) {
              const s = Math.max(minStart, av.start);
              const e = Math.min(maxEnd, av.end);
              if (s > cursor) {
                capPoints.push(`${xOf(cursor).toFixed(1)},${yOfPct(cap).toFixed(1)}`);
                capPoints.push(`${xOf(s).toFixed(1)},${yOfPct(cap).toFixed(1)}`);
              }
              if (e > cursor) {
                const startPt = Math.max(cursor, s);
                capPoints.push(`${xOf(startPt).toFixed(1)},${yOfPct(av.capacityPct).toFixed(1)}`);
                capPoints.push(`${xOf(e).toFixed(1)},${yOfPct(av.capacityPct).toFixed(1)}`);
                cursor = e;
              }
            }
            if (cursor < maxEnd) {
              capPoints.push(`${xOf(cursor).toFixed(1)},${yOfPct(cap).toFixed(1)}`);
              capPoints.push(`${(leftFrozen + barAreaW).toFixed(1)},${yOfPct(cap).toFixed(1)}`);
            }
          } else {
            capPoints.push(`${leftFrozen},${yOfPct(cap).toFixed(1)}`, `${leftFrozen + barAreaW},${yOfPct(cap).toFixed(1)}`);
          }
          const summaryTxt = `${Math.round((res.allocatedMinutes ?? 0) / 60)}h · exc. ${Math.round(res.excessMinutes / 60)}h`;
          return [
            `<rect x="0" y="${y}" width="${width}" height="${rowHeight}" fill="${idx % 2 === 0 ? '#ffffff' : '#f9f6ef'}"/>`,
            `<polyline fill="none" points="${capPoints.join(' ')}" stroke="#1F6F54" stroke-dasharray="4 3" stroke-width="1.3"/>`,
            `<text x="14" y="${y + 28}" font-family="Segoe UI, Arial" font-size="11" font-weight="bold" fill="#162436">${esc(clip(rDef?.name ?? res.resourceId, 26))}</text>`,
            `<text x="14" y="${y + 44}" font-family="Segoe UI, Arial" font-size="10" fill="#475569">${esc(rDef?.kind ?? '')} · cap. ${cap}%</text>`,
            bars,
            `<text x="${leftFrozen + barAreaW + 12}" y="${y + 34}" font-family="Segoe UI, Arial" font-size="10.5" fill="${res.excessMinutes > 0 ? '#9B2234' : '#162436'}">${esc(summaryTxt)}</text>`,
            `<rect data-chronos-content="1" x="${leftFrozen}" y="${y + 4}" width="${barAreaW}" height="${rowHeight - 8}" fill="none"/>`,
          ].join('');
        })
        .join('')
    : `<text x="20" y="${topFrozen + 30}" font-family="Segoe UI, Arial" font-size="12" fill="#475569">No hay recursos definidos en este plan.</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" data-chronos-frozen-left="${leftFrozen}" data-chronos-frozen-top="${topFrozen}" data-chronos-row-height="${rowHeight}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect width="${width}" height="${topFrozen}" fill="#EFEAE0"/>
  <text x="14" y="28" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Carga de recursos</text>
  <text x="14" y="48" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">Línea verde escalonada: capacidad (incl. ventanas de disponibilidad) | Barras rojas: sobrecarga</text>
  ${rows}
  ${dateTicks}
</svg>`;
}

export function renderEconomicCurvesSvg(project: ChronosProject): string {
  const plan = project.professionalPlan;
  const mgmt = project.management;
  if (!plan || !mgmt) throw new Error('Las curvas económicas requieren un proyecto profesional con gestión económica.');
  const schedule = scheduleProfessional(plan);
  const clock = new ProjectClock(plan.timeZone);
  const econ = projectEconomics(plan, mgmt, schedule, mgmt.statusAt);
  const baseline = econ.baseline;

  const width = 1040;
  const height = 560;
  const padL = 96;
  const padR = 40;
  const padT = 84;
  const padB = 80;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  let plotStart = schedule.start;
  let endMin = Math.max(schedule.finish, mgmt.statusAt, schedule.start + 60);
  if (baseline) {
    for (const entry of baseline.entries) {
      plotStart = Math.min(plotStart, entry.start);
      endMin = Math.max(endMin, entry.end);
    }
  }
  const points = 12;
  const sampleTimes = Array.from({ length: points + 1 }, (_, i) => Math.round(plotStart + ((endMin - plotStart) * i) / points));
  if (mgmt.statusAt >= plotStart && mgmt.statusAt <= endMin && !sampleTimes.includes(mgmt.statusAt)) {
    sampleTimes.push(mgmt.statusAt);
    sampleTimes.sort((a, b) => a - b);
  }
  const pvSeries: number[] = [];
  const evSeries: Array<number | null> = [];
  const acSeries: Array<number | null> = [];
  const dayCounts = new Map<string, number>();
  for (const t of sampleTimes) {
    const day = clock.localText(t).slice(5, 10);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
  }
  const tickLabels: Array<{ t: number; label: string }> = [];

  for (let i = 0; i < sampleTimes.length; i++) {
    const t = sampleTimes[i]!;
    const local = clock.localText(t);
    const day = local.slice(5, 10);
    tickLabels.push({ t, label: (dayCounts.get(day) ?? 0) > 1 ? `${day} ${local.slice(11, 16)}` : day });
    if (baseline) {
      const pvSum = baseline.entries.reduce((acc, e) => acc + (plannedAt(e, t) ?? 0), 0);
      pvSeries.push(pvSum);
      if (t <= mgmt.statusAt) {
        const obs = observations(mgmt.execution, t);
        const evm = earnedValue(baseline, obs, t);
        evSeries.push(t === plotStart && evm.ev === null ? 0 : evm.ev);
        acSeries.push(t === plotStart && evm.ac === null ? 0 : evm.ac);
      } else {
        evSeries.push(null);
        acSeries.push(null);
      }
    } else {
      pvSeries.push(0);
    }
  }

  const maxMinor = Math.max(
    100,
    econ.evm?.bac ?? 0,
    econ.evm?.eac ?? 0,
    ...pvSeries,
    ...evSeries.filter((v): v is number => v !== null),
    ...acSeries.filter((v): v is number => v !== null),
  );

  const totalSpan = Math.max(1, endMin - plotStart);
  const xAt = (idx: number) => padL + ((sampleTimes[idx]! - plotStart) / totalSpan) * plotW;
  const yAt = (val: number) => padT + plotH - (val / maxMinor) * plotH;

  const poly = (vals: Array<number | null>) =>
    vals
      .flatMap((v, idx) => (v !== null ? [`${xAt(idx).toFixed(1)},${yAt(v).toFixed(1)}`] : []))
      .join(' ');
  const dots = (vals: Array<number | null>, color: string) =>
    vals
      .flatMap((v, idx) => (v !== null ? [`<circle cx="${xAt(idx).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="3.5" fill="${color}"/>`] : []))
      .join('');

  const gridY = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const val = Math.round(maxMinor * f);
      const y = yAt(val);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="#e2ddd2"/><text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="Segoe UI, Arial" font-size="10" fill="#475569">${esc(fmtMoneyShort(val, mgmt.currency))}</text>`;
    })
    .join('');

  const renderedTicks: string[] = [];
  let lastTickX = -999;
  const lastIdx = tickLabels.length - 1;
  for (let idx = 0; idx < tickLabels.length; idx++) {
    const item = tickLabels[idx]!;
    const x = padL + ((item.t - plotStart) / totalSpan) * plotW;
    if (idx === 0 || idx === lastIdx || (x - lastTickX >= 68 && padL + plotW - x >= 44)) {
      renderedTicks.push(
        `<text x="${x.toFixed(1)}" y="${padT + plotH + 20}" text-anchor="middle" font-family="Segoe UI, Arial" font-size="9.5" fill="#475569">${esc(item.label)}</text>`,
      );
      lastTickX = x;
    }
  }
  const gridX = renderedTicks.join('');

  const fmtOrDash = (val: number | null | undefined) => (val != null ? fmtMoneyShort(val, mgmt.currency) : '—');
  const summaryLine = econ.evm
    ? `BAC ${fmtOrDash(econ.evm.bac)} · PV ${fmtOrDash(econ.evm.pv)} · EV ${fmtOrDash(econ.evm.ev)} · AC ${fmtOrDash(econ.evm.ac)}`
    : 'Sin línea base económica activa: solo se muestran ejes de referencia.';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect x="0" y="0" width="${width}" height="68" fill="#EFEAE0"/>
  <text x="20" y="28" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Curvas económicas (PV / EV / AC)</text>
  <text x="20" y="48" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">${esc(summaryLine)} · Azul: PV | Verde: EV | Rojo: AC</text>
  <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#d0cbbf"/>
  ${gridY}
  ${gridX}
  ${baseline ? `<polyline fill="none" stroke="#162436" stroke-width="2.5" points="${poly(pvSeries)}"/>` : ''}
  ${evSeries.some((v) => v !== null) ? `<polyline fill="none" stroke="#1F6F54" stroke-width="2.5" points="${poly(evSeries)}"/>${dots(evSeries, '#1F6F54')}` : ''}
  ${acSeries.some((v) => v !== null) ? `<polyline fill="none" stroke="#9B2234" stroke-width="2.5" stroke-dasharray="6 4" points="${poly(acSeries)}"/>${dots(acSeries, '#9B2234')}` : ''}
  <rect data-chronos-content="1" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none"/>
</svg>`;
}

export function renderBaselineComparisonSvg(project: ChronosProject): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('La comparación de líneas base requiere un proyecto por minutos.');
  const schedule = scheduleProfessional(plan);
  const clock = new ProjectClock(plan.timeZone);
  const mgmt = project.management;
  const activeBase = mgmt?.baselines.find((b) => b.id === mgmt.activeBaselineId);
  const baseByTask = new Map<string, { start: number; end: number }>(
    activeBase
      ? activeBase.entries.map((e) => [e.taskId, e])
      : (plan.baseline?.entries ?? []).map((e) => [e.taskId, e]),
  );

  const leaves = plan.tasks.filter((t) => !plan.tasks.some((other) => other.parentId === t.id));
  const topFrozen = 72;
  const leftFrozen = 280;
  const rowHeight = 40;
  const chartW = 700;
  const width = leftFrozen + chartW + 40;
  const height = topFrozen + Math.max(1, leaves.length) * rowHeight + 36;

  let minStart = schedule.start;
  let maxEnd = schedule.finish;
  for (const e of baseByTask.values()) {
    minStart = Math.min(minStart, e.start);
    maxEnd = Math.max(maxEnd, e.end);
  }
  const span = Math.max(60, maxEnd - minStart);
  const xOf = (m: number) => leftFrozen + ((m - minStart) / span) * chartW;
  const blSampleTimes = Array.from({ length: 6 }, (_, i) => Math.round(minStart + (span * i) / 5));
  const blDayCounts = new Map<string, number>();
  for (const t of blSampleTimes) {
    const day = clock.localText(t).slice(0, 10);
    blDayCounts.set(day, (blDayCounts.get(day) ?? 0) + 1);
  }
  const renderedBlTicks: string[] = [];
  let lastBlTickX = -999;
  for (let i = 0; i < blSampleTimes.length; i++) {
    const t = blSampleTimes[i]!;
    const x = xOf(t);
    const local = clock.localText(t);
    const day = local.slice(0, 10);
    const lbl = (blDayCounts.get(day) ?? 0) > 1 ? `${day.slice(5)} ${local.slice(11, 16)}` : day;
    if (i === 0 || i === blSampleTimes.length - 1 || (x - lastBlTickX >= 84 && leftFrozen + chartW - x >= 60)) {
      renderedBlTicks.push(
        `<line x1="${x.toFixed(1)}" y1="${topFrozen}" x2="${x.toFixed(1)}" y2="${height - 20}" stroke="#e2ddd2"/><text x="${x.toFixed(1)}" y="${topFrozen - 8}" text-anchor="${i === 0 ? 'start' : i === blSampleTimes.length - 1 ? 'end' : 'middle'}" font-family="Segoe UI, Arial" font-size="9.5" fill="#475569">${esc(lbl)}</text>`,
      );
      lastBlTickX = x;
    }
  }
  const blTicks = renderedBlTicks.join('');

  const rows = leaves
    .map((task, idx) => {
      const y = topFrozen + idx * rowHeight;
      const cur = schedule.byTask.get(task.id);
      const base = baseByTask.get(task.id);
      const bRect = base
        ? `<rect x="${xOf(base.start).toFixed(1)}" y="${y + 8}" width="${Math.max(4, xOf(base.end) - xOf(base.start)).toFixed(1)}" height="10" rx="2" fill="#94a3b8"/>`
        : '';
      const cRect = cur
        ? `<rect x="${xOf(cur.start).toFixed(1)}" y="${y + 21}" width="${Math.max(4, xOf(cur.end) - xOf(cur.start)).toFixed(1)}" height="11" rx="2" fill="${cur.critical ? '#9B2234' : '#2D4C6E'}"/>`
        : '';
      return [
        `<rect x="0" y="${y}" width="${width}" height="${rowHeight}" fill="${idx % 2 === 0 ? '#ffffff' : '#f9f6ef'}"/>`,
        `<text x="14" y="${y + 24}" font-family="Segoe UI, Arial" font-size="11" fill="#162436">${esc(clip(`${task.code ?? ''} ${task.title}`, 34))}</text>`,
        bRect,
        cRect,
        `<rect data-chronos-content="1" x="${leftFrozen}" y="${y + 4}" width="${chartW}" height="${rowHeight - 8}" fill="none"/>`,
      ].join('');
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" data-chronos-frozen-left="${leftFrozen}" data-chronos-frozen-top="${topFrozen}" data-chronos-row-height="${rowHeight}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect width="${width}" height="${topFrozen}" fill="#EFEAE0"/>
  <text x="14" y="28" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Comparación con línea base</text>
  <text x="14" y="48" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">Gris superior: línea base (${esc(activeBase?.name ?? plan.baseline?.name ?? 'sin capturar')}) | Inferior: plan actual (${esc(clock.localText(schedule.finish))})</text>
  ${blTicks}
  ${rows}
</svg>`;
}

export function renderScenarioComparisonSvg(project: ChronosProject, other?: ChronosProject): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('La comparación de escenarios requiere un proyecto por minutos.');
  const mgmt = project.management;
  const schedule = scheduleProfessional(plan);
  const currentSnap = mgmt ? comparisonSnapshot(plan, mgmt, schedule) : null;

  const cards: Array<{ label: string; name: string; finish: string; cost: string; badge: string; color: string }> = [];
  if (mgmt?.scenario?.origin) {
    const o = mgmt.scenario.origin.summary;
    const oClock = new ProjectClock(o.timeZone);
    cards.push({
      label: 'Plan origen',
      name: mgmt.scenario.origin.name,
      finish: o.finish != null ? oClock.localText(o.finish) : '—',
      cost: o.estimated != null ? fmtMoneyShort(o.estimated, o.currency) : '—',
      badge: 'Referencia',
      color: '#162436',
    });
  }
  const clock = new ProjectClock(plan.timeZone);
  cards.push({
    label: mgmt?.scenario ? 'Escenario simulado' : 'Plan actual',
    name: project.name,
    finish: clock.localText(schedule.finish),
    cost: currentSnap?.estimated != null ? fmtMoneyShort(currentSnap.estimated, currentSnap.currency) : '—',
    badge: mgmt?.scenario ? 'Simulación' : 'Vigente',
    color: mgmt?.scenario ? '#9B2234' : '#1F6F54',
  });
  if (other?.professionalPlan) {
    const oSched = scheduleProfessional(other.professionalPlan);
    const oClock = new ProjectClock(other.professionalPlan.timeZone);
    const oSnap = other.management ? comparisonSnapshot(other.professionalPlan, other.management, oSched) : null;
    cards.push({
      label: 'Escenario comparado',
      name: other.name,
      finish: oClock.localText(oSched.finish),
      cost: oSnap?.estimated != null ? fmtMoneyShort(oSnap.estimated, oSnap.currency) : '—',
      badge: other.management?.scenario ? 'Simulación' : 'Plan',
      color: '#2D4C6E',
    });
  }

  const width = 980;
  const height = 140 + cards.length * 105;
  const cardsSvg = cards
    .map((c, idx) => {
      const y = 90 + idx * 100;
      return `<rect x="24" y="${y}" width="${width - 48}" height="82" rx="8" fill="#ffffff" stroke="${c.color}" stroke-width="2"/>` +
        `<rect x="24" y="${y}" width="8" height="82" rx="2" fill="${c.color}"/>` +
        `<text x="46" y="${y + 26}" font-family="Segoe UI, Arial" font-size="11" font-weight="bold" fill="${c.color}">${esc(c.label)} · ${esc(c.badge)}</text>` +
        `<text x="46" y="${y + 48}" font-family="Segoe UI, Arial" font-size="14" font-weight="bold" fill="#162436">${esc(clip(c.name, 55))}</text>` +
        `<text x="46" y="${y + 68}" font-family="Segoe UI, Arial" font-size="11" fill="#475569">Fin previsto: ${esc(c.finish)} · Estimado: ${esc(c.cost)}</text>` +
        `<rect data-chronos-content="1" x="24" y="${y}" width="${width - 48}" height="82" fill="none"/>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect width="${width}" height="68" fill="#EFEAE0"/>
  <text x="24" y="28" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Comparación de escenarios</text>
  <text x="24" y="48" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">Las simulaciones mantienen el plan origen inmutable y separado de la realidad registrada.</text>
  ${cardsSvg}
</svg>`;
}

export function renderProfessionalNetworkSvg(project: ChronosProject): string {
  const plan = project.professionalPlan;
  if (!plan) throw new Error('La red de precedencias profesional requiere un proyecto por minutos.');
  const schedule = scheduleProfessional(plan);
  const clock = new ProjectClock(plan.timeZone);
  const parents = new Set(plan.tasks.flatMap((t) => (t.parentId ? [t.parentId] : [])));
  const leaves = plan.tasks.filter((t) => !parents.has(t.id));

  const layerById = new Map<string, number>();
  for (const id of schedule.order) {
    const preds = plan.dependencies.filter((d) => d.successorId === id);
    const layer = preds.length ? Math.max(...preds.map((d) => (layerById.get(d.predecessorId) ?? 0) + 1)) : 0;
    layerById.set(id, layer);
  }
  const byLayer = new Map<number, MinuteTask[]>();
  for (const t of leaves) {
    const layer = layerById.get(t.id) ?? 0;
    const list = byLayer.get(layer) ?? [];
    list.push(t);
    byLayer.set(layer, list);
  }

  const nodeW = 220;
  const nodeH = 76;
  const gapX = 70;
  const gapY = 26;
  const topPad = 76;
  const layers = Math.max(1, byLayer.size);
  const maxPerLayer = Math.max(1, ...[...byLayer.values()].map((l) => l.length));
  const width = Math.max(960, 40 + layers * (nodeW + gapX));
  const height = Math.max(380, topPad + maxPerLayer * (nodeH + gapY) + 32);

  const posById = new Map<string, { x: number; y: number }>();
  for (const [layer, items] of byLayer.entries()) {
    items.forEach((task, rowIdx) => {
      posById.set(task.id, {
        x: 24 + layer * (nodeW + gapX),
        y: topPad + rowIdx * (nodeH + gapY),
      });
    });
  }

  const edgesSvg = plan.dependencies
    .map((d) => {
      const from = posById.get(d.predecessorId);
      const to = posById.get(d.successorId);
      if (!from || !to) return '';
      const x1 = from.x + nodeW;
      const y1 = from.y + nodeH / 2;
      const x2 = to.x;
      const y2 = to.y + nodeH / 2;
      const crit = schedule.byTask.get(d.predecessorId)?.drivingEdges?.has(d.id);
      const mx = (x1 + x2) / 2;
      const lagTxt = d.lag ? ` ${d.lag > 0 ? `+${d.lag}m` : `${d.lag}m`}` : '';
      return `<path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="${crit ? '#9B2234' : '#64748b'}" stroke-width="${crit ? 2.2 : 1.3}" marker-end="url(#arrow)"/>` +
        `<text x="${mx}" y="${(y1 + y2) / 2 - 4}" text-anchor="middle" font-family="Segoe UI, Arial" font-size="9.5" fill="${crit ? '#9B2234' : '#334155'}">${d.type}${lagTxt}</text>`;
    })
    .join('');

  const nodesSvg = leaves
    .map((task) => {
      const pos = posById.get(task.id);
      const timing = schedule.byTask.get(task.id);
      if (!pos) return '';
      const crit = Boolean(timing?.critical);
      const floatH = timing?.floatMinutes != null ? `${(timing.floatMinutes / 60).toFixed(1)}h` : '—';
      return [
        `<rect data-chronos-content="1" x="${pos.x}" y="${pos.y}" width="${nodeW}" height="${nodeH}" rx="6" fill="#ffffff" stroke="${crit ? '#9B2234' : '#162436'}" stroke-width="${crit ? 2.2 : 1.2}"/>`,
        `<text x="${pos.x + 10}" y="${pos.y + 20}" font-family="Segoe UI, Arial" font-size="11" font-weight="bold" fill="#162436">${esc(clip(`${task.code ?? ''} ${task.title}`, 28))}</text>`,
        `<text x="${pos.x + 10}" y="${pos.y + 39}" font-family="Segoe UI, Arial" font-size="9.5" fill="#475569">${timing ? `${esc(clock.localText(timing.start))} -> ${esc(clock.localText(timing.end).slice(5))}` : 'Sin fechas'}</text>`,
        `<text x="${pos.x + 10}" y="${pos.y + 58}" font-family="Segoe UI, Arial" font-size="9.5" fill="${crit ? '#9B2234' : '#1F6F54'}">${crit ? 'RUTA CRÍTICA' : `Holgura ${floatH}`} · ${(task.duration / 60).toFixed(1)}h</text>`,
      ].join('');
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs><marker id="arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><polygon points="0 0, 8 3, 0 6" fill="#475569"/></marker></defs>
  <rect width="${width}" height="${height}" fill="#F7F4EC"/>
  <rect width="${width}" height="58" fill="#EFEAE0"/>
  <text x="20" y="26" font-family="Segoe UI, Arial" font-size="15" font-weight="bold" fill="#162436">${esc(project.name)} · Red de precedencias (AON)</text>
  <text x="20" y="44" font-family="Segoe UI, Arial" font-size="10.5" fill="#475569">Reloj: ${esc(plan.timeZone)} · Bordes en burdeos: ruta crítica · ${leaves.length} nodos de trabajo</text>
  ${edgesSvg}
  ${nodesSvg}
</svg>`;
}

export function renderProfessionalVisualSvg(
  project: ChronosProject,
  kind: ProfessionalVisualKind,
  options: ProfessionalGanttOptions & { comparisonProject?: ChronosProject } = {},
): string {
  switch (kind) {
    case 'gantt-hours':
      return renderProfessionalGanttSvg(project, {
        zoom: options.zoom,
        showBaseline: options.showBaseline,
        windowStart: options.windowStart,
        windowEnd: options.windowEnd,
        maxTicks: options.maxTicks,
      });
    case 'calendars': return renderCalendarsSvg(project);
    case 'resource-load': return renderResourceLoadSvg(project);
    case 'economic-curves': return renderEconomicCurvesSvg(project);
    case 'baseline-comparison': return renderBaselineComparisonSvg(project);
    case 'scenario-comparison': return renderScenarioComparisonSvg(project, options.comparisonProject);
    case 'network': return renderProfessionalNetworkSvg(project);
  }
}
