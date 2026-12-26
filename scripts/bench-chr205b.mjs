import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { generateLevelingProposal } from '../dist-server/engine/professional-leveling.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask, engineForPlan, MINUTES_PER_DAY } from '../dist-server/engine/professional-types.js';

const outPath = process.argv[2];
const DAY_0 = Date.UTC(2026, 0, 5, 8, 0) / 60000;
const workdayOffset = (index) => {
  let d = 0;
  let seen = 0;
  while (seen < index) {
    d++;
    const dow = (new Date((DAY_0 + d * MINUTES_PER_DAY) * 60000)).getUTCDay();
    if (dow !== 0 && dow !== 6) seen++;
  }
  return d;
};
const atWorkday = (workday, h) => DAY_0 + workdayOffset(workday) * MINUTES_PER_DAY + (h - 8) * 60;

function makePlan({ tasks, resources, backward, withContours, withBlockers, withRecurrences = false }) {
  const proj = createMinuteProject(`bench-205b-${tasks}`, '2026-01-05T08:00', 'UTC');
  const plan = proj.professionalPlan;
  plan.backward = backward ? { finishBy: atWorkday(Math.ceil(tasks / Math.max(1, resources)) + 40, 16), useStart: false } : undefined;
  plan.resources = Array.from({ length: resources }, (_, i) => ({
    id: `r${i}`,
    name: `R${i}`,
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    rate: 40,
    unit: '',
    availability: [],
  }));
  const contours = [{ kind: 'front-loaded', normalized: true }, { kind: 'bell', normalized: true }, { kind: 'ramp-up', normalized: true }];
  plan.tasks = Array.from({ length: tasks }, (_, i) => {
    const resId = `r${i % resources}`;
    const isBlocker = withBlockers && i < resources * 2;
    const t = emptyMinuteTask(`t${i}`, `Tarea ${i}`, isBlocker ? 60 : 240);
    t.priority = isBlocker ? 100 : 50;
    if (isBlocker) {
      const slot = Math.floor(i / resources);
      t.manual = { start: atWorkday(slot, 10), end: atWorkday(slot, 11) };
    }
    const asg = { resourceId: resId, amount: 100 };
    if (withContours && !isBlocker && i % 3 === 0) {
      asg.contour = contours[i % contours.length];
    }
    t.assignments = [asg];
    if (withRecurrences && !isBlocker && i % 50 === 1) {
      t.cuts = [{ id: `mc_${i}`, after: 60, gap: { basis: 'working', minutes: 60 } }];
    }
    return t;
  });
  plan.engine = engineForPlan(plan);
  return plan;
}

const scenarios = [
  { label: '1000-fwd-nosplit-flat', tasks: 1000, resources: 10, backward: false, withContours: false, withBlockers: true, policy: { direction: 'forward', allowSplits: false } },
  { label: '1000-fwd-split2-flat', tasks: 1000, resources: 10, backward: false, withContours: false, withBlockers: true, policy: { direction: 'forward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 } },
  { label: '1000-fwd-split4-contour', tasks: 1000, resources: 10, backward: false, withContours: true, withBlockers: true, policy: { direction: 'forward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 4, minSegmentMinutes: 60, minGapMinutes: 15 } },
  { label: '1000-fwd-split2-recurrence', tasks: 1000, resources: 10, backward: false, withContours: true, withBlockers: true, withRecurrences: true, policy: { direction: 'forward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 } },
  { label: '1000-bwd-split2-contour', tasks: 1000, resources: 10, backward: true, withContours: true, withBlockers: true, policy: { direction: 'backward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 } },
  { label: '5000-fwd-nosplit-contour', tasks: 5000, resources: 20, backward: false, withContours: true, withBlockers: true, policy: { direction: 'forward', allowSplits: false } },
  { label: '5000-fwd-split2-contour', tasks: 5000, resources: 20, backward: false, withContours: true, withBlockers: true, policy: { direction: 'forward', allowSplits: true, splitVsDelay: 'split-first', maxSplitsPerTask: 2, minSegmentMinutes: 60, minGapMinutes: 15 } },
];

const rows = [];
for (const sc of scenarios) {
  const plan = makePlan(sc);
  const t0 = performance.now();
  const prop = generateLevelingProposal(plan, { ...sc.policy, timeBudgetMs: 2500 });
  const totalMs = +(performance.now() - t0).toFixed(2);
  rows.push({
    label: sc.label,
    tasks: sc.tasks,
    resources: sc.resources,
    engine: prop.plan.engine,
    status: prop.status,
    excessBefore: prop.metricsBefore.excessMinutes,
    excessAfter: prop.metricsAfter.excessMinutes,
    newSplitsCount: prop.metricsAfter.newSplitsCount,
    movedTasks: prop.changes.length,
    invariantsIntact: prop.verification.invariantsIntact,
    verified: prop.verification.feasible,
    timings: prop.timings,
    wallMs: totalMs,
    rssMiB: +(process.memoryUsage().rss / 1048576).toFixed(1),
  });
}

const report = { capturedAt: new Date().toISOString(), nodeVersion: process.version, rows };
if (outPath) fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
