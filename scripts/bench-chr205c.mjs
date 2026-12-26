import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { compareLevelingAlternatives } from '../dist-server/engine/professional-leveling.js';
import { scheduleProfessional } from '../dist-server/engine/professional-scheduler.js';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask, engineForPlan, MINUTES_PER_DAY } from '../dist-server/engine/professional-types.js';
import {
  computeAllGroupAggregations,
  computeResourceHistogram,
  detectAvailabilityIssues,
} from '../dist-server/engine/resource-analytics.js';
import { flattenRbsTree } from '../dist-server/engine/resource-rbs.js';

const outPath = process.argv[2] ?? 'docs/bench-chr205c.json';
const DAY_0 = Date.UTC(2026, 0, 5, 8, 0) / 60000;
const workdayOffset = (index) => {
  let d = 0;
  let seen = 0;
  while (seen < index) {
    d++;
    const dow = new Date((DAY_0 + d * MINUTES_PER_DAY) * 60000).getUTCDay();
    if (dow !== 0 && dow !== 6) seen++;
  }
  return d;
};
const atWorkday = (workday, h) => DAY_0 + workdayOffset(workday) * MINUTES_PER_DAY + (h - 8) * 60;

function makePlan({ tasks, resources, groups = 12 }) {
  const proj = createMinuteProject(`bench-205c-${tasks}`, '2026-01-05T08:00', 'UTC');
  const plan = proj.professionalPlan;
  plan.resourceGroups = [];
  for (let g = 0; g < groups; g++) {
    plan.resourceGroups.push({
      id: `g${g}`,
      name: `Grupo ${g}`,
      parentId: g < 3 ? null : `g${g % 3}`,
      order: g,
    });
  }
  plan.resources = Array.from({ length: resources }, (_, i) => ({
    id: `r${i}`,
    name: `R${i}`,
    code: `RES-${String(i).padStart(3, '0')}`,
    kind: 'person',
    calendarId: null,
    capacityPct: 100,
    rate: 45,
    unit: 'h',
    availability: i % 10 === 0 ? [{ start: atWorkday(2, 8), end: atWorkday(2, 12), capacityPct: 50 }] : [],
    groupId: `g${i % groups}`,
    scope: 'local',
    projectId: proj.id,
  }));
  const contours = [
    { kind: 'front-loaded', normalized: true },
    { kind: 'bell', normalized: true },
    { kind: 'ramp-up', normalized: true },
  ];
  plan.tasks = Array.from({ length: tasks }, (_, i) => {
    const resId = `r${i % resources}`;
    const isBlocker = i < resources * 2;
    const t = emptyMinuteTask(`t${i}`, `Tarea ${i}`, isBlocker ? 60 : 240);
    t.priority = isBlocker ? 100 : 50;
    if (isBlocker) {
      const slot = Math.floor(i / resources);
      t.manual = { start: atWorkday(slot, 10), end: atWorkday(slot, 11) };
    }
    const asg = { resourceId: resId, amount: 100 };
    if (!isBlocker && i % 3 === 0) asg.contour = contours[i % contours.length];
    t.assignments = [asg];
    return t;
  });
  plan.engine = engineForPlan(plan);
  return plan;
}

const results = [];
for (const cfg of [
  { label: '1k-tasks-40-resources', tasks: 1000, resources: 40, groups: 10 },
  { label: '5k-tasks-120-resources', tasks: 5000, resources: 120, groups: 15 },
]) {
  const plan = makePlan(cfg);
  const t0 = performance.now();
  const sched = scheduleProfessional(plan);
  const scheduleMs = +(performance.now() - t0).toFixed(2);

  const t1 = performance.now();
  const rbsRows = flattenRbsTree(plan);
  const availIssues = detectAvailabilityIssues(plan.resources);
  const flattenMs = +(performance.now() - t1).toFixed(2);

  const t2 = performance.now();
  const oneHist = computeResourceHistogram(plan, sched, 'r0', { scale: 'day' });
  const oneHistMs = +(performance.now() - t2).toFixed(2);

  const t3 = performance.now();
  const allAggs = computeAllGroupAggregations(plan, sched, { scale: 'week' });
  const allAggMs = +(performance.now() - t3).toFixed(2);

  const t4 = performance.now();
  const cmp = compareLevelingAlternatives(plan, { timeBudgetMs: 1200, maxSplitsPerTask: 2 });
  const compareMs = +(performance.now() - t4).toFixed(2);

  results.push({
    ...cfg,
    scheduleMs,
    rbsRowCount: rbsRows.length,
    availIssueCount: availIssues.length,
    flattenMs,
    oneResourceHistMs: oneHistMs,
    oneResourceBuckets: oneHist?.buckets.length ?? 0,
    oneResourceConflicts: oneHist?.conflicts.length ?? 0,
    allRbsAggMs: allAggMs,
    rbsGroupsAggregated: allAggs.length,
    compareMs,
    recommendedKey: cmp.recommendedKey,
    summary: cmp.summary,
    alternatives: cmp.alternatives.map((a) => ({
      key: a.key,
      paretoOptimal: a.paretoOptimal,
      dominatedBy: a.dominatedBy,
      excessMinutes: a.proposal.metricsAfter.excessMinutes,
      finish: a.proposal.metricsAfter.finish,
      newSplitsCount: a.proposal.metricsAfter.newSplitsCount,
      movedTasksCount: a.proposal.metricsAfter.movedTasksCount,
      elapsedMs: a.proposal.elapsedMs,
    })),
  });
}

const payload = { generatedAt: new Date().toISOString(), results };
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
console.log(JSON.stringify(payload, null, 2));
