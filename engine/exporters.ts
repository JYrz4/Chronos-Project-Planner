import { getDayUnitLabel, listCalendarDaysInRange } from './calendar.js';
import { isDrivingEdge } from './scheduler.js';
import type {
  ChronosProject,
  SCurvePoint,
  ResourceAnalysis,
  ScheduleResult,
  TaskItem,
  TrackingSummary,
} from './types.js';

/** XML-safe text: control characters invalid in XML 1.0 and lone surrogates are dropped from the output only. */
export function esc(value: string): string {
  return value
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export type CsvSeparator = ';' | ',' | '\t';

function csvCell(val: string | number, separator: CsvSeparator = ';'): string {
  // With ';' (Spanish regional Excel) numbers use a decimal comma so they stay numbers when opened.
  const text = typeof val === 'number' && separator === ';' ? String(val).replace('.', ',') : String(val);
  const raw = text.replace(/\r\n|\r|\n/g, ' ');
  const s = typeof val === 'string' && /^(?:[\t\r\n]|[\s\uFEFF]*[=+\-@＝＋－＠])/.test(val) ? `'${raw}` : raw;
  if (s.includes(separator) || /["\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportProjectJson(project: ChronosProject): string {
  return JSON.stringify(
    {
      schema: 'chronos-project/v1',
      exportedAt: new Date().toISOString(),
      disclaimer:
        'Las estimaciones temporales y de coste orientativo no constituyen predicciones garantizadas.',
      project,
    },
    null,
    2,
  );
}

export function exportProjectCsv(
  project: ChronosProject,
  schedule: ScheduleResult,
  options: { separator?: CsvSeparator } = {},
): string {
  if (project.professionalPlan) throw new Error('El CSV histórico usa días. Exporte el JSON del plan por minutos.');
  const separator = options.separator ?? ';';
  const phaseMap = new Map(project.phases.map((p) => [p.id, p.name]));
  const subjectMap = new Map(project.subjects.map((s) => [s.id, s.name]));
  const headers = [
    'Código',
    'Tarea',
    'Fase',
    'Asignatura',
    'Tipo académico',
    'Responsable',
    'Rol RACI',
    'Kanban',
    'Estado',
    'Inicio CPM',
    'Fin CPM',
    `Duración (${getDayUnitLabel(project.calendar)})`,
    'PERT O',
    'PERT M',
    'PERT P',
    'PERT Te',
    'Holgura total',
    'Ruta crítica',
    'Avance (%)',
    'Esfuerzo (h)',
  ];

  const rows = project.tasks.map((t) => {
    const s = schedule.scheduledById[t.id];
    return [
      t.code,
      t.title,
      phaseMap.get(t.phaseId) ?? '',
      t.subjectId ? subjectMap.get(t.subjectId) ?? '' : '',
      t.academicType,
      t.ownerName,
      t.responsibilityRole,
      t.kanbanColumn,
      t.status,
      s?.startDate ?? '',
      s?.endDate ?? '',
      s?.durationDays ?? t.durationDays,
      t.pert?.optimisticDays ?? '',
      t.pert?.likelyDays ?? '',
      t.pert?.pessimisticDays ?? '',
      s?.pertExpectedDays ?? '',
      s?.totalFloatDays ?? 0,
      s?.isCritical ? 'SI' : 'NO',
      s?.progress ?? t.progress,
      s?.effortHours ?? t.effortHours,
    ]
      .map((cell) => csvCell(cell, separator))
      .join(separator);
  });

  return `\uFEFF${[headers.map((cell) => csvCell(cell, separator)).join(separator), ...rows].join('\r\n')}`;
}

export function renderGanttSvg(
  project: ChronosProject,
  schedule: ScheduleResult,
  opts: { showBaseline?: boolean; showCritical?: boolean; scale?: 'day' | 'week' | 'month' | 'quarter' } = {},
): string {
  const showBaseline = opts.showBaseline ?? true;
  const showCritical = opts.showCritical ?? true;

  const days = listCalendarDaysInRange(schedule.projectStartDate, schedule.projectEndDate);
  const dayToCol = new Map(days.map((d, i) => [d, i]));

  const leftW = 340;
  const rowH = 42;
  const headerH = 56;
  const scale = opts.scale ?? 'day';
  const colW = { day: 24, week: 10, month: 4, quarter: 2 }[scale];
  const chartW = Math.max(420, days.length * colW);
  const totalW = leftW + chartW + 30;
  const totalH = headerH + project.tasks.length * rowH + 64;

  const base = project.baselines.find((b) => b.id === project.activeBaselineId);
  const baseMap = new Map(base?.entries.map((e) => [e.taskId, e]) ?? []);

  const dayHeaders = days
    .map((d, idx) => {
      const x = leftW + idx * colW;
      const step = { day: 3, week: 7, month: 30, quarter: 91 }[scale];
      const showLabel = idx === 0 || idx === days.length - 1 || idx % step === 0;
      if (!showLabel && scale !== 'day') return '';
      return `<line x1="${x}" y1="${headerH}" x2="${x}" y2="${totalH - 38}" stroke="rgba(22,36,54,0.08)" stroke-width="1"/>
      ${showLabel ? `<text x="${x + 2}" y="44" font-family="monospace" font-size="9" fill="#5B6776">${d.slice(5)}</text>` : ''}`;
    })
    .join('');

  const taskRowCoords = new Map<string, { x1: number; x2: number; y: number }>();
  const byId = new Map(project.tasks.map((task) => [task.id, task]));
  const depthOf = (task: TaskItem) => {
    let depth = 0;
    for (let cursor = task.parentId ? byId.get(task.parentId) : undefined; cursor && depth < 50; cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined) depth++;
    return depth;
  };

  const rowsSvg = project.tasks
    .map((t, idx) => {
      const s = schedule.scheduledById[t.id];
      const y = headerH + idx * rowH;
      const barY = y + 8;
      const bg = idx % 2 === 0 ? '#FBF9F3' : '#F4EFE4';
      const depth = depthOf(t);
      const indent = Math.min(depth, 8) * 12;
      const labelPrefix = depth ? '↳ ' : '';
      let barSvg = '';

      if (s) {
        const c1 = dayToCol.get(s.startDate) ?? 0;
        const c2 = dayToCol.get(s.endDate) ?? c1;
        const x1 = leftW + c1 * colW;
        const x2 = leftW + (c2 + 1) * colW;
        taskRowCoords.set(t.id, { x1, x2, y: barY + 8 });

        if (showBaseline) {
          const bEntry = baseMap.get(t.id);
          if (bEntry) {
            const bc1 = dayToCol.get(bEntry.startDate);
            const bc2 = dayToCol.get(bEntry.endDate);
            if (bc1 !== undefined && bc2 !== undefined) {
              const bx = leftW + bc1 * colW;
              const bw = Math.max(colW, (bc2 - bc1 + 1) * colW);
              barSvg += `<rect x="${bx}" y="${barY + 17}" width="${bw}" height="4" rx="2" fill="none" stroke="#162436" stroke-width="1" stroke-dasharray="3 2" opacity="0.55"/>`;
            }
          }
        }

        barSvg += `<rect data-chronos-content="1" x="${x1}" y="${barY}" width="${Math.max(colW, x2 - x1)}" height="15" fill="none" stroke="none"/>`;
        if (t.isMilestone) {
          // A finish milestone sits at the close of its day; a start milestone at its opening.
          const mx = s.milestoneAnchor === 'finish' ? x1 + colW : x1 + colW / 2;
          const my = barY + 8;
          barSvg += `<polygon points="${mx},${my - 7} ${mx + 7},${my} ${mx},${my + 7} ${mx - 7},${my}" fill="#B86A35" stroke="#162436" stroke-width="1.2"/>`;
        } else {
          const bw = Math.max(colW, x2 - x1);
          const isCrit = showCritical && s.isCritical;
          const fill = s.isSummary ? '#162436' : isCrit ? '#7D2234' : '#2C4968';
          const progW = Math.round((bw * s.progress) / 100);
          barSvg += `<rect x="${x1}" y="${barY}" width="${bw}" height="${s.isSummary ? 10 : 15}" rx="3" fill="${fill}" opacity="0.88"/>`;
          if (isCrit && !s.isSummary) {
            barSvg += `<rect x="${x1}" y="${barY}" width="${bw}" height="15" rx="3" fill="url(#crit-hatch)"/>`;
          }
          if (progW > 0 && !s.isSummary) {
            barSvg += `<rect x="${x1}" y="${barY + 11}" width="${progW}" height="4" rx="1" fill="#B86A35"/>`;
          }
        }
      }

      const label = labelPrefix + t.code + ' ' + t.title;
      const perLine = 55 - Math.round(indent / 6);
      // Break the two lines at a space when there is one, never in the middle of a word.
      const space = label.length > perLine ? label.lastIndexOf(' ', perLine) : -1;
      const cut = space > perLine / 2 ? space : perLine;
      const first = label.slice(0, cut);
      const rest = label.slice(cut).trimStart();
      const second = rest.length > perLine ? rest.slice(0, perLine - 1) + '…' : rest;
      const tx = 12 + indent;
      return `<g><title>${esc(label)}</title><rect x="0" y="${y}" width="${totalW}" height="${rowH}" fill="${bg}"/>
      <text x="${tx}" y="${y + 16}" font-family="sans-serif" font-size="11" font-weight="${s?.isSummary ? '600' : '400'}" fill="#162436"><tspan x="${tx}">${esc(first)}</tspan><tspan x="${tx}" dy="13">${esc(second)}</tspan></text>
      ${barSvg}</g>`;
    })
    .join('\n');

  const depsSvg = project.dependencies
    .map((dep) => {
      const from = taskRowCoords.get(dep.predecessorId);
      const to = taskRowCoords.get(dep.successorId);
      if (!from || !to) return '';
      const sx = dep.type === 'SS' || dep.type === 'SF' ? from.x1 : from.x2;
      const ex = dep.type === 'FF' || dep.type === 'SF' ? to.x2 : to.x1;
      const midX = sx + 8;
      return `<path d="M${sx} ${from.y} H${midX} V${to.y} H${ex}" fill="none" stroke="#B86A35" stroke-width="1.2" opacity="0.8"/>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="Cronograma Gantt de ${esc(project.name)}" data-chronos-frozen-left="${leftW}" data-chronos-frozen-top="${headerH}" data-chronos-row-height="${rowH}">
  <defs>
    <pattern id="crit-hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="8" stroke="#F7F4EC" stroke-width="1.5" opacity="0.45"/>
    </pattern>
  </defs>
  <rect width="${totalW}" height="${totalH}" fill="#F7F4EC"/>
  <rect x="0" y="0" width="${totalW}" height="${headerH}" fill="#162436"/>
  <text x="14" y="24" font-family="Georgia, serif" font-size="16" fill="#F7F4EC">${esc(project.name)} — Cronograma Gantt</text>
  <text x="14" y="42" font-family="sans-serif" font-size="10.5" fill="#D4C7B2">${schedule.projectStartDate} → ${schedule.projectEndDate} (${schedule.totalWorkingDays} ${getDayUnitLabel(project.calendar)})</text>
  ${dayHeaders}
  ${rowsSvg}
  ${depsSvg}
  <text x="14" y="${totalH - 14}" font-family="sans-serif" font-size="10" fill="#5B6776">Leyenda: Azul tinta = tarea/fase · Burdeos tramado = ruta crítica · Rombo cobre = hito · Trazo discontinuo = línea base</text>
</svg>`;
}

export function renderPertSvg(
  project: ChronosProject,
  schedule: ScheduleResult,
  options: { model?: 'calendar' | 'pert' } = {},
): string {
  // 'pert' draws the decimal network (Te); 'calendar' the integer model used by the Gantt.
  const network = options.model === 'pert' ? schedule.pertSummary.network : null;
  const timing = (id: string) => {
    const s = schedule.scheduledById[id]!;
    const n = network?.byTask[id];
    return n ? { es: n.es, ef: n.ef, ls: n.ls, lf: n.lf, tf: n.totalFloat, critical: n.isCritical, dur: n.expectedDays }
      : { es: s.earlyStartWork, ef: s.earlyFinishWork, ls: s.lateStartWork, lf: s.lateFinishWork, tf: s.totalFloatDays, critical: s.isCritical, dur: s.durationDays };
  };
  const fmt = (value: number) => network ? value.toFixed(2).replace(/\.?0+$/, '') : String(value);
  const criticalEdges = new Set(network
    ? project.dependencies.filter((edge) => {
      const p = network.byTask[edge.predecessorId];
      const s = network.byTask[edge.successorId];
      return p?.isCritical && s?.isCritical && isDrivingEdge(edge, p.es, p.ef, s.es, s.expectedDays);
    }).map((edge) => edge.id)
    : schedule.criticalEdgeIds);
  const leafTasks = project.tasks.filter((t) => {
    const s = schedule.scheduledById[t.id];
    return s && !s.isSummary;
  });

  // Topological level assignment for clean left-to-right AON network
  const levelMap = new Map<string, number>();
  const incoming = new Map<string, string[]>();
  for (const t of leafTasks) incoming.set(t.id, []);
  for (const d of project.dependencies) {
    incoming.get(d.successorId)?.push(d.predecessorId);
  }
  for (const id of schedule.topologicalOrder) {
    const preds = incoming.get(id) ?? [];
    const maxPredLvl = preds.reduce((mx, pid) => Math.max(mx, levelMap.get(pid) ?? 0), -1);
    levelMap.set(id, maxPredLvl + 1);
  }

  const byLevel = new Map<number, TaskItem[]>();
  for (const t of leafTasks) {
    const lvl = levelMap.get(t.id) ?? 0;
    const arr = byLevel.get(lvl) ?? [];
    arr.push(t);
    byLevel.set(lvl, arr);
  }

  const maxLevel = Math.max(0, ...byLevel.keys());
  const maxRows = Math.max(1, ...Array.from(byLevel.values()).map((a) => a.length));

  const boxW = 196;
  const boxH = 88;
  const colGap = 72;
  const rowGap = 28;
  const padX = 36;
  const padY = 74;

  const totalW = padX * 2 + (maxLevel + 1) * boxW + maxLevel * colGap;
  const totalH = padY + maxRows * boxH + Math.max(0, maxRows - 1) * rowGap + 48;

  const posMap = new Map<string, { x: number; y: number }>();
  for (const [lvl, list] of byLevel.entries()) {
    const x = padX + lvl * (boxW + colGap);
    list.forEach((t, rIdx) => {
      const y = padY + rIdx * (boxH + rowGap);
      posMap.set(t.id, { x, y });
    });
  }

  const edgesSvg = project.dependencies
    .map((dep) => {
      const p = posMap.get(dep.predecessorId);
      const s = posMap.get(dep.successorId);
      if (!p || !s) return '';
      const x1 = p.x + boxW;
      const y1 = p.y + boxH / 2;
      const x2 = s.x;
      const y2 = s.y + boxH / 2;
      const cx1 = x1 + colGap * 0.45;
      const cx2 = x2 - colGap * 0.45;
      const isCritEdge = criticalEdges.has(dep.id);
      const stroke = isCritEdge ? '#7D2234' : '#6A7584';
      const label = `${dep.type}${dep.lagDays !== 0 ? (dep.lagDays > 0 ? `+${dep.lagDays}` : `${dep.lagDays}`) : ''}`;
      return `<path d="M${x1} ${y1} C${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${isCritEdge ? 2.1 : 1.3}"/>
      <rect x="${((x1 + x2) / 2 - 17).toFixed(1)}" y="${((y1 + y2) / 2 - 8).toFixed(1)}" width="34" height="15" rx="3" fill="#F7F4EC" stroke="${stroke}" stroke-width="0.8"/>
      <text x="${((x1 + x2) / 2).toFixed(1)}" y="${((y1 + y2) / 2 + 3).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="8.5" fill="${stroke}">${esc(label)}</text>`;
    })
    .join('\n');

  const nodesSvg = leafTasks
    .map((t) => {
      const pos = posMap.get(t.id);
      const s = schedule.scheduledById[t.id];
      if (!pos || !s) return '';
      const time = timing(t.id);
      const isCrit = time.critical;
      const border = isCrit ? '#7D2234' : '#162436';
      const headBg = isCrit ? '#7D2234' : '#162436';
      const pertTag =
        s.pertExpectedDays !== null
          ? `Te:${s.pertExpectedDays.toFixed(2)}d (σ²:${s.pertVariance?.toFixed(2)})${network ? '' : ` · Gantt ${s.durationDays}d`}`
          : `D:${s.durationDays}d · H:${fmt(time.tf)}d`;

      return `<rect data-chronos-content="1" x="${pos.x}" y="${pos.y}" width="${boxW}" height="${boxH}" fill="none" stroke="none"/><g transform="translate(${pos.x} ${pos.y})">
        <rect width="${boxW}" height="${boxH}" rx="6" fill="#FBF9F4" stroke="${border}" stroke-width="${isCrit ? 2.2 : 1.2}"/>
        <rect width="${boxW}" height="24" rx="6" fill="${headBg}"/>
        <rect y="14" width="${boxW}" height="10" fill="${headBg}"/>
        <text x="8" y="16" font-family="monospace" font-size="10" font-weight="600" fill="#F7F4EC">${esc(t.code)} ${t.isMilestone ? '◆' : ''}</text>
        <text x="${boxW - 8}" y="16" text-anchor="end" font-family="monospace" font-size="9" fill="#F0DFCA">${isCrit ? 'CRÍTICA' : `TF ${fmt(time.tf)}d`}</text>
        <title>${esc(t.title)}</title>
        <text x="8" y="40" font-family="sans-serif" font-size="10.5" font-weight="600" fill="#162436">${esc(t.title.length > 30 ? t.title.slice(0, 29) + '…' : t.title)}</text>
        <text x="8" y="56" font-family="monospace" font-size="9" fill="#5A6675">ES:${fmt(time.es)} EF:${fmt(time.ef)} | LS:${fmt(time.ls)} LF:${fmt(time.lf)}</text>
        <text x="8" y="74" font-family="monospace" font-size="9" fill="#B86A35">${esc(pertTag)}</text>
      </g>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="Red PERT y Precedencias de ${esc(project.name)}" data-chronos-frozen-left="0" data-chronos-frozen-top="52">
  <rect width="${totalW}" height="${totalH}" fill="#F7F4EC"/>
  <rect width="${totalW}" height="52" fill="#162436"/>
  <text x="20" y="24" font-family="Georgia, serif" font-size="16" fill="#F7F4EC">${esc(project.name)} — Red PERT / Precedencias (AON) · ${network ? 'modelo PERT decimal (Te)' : 'modelo de calendario (duraciones enteras)'}</text>
  <text x="20" y="41" font-family="sans-serif" font-size="10.5" fill="#D4C7B2">${network
    ? `Duración con Te: ${network.durationDays.toFixed(2)} d · ${network.criticalTaskIds.length} actividades críticas (Te) · Gantt entero: ${schedule.totalWorkingDays} ${getDayUnitLabel(project.calendar)}`
    : `Duración CPM: ${schedule.totalWorkingDays} ${getDayUnitLabel(project.calendar)} · ${schedule.criticalTaskIds.length} tareas críticas${schedule.pertSummary.hasPertTasks ? ` · Duración con medias PERT: ${schedule.pertSummary.criticalMeanDays.toFixed(2)} d` : ''}`}</text>
  ${edgesSvg}
  ${nodesSvg}
</svg>`;
}

/**
 * S-curve with three distinct series (A-39): planned (dashed), observed real records (dots joined only
 * between records) and the projection after the reference date (dotted). Nothing is drawn where no data exist.
 */
export function renderSCurveSvg(points: SCurvePoint[], size: { width?: number; height?: number } = {}): string {
  const w = size.width ?? 860;
  const h = size.height ?? 340;
  const pad = 46;
  const xStep = (w - pad * 2) / Math.max(1, points.length - 1);
  const x = (i: number) => (pad + i * xStep).toFixed(1);
  const y = (pct: number) => (h - pad - (Math.min(100, Math.max(0, pct)) / 100) * (h - pad * 2)).toFixed(1);
  const planned = points.map((p, i) => `${x(i)},${y(p.plannedPct)}`).join(' ');
  const observed = points.map((p, i) => ({ p, i })).filter(({ p }) => p.actualPct !== null);
  const observedLine = observed.map(({ p, i }) => `${x(i)},${y(p.actualPct!)}`).join(' ');
  const lastObserved = observed[observed.length - 1];
  const projected = [
    ...(lastObserved ? [`${x(lastObserved.i)},${y(lastObserved.p.actualPct!)}`] : []),
    ...points.map((p, i) => ({ p, i })).filter(({ p }) => p.projectedPct !== null).map(({ p, i }) => `${x(i)},${y(p.projectedPct!)}`),
  ].join(' ');
  const dots = observed.map(({ p, i }) => `<circle cx="${x(i)}" cy="${y(p.actualPct!)}" r="4.5" fill="#9A5426"><title>${esc(p.date)}: ${p.actualPct}% ${p.observedFrom === 'baseline' ? '(registrado en una línea base)' : '(avance actual)'}</title></circle>`).join('');
  const labels = points.map((p, i) => i === 0 || i === points.length - 1 || i % 3 === 0
    ? `<text x="${x(i)}" y="${h - pad + 15}" text-anchor="middle" font-family="monospace" font-size="9" fill="#566273">${esc(p.date.slice(5))}</text>` : '').join('');
  return `<svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Curva S: planificado, real registrado y proyectado">
  <rect width="${w}" height="${h}" fill="#FBF9F4" rx="4"/>
  <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="#9AA5B1" stroke-width="1"/>
  <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${h - pad}" stroke="#9AA5B1" stroke-width="1"/>
  <text x="${pad - 6}" y="${pad + 4}" text-anchor="end" font-family="monospace" font-size="9" fill="#566273">100%</text>
  <text x="${pad - 6}" y="${h - pad}" text-anchor="end" font-family="monospace" font-size="9" fill="#566273">0%</text>
  ${labels}
  <polyline points="${planned}" fill="none" stroke="#162436" stroke-width="2.2" stroke-dasharray="6 4"/>
  ${observed.length > 1 ? `<polyline points="${observedLine}" fill="none" stroke="#9A5426" stroke-width="2.6"/>` : ''}
  ${projected.split(' ').length > 1 ? `<polyline points="${projected}" fill="none" stroke="#9A5426" stroke-width="1.8" stroke-dasharray="2 4" opacity="0.9"/>` : ''}
  ${dots}
  <g font-family="sans-serif" font-size="10" fill="#162436">
    <line x1="${pad}" y1="18" x2="${pad + 24}" y2="18" stroke="#162436" stroke-width="2.2" stroke-dasharray="6 4"/><text x="${pad + 30}" y="21">Planificado (línea base)</text>
    <circle cx="${pad + 190}" cy="18" r="4.5" fill="#9A5426"/><text x="${pad + 200}" y="21">Real registrado</text>
    <line x1="${pad + 300}" y1="18" x2="${pad + 324}" y2="18" stroke="#9A5426" stroke-width="1.8" stroke-dasharray="2 4"/><text x="${pad + 330}" y="21">Proyectado según el plan vigente (no observado)</text>
  </g>
</svg>`;
}

export function renderWbsSvg(project: ChronosProject, schedule: ScheduleResult): string {
  const taskMap = new Map(project.tasks.map((task) => [task.id, task]));
  const phases = [...project.phases];
  const phaseIds = new Set(phases.map((phase) => phase.id));
  if (!phases.length || project.tasks.some((task) => !phaseIds.has(task.phaseId))) {
    phases.push({ id: '', name: 'Sin fase', order: phases.length, colorTag: '#B86A35' });
  }
  const roots = new Map(phases.map((phase) => [phase.id, [] as TaskItem[]]));
  const children = new Map<string, TaskItem[]>();
  for (const task of project.tasks) {
    if (task.parentId && taskMap.has(task.parentId)) {
      const group = children.get(task.parentId) ?? [];
      group.push(task);
      children.set(task.parentId, group);
    } else {
      (roots.get(task.phaseId) ?? roots.get(''))?.push(task);
    }
  }
  let maxDepth = 0;
  let maxItems = 0;
  const groups = phases.map((phase) => {
    const stack = [...roots.get(phase.id)!].reverse().map((task) => ({ task, depth: 0 }));
    const rows: { task: TaskItem; depth: number }[] = [];
    while (stack.length) {
      const row = stack.pop()!;
      rows.push(row);
      maxDepth = Math.max(maxDepth, row.depth);
      for (const child of [...(children.get(row.task.id) ?? [])].reverse()) stack.push({ task: child, depth: row.depth + 1 });
    }
    maxItems = Math.max(maxItems, rows.length);
    return { phase, rows };
  });
  const colW = 260 + Math.min(42, maxDepth) * 12;
  const totalW = Math.max(760, groups.length * (colW + 24) + 16);
  const totalH = 190 + Math.max(1, maxItems) * 58 + 28;
  const branches = groups.map(({ phase, rows }, index) => {
    const x = 20 + index * (colW + 24);
    const center = x + colW / 2;
    const pos = new Map(rows.map(({ task, depth }, i) => [
      task.id, { x: x + 24 + Math.min(depth, 42) * 12, y: 190 + i * 58 },
    ]));
    const nodes = rows.map(({ task, depth }) => {
      const { x: left, y } = pos.get(task.id)!;
      const parent = task.parentId ? pos.get(task.parentId) : undefined;
      const branch = parent ? `M${parent.x + 5} ${parent.y + 48} V${y + 22} H${left}` : `M${x + 12} 176 V${y + 22} H${left}`;
      const critical = schedule.scheduledById[task.id]?.isCritical && !schedule.scheduledById[task.id]?.isSummary;
      const title = task.title.length > 39 ? task.title.slice(0, 38) + '…' : task.title;
      return `<g><title>${esc(task.title)}</title><path d="${branch}" fill="none" stroke="#9AA5B1"/><rect data-chronos-content="1" x="${left}" y="${y}" width="${x + colW - left}" height="48" fill="none" stroke="none"/>
      <rect x="${left}" y="${y}" width="${x + colW - left}" height="48" rx="4" fill="#FBF9F4" stroke="${critical ? '#7D2234' : '#CBD2D9'}"/>
      <text x="${left + 8}" y="${y + 17}" font-family="monospace" font-size="9.5" fill="#162436">${esc(task.code)} · ${schedule.scheduledById[task.id]?.progress ?? task.progress}%${depth > 42 ? ` · nivel ${depth + 1}` : ''}</text>
      <text x="${left + 8}" y="${y + 32}" font-family="sans-serif" font-size="10.5" fill="#162436">${esc(title)}</text>
      <text x="${left + 8}" y="${y + 43}" font-family="sans-serif" font-size="8.5" fill="#5A6675">${esc(task.ownerName.slice(0, 18))} (${esc(task.responsibilityRole)})</text></g>`;
    }).join('\n');
    return `<path d="M${totalW / 2} 112 V128 H${center} V142" fill="none" stroke="#162436"/>
    <rect x="${x}" y="142" width="${colW}" height="34" rx="5" fill="#B86A35"/>
    <text x="${center}" y="163" text-anchor="middle" font-family="sans-serif" font-size="11.5" fill="#F7F4EC">${esc(phase.name.slice(0, 32))}</text>${nodes}`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="EDT de ${esc(project.name)}" data-chronos-frozen-left="0" data-chronos-frozen-top="52">
  <rect width="${totalW}" height="${totalH}" fill="#F7F4EC"/>
  <rect width="${totalW}" height="52" fill="#162436"/>
  <text x="20" y="24" font-family="Georgia, serif" font-size="16" fill="#F7F4EC">${esc(project.name)} — Estructura de Desglose del Trabajo (EDT / WBS)</text>
  <text x="20" y="41" font-family="sans-serif" font-size="10.5" fill="#D4C7B2">${project.tasks.length} elementos EDT · ${schedule.totalWorkingDays} ${getDayUnitLabel(project.calendar)}</text>
  <rect x="${totalW / 2 - 150}" y="68" width="300" height="44" rx="6" fill="#162436"/>
  <text x="${totalW / 2}" y="94" text-anchor="middle" font-family="Georgia, serif" font-size="13" fill="#F7F4EC">${esc(project.code)} · ${esc(project.name.slice(0, 34))}</text>
  ${branches}
</svg>`;
}

export function renderPrintableHtmlReport(
  project: ChronosProject,
  schedule: ScheduleResult,
  resources: ResourceAnalysis,
  tracking: TrackingSummary,
): string {
  const ganttSvg = renderGanttSvg(project, schedule, { showBaseline: true, showCritical: true });
  const pertSvg = renderPertSvg(project, schedule);

  const taskRows = project.tasks
    .map((t) => {
      const s = schedule.scheduledById[t.id];
      return `<tr>
        <td><code>${esc(t.code)}</code></td>
        <td>${esc(t.title)}</td>
        <td>${esc(t.ownerName)} (${esc(t.responsibilityRole)})</td>
        <td><code>${s?.startDate ?? ''}</code></td>
        <td><code>${s?.endDate ?? ''}</code></td>
        <td>${s?.durationDays ?? t.durationDays} d</td>
        <td>${s?.totalFloatDays ?? 0} d</td>
        <td>${s?.isCritical ? '<strong>Sí</strong>' : 'No'}</td>
        <td>${s?.progress ?? t.progress}%</td>
      </tr>`;
    })
    .join('');

  const resRows = resources.summaries
    .map(
      (r) => `<tr>
        <td>${esc(r.name)}</td>
        <td>${esc(r.role)}</td>
        <td>${r.totalAllocatedHours} h / ${r.totalCapacityHours} h</td>
        <td>${r.avgUtilizationPct}% (pico ${r.peakUtilizationPct}%)</td>
        <td>${r.overallocatedDays}</td>
        <td>${r.userEstimatedCost !== null ? `${r.userEstimatedCost.toFixed(2)} €` : '—'}</td>
      </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <title>Informe Chronos — ${esc(project.name)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #162436; background: #fff; margin: 28px; line-height: 1.45; }
    h1, h2 { font-family: Georgia, serif; margin-bottom: 6px; }
    .meta { color: #52606D; font-size: 13px; margin-bottom: 18px; }
    .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 20px; }
    .kpi { border: 1px solid #CBD2D9; padding: 10px 12px; border-radius: 6px; background: #F7F4EC; }
    .kpi span { display: block; font-size: 11px; text-transform: uppercase; color: #52606D; }
    .kpi strong { font-size: 18px; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0 22px; font-size: 12px; }
    th, td { border-bottom: 1px solid #D9E2EC; padding: 6px 8px; text-align: left; }
    th { background: #F0F4F8; text-transform: uppercase; font-size: 11px; }
    .diagram { margin: 14px 0 24px; border: 1px solid #D9E2EC; padding: 8px; }
    .diagram svg { width: 100%; height: auto; }
    .notice { background: #F7F4EC; border-left: 4px solid #B86A35; padding: 10px 14px; font-size: 12px; margin-top: 18px; }
    @media print { body { margin: 10mm; } }
  </style>
</head>
<body>
  <h1>${esc(project.name)} (${esc(project.code)})</h1>
  <div class="meta">
    ${esc(project.objective)} · Ventana calculada: <strong>${schedule.projectStartDate} → ${schedule.projectEndDate}</strong> (${schedule.totalWorkingDays} ${getDayUnitLabel(project.calendar)}) · Generado: ${new Date().toLocaleDateString('es-ES')}
  </div>

  <div class="kpis">
    <div class="kpi"><span>Progreso real vs planificado</span><strong>${tracking.overallActualPct}% / ${tracking.overallPlannedPct}%</strong></div>
    <div class="kpi"><span>Ruta crítica</span><strong>${schedule.criticalTaskIds.length} tareas</strong></div>
    <div class="kpi"><span>Hitos alcanzados</span><strong>${tracking.milestonesReached} / ${tracking.milestonesTotal}</strong></div>
    <div class="kpi"><span>Alertas de recursos</span><strong>${resources.conflicts.length}</strong></div>
  </div>

  ${schedule.pertSummary.hasPertTasks ? `<p><strong>Duración con medias PERT</strong> ${schedule.pertSummary.criticalMeanDays.toFixed(2)} ${getDayUnitLabel(project.calendar)}.
    ${schedule.pertSummary.simulationSamples ? `Media de red simulada: ${schedule.pertSummary.expectedNetworkDays?.toFixed(2)} d (${schedule.pertSummary.simulationSamples} muestras beta-PERT independientes).` : ''}
    ${schedule.pertSummary.range95Days ? `Intervalo clásico orientativo para un camino fijo (±2σ): ${schedule.pertSummary.range95Days.map((value) => value.toFixed(2)).join('–')} d.` : ''}</p>` : ''}

  <h2>Cronograma Gantt</h2>
  <div class="diagram">${ganttSvg}</div>

  <h2>Red PERT / Precedencias</h2>
  <div class="diagram">${pertSvg}</div>

  <h2>Planificación y holguras CPM</h2>
  <table>
    <thead><tr><th>Cód.</th><th>Tarea</th><th>Responsable</th><th>Inicio</th><th>Fin</th><th>Dur.</th><th>Holgura</th><th>Crítica</th><th>Avance</th></tr></thead>
    <tbody>${taskRows}</tbody>
  </table>

  <h2>Carga de recursos</h2>
  <table>
    <thead><tr><th>Recurso</th><th>Rol</th><th>Horas / Cap.</th><th>Utilización</th><th>Días sobreasignados</th><th>Coste usuario</th></tr></thead>
    <tbody>${resRows}</tbody>
  </table>

  <div class="notice">
    <strong>Aviso metodológico:</strong> Las estimaciones PERT, fechas calculadas y costes orientativos introducidos por el usuario son herramientas de apoyo a la planificación y no constituyen predicciones garantizadas ni contratos vinculantes.
  </div>
</body>
</html>`;
}
