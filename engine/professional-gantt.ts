import { CalendarIndex } from './professional-calendar.js';
import type { MinuteTiming } from './professional-scheduler.js';
import type { MinuteDependency, ProfessionalPlan } from './professional-types.js';

export interface NonWorkingBand {
  left: number;
  width: number;
  label: string;
}

export interface DependencyArrow {
  id: string;
  path: string;
  type: MinuteDependency['type'];
  predecessorId: string;
  successorId: string;
  lag: number;
  basis: MinuteDependency['basis'];
  critical: boolean;
  selected: boolean;
  highlighted: boolean;
  title: string;
}

/**
 * Computes shaded non-working bands for the visible timeline range (only in hour/day zoom
 * to avoid noisy sub-pixel stripes and keep rendering O(visible ticks)).
 */
export function computeNonWorkingBands(
  plan: ProfessionalPlan,
  zoom: 'hour' | 'day' | 'week' | 'month',
  startMin: number,
  endMin: number,
  xOf: (minute: number) => number,
  timelineWidth: number,
): NonWorkingBand[] {
  if ((zoom !== 'hour' && zoom !== 'day') || endMin <= startMin) return [];
  const calIndex = new CalendarIndex(plan.timeZone, plan.calendars);
  const intervals = calIndex.calendar(plan.calendarId);
  const bands: NonWorkingBand[] = [];
  const startDay = Math.floor(startMin / 1440) - 1;
  const endDay = Math.floor(endMin / 1440) + 1;
  let count = 0;

  for (let day = startDay; day <= endDay && count < 120; day++) {
    const dayStart = Math.max(startMin, day * 1440);
    const dayEnd = Math.min(endMin, (day + 1) * 1440);
    if (dayEnd <= dayStart) continue;
    const working = intervals(day)
      .filter((s) => s.end > dayStart && s.start < dayEnd)
      .sort((a, b) => a.start - b.start);

    let cursor = dayStart;
    for (const seg of working) {
      if (seg.start > cursor) {
        const left = Math.max(0, xOf(cursor));
        const right = Math.min(timelineWidth, xOf(seg.start));
        if (right - left >= 2) {
          bands.push({ left, width: right - left, label: 'No laborable' });
          count++;
        }
      }
      cursor = Math.max(cursor, seg.end);
    }
    if (cursor < dayEnd) {
      const left = Math.max(0, xOf(cursor));
      const right = Math.min(timelineWidth, xOf(dayEnd));
      if (right - left >= 2) {
        bands.push({ left, width: right - left, label: 'No laborable' });
        count++;
      }
    }
  }
  return bands;
}

/**
 * Generates crisp orthogonal elbow SVG paths for dependency links where both endpoints
 * are inside the currently visible virtualized window (keeps 5.000-task scrolls instantaneous).
 */
export function computeVisibleDependencyArrows(
  dependencies: MinuteDependency[],
  visibleIndexById: ReadonlyMap<string, number>,
  timings: ReadonlyMap<string, MinuteTiming>,
  rowHeight: number,
  xOf: (minute: number) => number,
  timelineWidth: number,
  selectedTaskId: string | null,
  selectedEdgeId: string | null,
  taskTitleById: ReadonlyMap<string, string>,
): DependencyArrow[] {
  const arrows: DependencyArrow[] = [];
  for (const edge of dependencies) {
    if (arrows.length >= 250) break;
    const fromRow = visibleIndexById.get(edge.predecessorId);
    const toRow = visibleIndexById.get(edge.successorId);
    if (fromRow === undefined || toRow === undefined) continue;
    const from = timings.get(edge.predecessorId);
    const to = timings.get(edge.successorId);
    if (!from || !to) continue;

    const fromRight = edge.type === 'FS' || edge.type === 'FF';
    const toRight = edge.type === 'FF' || edge.type === 'SF';
    const x1 = xOf(fromRight ? from.end : from.start);
    const x2 = xOf(toRight ? to.end : to.start);
    if ((x1 < -40 && x2 < -40) || (x1 > timelineWidth + 40 && x2 > timelineWidth + 40)) continue;

    const y1 = fromRow * rowHeight + rowHeight / 2;
    const y2 = toRow * rowHeight + rowHeight / 2;
    const pad = 10;
    const dir1 = fromRight ? 1 : -1;
    const dir2 = toRight ? -1 : 1;

    let d: string;
    const exitX = x1 + dir1 * pad;
    const enterX = x2 - dir2 * pad;
    if ((fromRight && !toRight && x2 >= exitX + 4) || (!fromRight && toRight && x2 <= exitX - 4)) {
      const midX = (exitX + x2) / 2;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} H ${midX.toFixed(1)} V ${y2.toFixed(1)} H ${x2.toFixed(1)}`;
    } else if (fromRight === toRight) {
      const railX = fromRight ? Math.max(exitX, x2 + pad) : Math.min(exitX, x2 - pad);
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} H ${railX.toFixed(1)} V ${y2.toFixed(1)} H ${x2.toFixed(1)}`;
    } else {
      const midY = y1 + (y2 >= y1 ? rowHeight / 2 : -rowHeight / 2);
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} H ${exitX.toFixed(1)} V ${midY.toFixed(1)} H ${enterX.toFixed(1)} V ${y2.toFixed(1)} H ${x2.toFixed(1)}`;
    }

    const fromName = taskTitleById.get(edge.predecessorId) ?? edge.predecessorId;
    const toName = taskTitleById.get(edge.successorId) ?? edge.successorId;
    const lagTxt = edge.lag ? ` ${edge.lag > 0 ? '+' : ''}${edge.lag} min (${edge.basis === 'working' ? 'lab.' : 'trans.'})` : '';
    arrows.push({
      id: edge.id,
      path: d,
      type: edge.type,
      predecessorId: edge.predecessorId,
      successorId: edge.successorId,
      lag: edge.lag,
      basis: edge.basis,
      critical: Boolean(from.critical && to.critical && (from.drivingEdges?.has(edge.id) ?? true)),
      selected: selectedEdgeId === edge.id,
      highlighted: selectedTaskId === edge.predecessorId || selectedTaskId === edge.successorId,
      title: `${fromName} → ${toName} · ${edge.type}${lagTxt}`,
    });
  }
  return arrows;
}

/** Counts incoming/outgoing dependencies per visible row whose opposite endpoint lies outside the virtualized window. */
export function computeOffWindowLinkCounts(
  dependencies: MinuteDependency[],
  visibleIndexById: ReadonlyMap<string, number>,
): Map<string, { pred: number; succ: number }> {
  const counts = new Map<string, { pred: number; succ: number }>();
  for (const edge of dependencies) {
    const predVis = visibleIndexById.has(edge.predecessorId);
    const succVis = visibleIndexById.has(edge.successorId);
    if (predVis === succVis) continue;
    if (succVis) {
      const entry = counts.get(edge.successorId) ?? { pred: 0, succ: 0 };
      entry.pred++;
      counts.set(edge.successorId, entry);
    } else {
      const entry = counts.get(edge.predecessorId) ?? { pred: 0, succ: 0 };
      entry.succ++;
      counts.set(edge.predecessorId, entry);
    }
  }
  return counts;
}
