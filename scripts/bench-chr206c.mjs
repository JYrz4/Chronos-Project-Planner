#!/usr/bin/env node
// CHR-206-C benchmark: global shared capacity analytics + global leveling + independent verification
// across 2, 5, and 20 projects sharing a common pool.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createMinuteProject } from '../dist-server/engine/professional-conversion.js';
import { emptyMinuteTask } from '../dist-server/engine/professional-types.js';
import { computeSharedPoolAnalytics } from '../dist-server/engine/pool-capacity.js';
import { analyticsLinksFor, buildAnalyticsProjects, buildEffectiveProjects } from '../dist-server/engine/pool-projection.js';
import { levelGlobalSharedResources } from '../dist-server/engine/pool-leveling.js';
import { scheduleMultiProject } from '../dist-server/engine/portfolio-scheduler.js';

const outFile = process.argv[2] ?? '';
const START = Date.UTC(2026, 0, 5, 8, 0, 0) / 60_000;
const cal8 = {
  id: 'cal8',
  name: 'Jornada 8h',
  week: [[], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], [{ start: 480, end: 960 }], []],
  exceptions: [],
};

const rows = [];
for (const projectCount of [2, 5, 20]) {
  const pool = {
    id: 'pool-1', portfolioId: 'pf-1', name: 'Pool Común', description: '',
    timeZone: 'UTC', calendarId: 'cal8', calendars: [cal8], archived: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 1,
  };
  const sharedResources = [
    {
      id: 'sr-1', poolId: pool.id, groupId: null, name: 'Especialista 1', code: 'S1',
      kind: 'person', calendarId: 'cal8', capacityPct: 100, availability: [], rate: 60,
      rateTable: [], rateBasis: 'hour', costPerUnit: null, currency: 'EUR', unit: '',
      status: 'active', active: true, notes: '',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 1,
    },
    {
      id: 'sr-2', poolId: pool.id, groupId: null, name: 'Especialista 2', code: 'S2',
      kind: 'person', calendarId: 'cal8', capacityPct: 100, availability: [], rate: 55,
      rateTable: [], rateBasis: 'hour', costPerUnit: null, currency: 'EUR', unit: '',
      status: 'active', active: true, notes: '',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 1,
    },
  ];
  const projects = [];
  const links = [];
  const priorityContexts = {};
  for (let i = 0; i < projectCount; i++) {
    const pid = `p-${i}`;
    const base = createMinuteProject(`Proyecto ${i}`, '2026-01-05T08:00', 'UTC');
    const sr = sharedResources[i % 2];
    const tasks = Array.from({ length: 8 }, (_, k) => ({
      ...emptyMinuteTask(`${pid}-t${k}`, `T${k}`, 120),
      priority: 100 - i * 2,
      assignments: k % 2 === 0 ? [{ resourceId: `lr-${i}`, amount: 100 }] : [],
    }));
    const deps = Array.from({ length: 7 }, (_, k) => ({
      id: `${pid}-d${k}`, predecessorId: `${pid}-t${k}`, successorId: `${pid}-t${k + 1}`, type: 'FS', lag: 0, basis: 'working',
    }));
    projects.push({
      projectId: pid, revision: 1, lineage: `lin-${i}`,
      project: {
        ...base, id: pid, modelVersion: 3,
        professionalPlan: {
          ...base.professionalPlan, engine: 'working-minutes/v1', start: START, calendarId: 'cal8', calendars: [cal8],
          resources: [{ id: `lr-${i}`, name: sr.name, kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] }],
          tasks, dependencies: deps,
        },
      },
    });
    links.push({
      id: `lnk-${i}`, projectId: pid, projectLineage: `lin-${i}`, localResourceId: `lr-${i}`,
      localLabel: sr.name, poolId: pool.id, sharedResourceId: sr.id, status: 'valid',
      statusReason: null, notes: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', revision: 1,
    });
    priorityContexts[pid] = { projectId: pid, portfolioPriority: 100, programPriority: 0, levelingPriority: 1000 - i * 10, organizationalPriority: 1000 - i * 10 };
  }

  const t0 = performance.now();
  const effective = buildEffectiveProjects(projects, [pool], sharedResources, links);
  const sched = scheduleMultiProject(effective.projects, [], { strictLinks: false });
  const analytics = computeSharedPoolAnalytics({
    projects: buildAnalyticsProjects(effective.projects, sched),
    pools: [pool], resources: sharedResources, groups: [], links: analyticsLinksFor(links), scale: 'day',
  });
  const analyticsMs = +(performance.now() - t0).toFixed(2);

  const t1 = performance.now();
  const leveled = levelGlobalSharedResources({
    projects, externalLinks: [], pools: [pool], sharedResources, poolGroups: [], resourceLinks: links,
    priorityContexts,
    policy: { evaluateAlternatives: false, allowSplits: false, maxRounds: 8, timeBudgetMs: 10000 },
  });
  const levelingMs = +(performance.now() - t1).toFixed(2);
  assert.notEqual(leveled.status, 'technical-limit', `unexpected technical-limit at ${projectCount}: ${leveled.blockingReasons?.join('; ')}`);

  rows.push({
    projects: projectCount,
    tasks: projectCount * 8,
    analyticsMs,
    excessBeforeUnitMinutes: analytics.totals.excessUnitMinutes,
    levelingMs,
    levelingStatus: leveled.status,
    excessAfterUnitMinutes: leveled.after?.sharedExcessUnitMinutes ?? leveled.before.sharedExcessUnitMinutes,
    decisions: leveled.decisions.length,
    rssMiB: +(process.memoryUsage().rss / (1024 * 1024)).toFixed(1),
  });
}

const report = { capturedAt: new Date().toISOString(), nodeVersion: process.version, rows };
if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
