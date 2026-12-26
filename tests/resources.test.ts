import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDemoProjects } from '../engine/demoData.js';
import { analyzeResources } from '../engine/resources.js';
import { scheduleProject } from '../engine/scheduler.js';

describe('resource capacity, overallocation, and user-cost analysis', () => {
  it('detects overallocation on parallel tasks and unavailable-day conflicts without inventing rates', () => {
    const sw = buildDemoProjects()[0]!;
    const sched = scheduleProject(sw);
    const res = analyzeResources(sw, sched);

    // By default all demo resources have userHourlyCost: null -> totalUserCost must be null
    assert.equal(res.totalUserCost, null);
    // Lucía Pardo (sw-r4) has 80% + 60% overlap and Mateo Solís has unavailableDate 2026-11-16
    assert.ok((res.conflicts.length)! > 0);
    assert.equal(res.conflicts.some((c) => c.kind === 'overallocation'), true);
    assert.equal(res.conflicts.some((c) => c.kind === 'unavailable-day'), true);

    // When user sets an hourly cost on one resource, only that cost is computed
    const clone = structuredClone(sw);
    clone.resources[0]!.userHourlyCost = 50;
    const withCost = analyzeResources(clone, sched);
    assert.ok((withCost.totalUserCost)! > 0);
    assert.equal(withCost.summaries[1]!.userEstimatedCost, null);
  });
});
