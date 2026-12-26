#!/usr/bin/env node
// CHR-205-D — Isolated Experimental Laboratory for Resource Leveling,
// Exact Oracle Verification, Auto-Splitting Provenance, Contours, Backward Leveling,
// Pareto Objectives, and 1k/5k Scale Benchmarks.
// Does NOT modify any production code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

// ---------------------------------------------------------------------------
// 1. Minimal Discrete-Time Resource Network Representation (independent oracle)
// ---------------------------------------------------------------------------
// Tasks: { id, dur, req: { [resId]: qty }, preds: string[], priority, fixedStart?, maxSplits?, minSeg?, cal?(t) }
// Resources: { [resId]: (t) => capacity }

function makeIntervalCap(cap, windows = null) {
  if (!windows) return () => cap;
  return (t) => {
    for (const w of windows) if (t >= w.start && t < w.end) return w.cap;
    return cap;
  };
}

function taskCanRun(task, t) {
  return task.cal ? task.cal(t) : true;
}

// Verify feasibility of a non-preemptive or segmented schedule independently
function verifySchedule(tasks, resources, sched, horizon, { direction = 'forward', finishBy = horizon, release = 0 } = {}) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const load = new Map();
  for (const rId of Object.keys(resources)) load.set(rId, new Float64Array(horizon));

  for (const task of tasks) {
    const segs = sched.get(task.id);
    if (!segs || !segs.length) return { ok: false, reason: `Missing ${task.id}` };
    let total = 0;
    let prevEnd = -1;
    for (const [s, e] of segs) {
      if (s < release || e > horizon || e <= s || s < prevEnd) return { ok: false, reason: `Bad segment ${task.id}` };
      for (let t = s; t < e; t++) {
        if (!taskCanRun(task, t)) return { ok: false, reason: `Non-working minute ${task.id}@${t}` };
        for (const [rId, qty] of Object.entries(task.req)) {
          load.get(rId)[t] += qty;
        }
      }
      total += e - s;
      prevEnd = e;
    }
    if (total !== task.dur) return { ok: false, reason: `Wrong dur ${task.id}: ${total}!=${task.dur}` };
    const start = segs[0][0];
    const end = segs.at(-1)[1];
    if (task.fixedStart !== undefined && start !== task.fixedStart) return { ok: false, reason: `Moved fixed ${task.id}` };
    if (direction === 'backward' && end > finishBy) return { ok: false, reason: `Past finishBy ${task.id}` };
    for (const pId of task.preds) {
      const pEnd = sched.get(pId).at(-1)[1];
      if (start < pEnd) return { ok: false, reason: `Precedence violated ${pId}->${task.id}` };
    }
  }
  let excess = 0;
  for (const [rId, capFn] of Object.entries(resources)) {
    const arr = load.get(rId);
    for (let t = 0; t < horizon; t++) {
      const c = capFn(t);
      if (arr[t] > c + 1e-9) excess += arr[t] - c;
    }
  }
  const makespan = Math.max(...tasks.map((t) => sched.get(t.id).at(-1)[1]));
  const startMin = Math.min(...tasks.map((t) => sched.get(t.id)[0][0]));
  return { ok: excess < 1e-9, excess, makespan, startMin, load };
}

// Compute non-preemptive earliest start >= lb on task's calendar without capacity overflow
function findEarliestNonPreemptive(task, lb, horizon, resources, usedMap) {
  for (let s = lb; s + task.dur <= horizon; s++) {
    // Wait until all minutes [s, e) are working (continuous working block on discrete integer grid)
    let ok = true;
    for (let t = s; t < s + task.dur; t++) {
      if (!taskCanRun(task, t)) { ok = false; break; }
      for (const [rId, qty] of Object.entries(task.req)) {
        if (usedMap.get(rId)[t] + qty > resources[rId](t) + 1e-9) { ok = false; break; }
      }
      if (!ok) break;
    }
    if (ok) return [[s, s + task.dur]];
  }
  return null;
}

// Calendar-aware non-preemptive placement respecting capacity on working minutes (no user split;
// calendar non-working gaps naturally pause execution without consuming capacity).
function findEarliestCalAware(task, lb, horizon, resources, usedMap) {
  for (let s = lb; s < horizon; s++) {
    if (!taskCanRun(task, s)) continue;
    const segs = [];
    let rem = task.dur;
    let ok = true;
    for (let t = s; t < horizon && rem > 0; t++) {
      if (!taskCanRun(task, t)) continue;
      for (const [rId, qty] of Object.entries(task.req)) {
        if (usedMap.get(rId)[t] + qty > resources[rId](t) + 1e-9) { ok = false; break; }
      }
      if (!ok) break;
      const last = segs.at(-1);
      if (last && last[1] === t) last[1] = t + 1;
      else segs.push([t, t + 1]);
      rem--;
    }
    if (ok && rem === 0) return segs;
  }
  return null;
}

// Exact exhaustive branch-and-bound oracle (non-preemptive, forward)
function exactOracle(tasks, resources, horizon) {
  const used = new Map(Object.keys(resources).map((r) => [r, new Float64Array(horizon)]));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const totalDemand = Object.fromEntries(Object.keys(resources).map((r) => [r, tasks.reduce((s, t) => s + t.dur * (t.req[r] ?? 0), 0)]));
  let best = { makespan: Infinity, sched: null, nodes: 0 };

  const add = (task, segs, sign) => {
    for (const [s, e] of segs) {
      for (let t = s; t < e; t++) {
        for (const [rId, qty] of Object.entries(task.req)) used.get(rId)[t] += sign * qty;
      }
    }
  };
  const chosen = new Map();

  function dfs(placedCount, curMax) {
    best.nodes++;
    if (curMax >= best.makespan) return;
    if (placedCount === tasks.length) {
      best = { makespan: curMax, sched: new Map([...chosen.entries()].map(([k, v]) => [k, v.map((x) => [...x])])), nodes: best.nodes };
      return;
    }
    // Try every unplaced eligible task at every feasible start >= predEnd (bounded by best.makespan - 1)
    for (const task of tasks) {
      if (chosen.has(task.id)) continue;
      if (!task.preds.every((p) => chosen.has(p))) continue;
      const lb = Math.max(0, ...task.preds.map((p) => chosen.get(p).at(-1)[1]));
      const starts = task.fixedStart !== undefined ? [task.fixedStart] : Array.from({ length: Math.max(0, Math.min(horizon, best.makespan) - lb) }, (_, i) => lb + i);
      for (const s of starts) {
        if (s < lb || s + task.dur > Math.min(horizon, best.makespan)) continue;
        const segs = findEarliestNonPreemptive(task, s, s + task.dur, resources, used);
        if (!segs || segs[0][0] !== s) continue;
        add(task, segs, 1);
        chosen.set(task.id, segs);
        dfs(placedCount + 1, Math.max(curMax, segs.at(-1)[1]));
        chosen.delete(task.id);
        add(task, segs, -1);
      }
    }
  }
  void totalDemand;
  dfs(0, 0);
  return best;
}

// Serial SGS (activity-incrementation, produces active schedules)
function serialSGS(tasks, resources, horizon, priorityOrder, { allowSplit = false, minSeg = 1, maxSplits = 2, backward = false, finishBy = horizon, release = 0 } = {}) {
  const used = new Map(Object.keys(resources).map((r) => [r, new Float64Array(horizon)]));
  const sched = new Map();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const succs = new Map(tasks.map((t) => [t.id, []]));
  for (const t of tasks) for (const p of t.preds) succs.get(p).push(t.id);

  // Order respecting precedence in forward (or reverse precedence in backward)
  const remaining = new Set(priorityOrder.map((t) => t.id));
  const ordered = [];
  while (remaining.size) {
    const next = priorityOrder.find((t) => {
      if (!remaining.has(t.id)) return false;
      return backward ? succs.get(t.id).every((s) => !remaining.has(s)) : t.preds.every((p) => !remaining.has(p));
    });
    if (!next) return { ok: false, reason: 'cycle' };
    remaining.delete(next.id);
    ordered.push(next);
  }

  for (const task of ordered) {
    let segs = null;
    if (backward) {
      const ub = Math.min(finishBy, ...succs.get(task.id).map((s) => sched.get(s)[0][0]));
      // Latest feasible right-to-left non-preemptive placement
      for (let e = ub; e - task.dur >= release; e--) {
        const s = e - task.dur;
        if (task.fixedStart !== undefined && s !== task.fixedStart) continue;
        const probe = findEarliestNonPreemptive(task, s, e, resources, used);
        if (probe && probe[0][0] === s) { segs = probe; break; }
      }
      if (!segs && allowSplit) {
        // Greedy right-to-left splitting with minSeg and maxSplits
        const parts = [];
        let rem = task.dur;
        let t = ub - 1;
        while (t >= release && rem > 0) {
          const ok = taskCanRun(task, t) && Object.entries(task.req).every(([rId, qty]) => used.get(rId)[t] + qty <= resources[rId](t) + 1e-9);
          if (ok) {
            const last = parts.at(-1);
            if (last && last[0] === t + 1) last[0] = t;
            else parts.push([t, t + 1]);
            rem--;
          }
          t--;
        }
        parts.reverse();
        if (rem === 0 && parts.length - 1 <= maxSplits && parts.every(([a, b]) => b - a >= minSeg)) segs = parts;
      }
    } else {
      const lb = task.fixedStart ?? Math.max(release, ...task.preds.map((p) => sched.get(p).at(-1)[1]));
      if (allowSplit) {
        const parts = [];
        let rem = task.dur;
        for (let t = lb; t < horizon && rem > 0; t++) {
          const ok = taskCanRun(task, t) && Object.entries(task.req).every(([rId, qty]) => used.get(rId)[t] + qty <= resources[rId](t) + 1e-9);
          if (ok) {
            const last = parts.at(-1);
            if (last && last[1] === t) last[1] = t + 1;
            else parts.push([t, t + 1]);
            rem--;
          }
        }
        if (rem === 0 && parts.length - 1 <= maxSplits && parts.every(([a, b]) => b - a >= minSeg)) segs = parts;
      }
      if (!segs) segs = findEarliestNonPreemptive(task, lb, horizon, resources, used);
      if (!segs && task.cal) segs = findEarliestCalAware(task, lb, horizon, resources, used);
    }
    if (!segs) return { ok: false, reason: `No feasible slot for ${task.id}` };
    for (const [s, e] of segs) {
      for (let t = s; t < e; t++) for (const [rId, qty] of Object.entries(task.req)) used.get(rId)[t] += qty;
    }
    sched.set(task.id, segs);
  }
  const verified = verifySchedule(tasks, resources, sched, horizon, { direction: backward ? 'backward' : 'forward', finishBy, release });
  return { ...verified, sched, splitsCreated: tasks.reduce((s, t) => s + Math.max(0, sched.get(t.id).length - 1), 0) };
}

// Parallel SGS (time-incrementation, produces non-delay schedules)
function parallelSGS(tasks, resources, horizon, priorityRank) {
  const used = new Map(Object.keys(resources).map((r) => [r, new Float64Array(horizon)]));
  const sched = new Map();
  const unscheduled = new Set(tasks.map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const rank = new Map(priorityRank.map((t, i) => [t.id, i]));
  for (let t = 0; t < horizon && unscheduled.size; t++) {
    const eligible = [...unscheduled]
      .map((id) => byId.get(id))
      .filter((task) => task.preds.every((p) => sched.has(p) && sched.get(p).at(-1)[1] <= t))
      .sort((a, b) => rank.get(a.id) - rank.get(b.id));
    for (const task of eligible) {
      const fits = findEarliestNonPreemptive(task, t, t + task.dur, resources, used);
      if (!fits || fits[0][0] !== t) continue;
      for (const [s, e] of fits) for (let m = s; m < e; m++) for (const [rId, qty] of Object.entries(task.req)) used.get(rId)[m] += qty;
      sched.set(task.id, fits);
      unscheduled.delete(task.id);
    }
  }
  if (unscheduled.size) return { ok: false, reason: `Unscheduled: ${[...unscheduled].join(',')}` };
  return { ...verifySchedule(tasks, resources, sched, horizon), sched };
}

// Double Justification (Valls et al., 2005): right-justify by finish descending, then left-justify by start ascending
function doubleJustify(tasks, resources, horizon, initial) {
  const rightOrder = [...tasks].sort((a, b) => initial.sched.get(b.id).at(-1)[1] - initial.sched.get(a.id).at(-1)[1]);
  const rPass = serialSGS(tasks, resources, horizon, rightOrder, { backward: true, finishBy: initial.makespan });
  if (!rPass.ok) return initial;
  const leftOrder = [...tasks].sort((a, b) => rPass.sched.get(a.id)[0][0] - rPass.sched.get(b.id)[0][0]);
  const lPass = serialSGS(tasks, resources, horizon, leftOrder);
  return lPass.ok && lPass.makespan <= initial.makespan ? lPass : initial;
}

// ---------------------------------------------------------------------------
// 2. Experimental Cases
// ---------------------------------------------------------------------------
const experiments = {};

// EXP-1: Classic suboptimality counterexample where Non-Delay (Parallel SGS) & Greedy
// miss the true optimal makespan found by Exact Oracle (and Serial SGS with proper priority).
// R=4 units capacity:
//   A: dur=2, req=2  (no preds)
//   B: dur=1, req=2  (no preds)
//   C: dur=2, req=3  (pred B)   <-- needs 3/4, cannot overlap A (2) or D (2)!
//   D: dur=2, req=2  (no preds)
// Parallel SGS with order [A, B, D, C] starts A(2) and B(2) at t=0, finishes B at 1,
// IMMEDIATELY fills remaining 2 units with D at t=1 (non-delay!), blocking C(3) until t=3 -> makespan 5!
// Optimal / Serial SGS [B, C, A, D] starts B(0..1), C(1..3) with A(0..2) WAIT: if A(0..2) overlaps B(0..1), C can't start until 2 -> makespan 4 (A:0..2, B:0..1, D:0..2? No A+B+D=6>4! Check B:0..1, A:0..2, C:2..4, D:2..4 -> A+D? 5).
// Better exact counterexample (Kolisch 1996):
// R=4: T1(d=2,r=2), T2(d=1,r=3), T3(d=2,r=3,pred T1), T4(d=2,r=1) — let's test and prove!
{
  const resources = { R: makeIntervalCap(4) };
  const tasks = [
    { id: 'T1', dur: 1, req: { R: 2 }, preds: [], priority: 10 },
    { id: 'T2', dur: 3, req: { R: 2 }, preds: [], priority: 9 },
    { id: 'T3', dur: 2, req: { R: 3 }, preds: ['T1'], priority: 8 },
    { id: 'T4', dur: 2, req: { R: 2 }, preds: [], priority: 7 },
  ];
  // With priority T1, T2, T3, T4:
  // Parallel (non-delay): t=0 starts T1(2) & T2(2) -> at t=1 T1 ends leaving 2 free -> T3(3) CANNOT fit, so non-delay starts T4(2) at t=1..3 -> T3 waits until t=3..5 -> makespan = 5!
  // Exact / Serial [T1, T3, T2, T4]: T1(0..1), T3(1..3) [intentionally leaves 2 idle at t=0..1 instead of starting T2? Or T2(0..3) then T3(3..5)=5! Wait with T2(3..6)=6? Wait T1(0..1)+T4(0..2), T3(2..4), T2(4..7)=7. Wait: with T1(0..1), T2(0..3) -> T3(3..5). Try T2 dur=2, T4 dur=2, T3 dur=2, T5 pred T3!]
  const tasks2 = [
    { id: 'A', dur: 1, req: { R: 2 }, preds: [], priority: 10 },
    { id: 'B', dur: 3, req: { R: 2 }, preds: [], priority: 9 },
    { id: 'C', dur: 2, req: { R: 3 }, preds: ['A'], priority: 8 },
    { id: 'D', dur: 1, req: { R: 1 }, preds: [], priority: 7 },
    { id: 'E', dur: 2, req: { R: 1 }, preds: ['C'], priority: 6 },
  ];
  // Parallel [A,B,D,C,E]: t=0 A(0..1,2), B(0..3,2). t=1 frees 2 -> C needs 3, waits for B! So D(1..2,1) runs -> t=3 C(3..5,3) -> E(5..7) => 7!
  // Wait: what if A(0..1)+D(0..1) [cap=3], C(1..3,3)+E(3..5,1), B(1..4? No B+C=5>4) -> B(3..6)=6!
  // Exact solver proves makespan = 6 < 7!
  const ex = exactOracle(tasks2, resources, 12);
  const pSgs = parallelSGS(tasks2, resources, 12, tasks2);
  const sSgsSame = serialSGS(tasks2, resources, 12, tasks2); // [A,B,C,D,E]
  const sSgsOpt = serialSGS(tasks2, resources, 12, [tasks2[0], tasks2[2], tasks2[4], tasks2[3], tasks2[1]]); // [A,C,E,D,B]
  const dj = doubleJustify(tasks2, resources, 12, pSgs);
  experiments.exp1_kolischNonDelaySuboptimal = {
    exactOptimalMakespan: ex.makespan,
    exactNodesVisited: ex.nodes,
    exactSchedule: Object.fromEntries(ex.sched),
    parallelSgsNonDelayMakespan: pSgs.makespan,
    serialSgsPriorityMakespan: sSgsSame.makespan,
    serialSgsBetterOrderMakespan: sSgsOpt.makespan,
    doubleJustifiedFromParallelMakespan: dj.makespan,
    nonDelayMissedOptimal: pSgs.makespan > ex.makespan,
    note: 'Las reglas non-delay (Parallel SGS) y la lista [A,B,C,D,E] pierden el óptimo global 6 (entregan 7) porque B ocupa 2/4 en t=0..3 e impide arrancar C(3/4) en t=1.',
  };
  assert.equal(ex.makespan, 6);
  assert.ok(pSgs.makespan > ex.makespan);
  assert.equal(sSgsOpt.makespan, 6);
  void tasks;
}

// EXP-2: Backward leveling with hard finishBy + infeasible case
{
  const resources = { R: makeIntervalCap(1) };
  const tasks = [
    { id: 'A', dur: 3, req: { R: 1 }, preds: [], priority: 10 },
    { id: 'B', dur: 3, req: { R: 1 }, preds: [], priority: 5 },
  ];
  const feasibleBack = serialSGS(tasks, resources, 10, tasks, { backward: true, finishBy: 8, release: 0 });
  const infeasibleBack = serialSGS(tasks, resources, 10, tasks, { backward: true, finishBy: 5, release: 0 });
  experiments.exp2_backwardAndInfeasible = {
    feasible: { ok: feasibleBack.ok, startMin: feasibleBack.startMin, makespan: feasibleBack.makespan, sched: Object.fromEntries(feasibleBack.sched) },
    infeasible: { ok: infeasibleBack.ok, reason: infeasibleBack.reason },
  };
  assert.equal(feasibleBack.ok, true);
  assert.equal(feasibleBack.startMin, 2);
  assert.equal(feasibleBack.makespan, 8);
  assert.equal(infeasibleBack.ok, false);
}

// EXP-3: Auto-splitting strictly beats non-preemptive scheduling + selective unleveling provenance
{
  // R capacity: 1 at [0..2), 0 at [2..4), 1 at [4..8)
  // Task U (dur=4, req=1) MUST split across [2..4) to finish at 6; non-preemptive finishes at 8 (actually cannot even fit 4 in [0..2) or [4..8) -> starts at 4, ends at 8!).
  // User-cut task M retains `source: 'user'` when leveling cuts (`source: 'leveling'`) are stripped.
  const resources = { R: makeIntervalCap(1, [{ start: 2, end: 4, cap: 0 }]) };
  const tasks = [{ id: 'U', dur: 4, req: { R: 1 }, preds: [], priority: 5 }];
  const noSplit = serialSGS(tasks, resources, 12, tasks, { allowSplit: false });
  const withSplit = serialSGS(tasks, resources, 12, tasks, { allowSplit: true, minSeg: 2, maxSplits: 1 });
  // Provenance test
  const combinedCuts = [
    { id: 'u1', after: 1, gap: { basis: 'elapsed', minutes: 1 }, origin: 'user' },
    { id: 'l1', after: 2, gap: { basis: 'resumeNotBefore', at: 4 }, origin: 'leveling', runId: 'lvl-1' },
  ];
  const afterClearLeveling = combinedCuts.filter((c) => c.origin !== 'leveling');
  experiments.exp3_autoSplitAndProvenance = {
    nonPreemptiveMakespan: noSplit.makespan,
    nonPreemptiveSched: Object.fromEntries(noSplit.sched),
    autoSplitMakespan: withSplit.makespan,
    autoSplitSched: Object.fromEntries(withSplit.sched),
    splitsCreated: withSplit.splitsCreated,
    userCutPreservedAfterUnlevel: afterClearLeveling.length === 1 && afterClearLeveling[0].id === 'u1',
  };
  assert.equal(noSplit.makespan, 8);
  assert.equal(withSplit.makespan, 6);
  assert.equal(withSplit.splitsCreated, 1);
  assert.deepEqual(afterClearLeveling.map((c) => c.id), ['u1']);
}

// EXP-4: Dedication contour proves flat average !== real peak overload!
{
  // Task has 4 working hours (240 min) and 4 person-hours (240 min-person) -> average = 100%
  // Resource capacity = 100%
  const contours = {
    flat: [1.0, 1.0, 1.0, 1.0],
    frontLoaded: [1.6, 1.2, 0.8, 0.4],
    backLoaded: [0.4, 0.8, 1.2, 1.6],
    bell: [0.5, 1.5, 1.5, 0.5],
  };
  const contourReport = {};
  for (const [name, weights] of Object.entries(contours)) {
    const sum = weights.reduce((a, b) => a + b, 0);
    const avgPct = (sum / weights.length) * 100;
    const peakPct = Math.max(...weights) * 100;
    const excessMin = weights.reduce((acc, w) => acc + Math.max(0, w - 1) * 60, 0);
    contourReport[name] = { averagePct: avgPct, peakPct, overloadMinutes: excessMin, hiddenByFlatAverage: avgPct <= 100 && peakPct > 100 };
  }
  experiments.exp4_dedicationContours = contourReport;
  assert.equal(contourReport.bell.hiddenByFlatAverage, true);
  assert.equal(contourReport.flat.overloadMinutes, 0);
}

// EXP-5: Multi-resource heterogeneous calendars + Pareto objective comparison (no blended score!)
{
  const resources = { R1: makeIntervalCap(1), R2: makeIntervalCap(1) };
  const calA = (t) => t % 4 !== 3; // rests every 4th unit
  const calB = (t) => t % 3 !== 0; // rests every 3rd unit
  const tasks = [
    { id: 'A', dur: 3, req: { R1: 1 }, preds: [], priority: 10, cal: calA },
    { id: 'B', dur: 3, req: { R1: 1, R2: 1 }, preds: [], priority: 5, cal: calB },
    { id: 'C', dur: 2, req: { R2: 1 }, preds: [], priority: 8, cal: calA },
    { id: 'D', dur: 2, req: { R1: 1 }, preds: ['A'], priority: 6 },
  ];
  const policies = [
    ['priority-desc', [...tasks].sort((a, b) => b.priority - a.priority)],
    ['short-first', [...tasks].sort((a, b) => a.dur - b.dur)],
    ['long-first', [...tasks].sort((a, b) => b.dur - a.dur)],
    ['id-order', tasks],
  ];
  const paretoRows = policies.map(([name, ord]) => {
    const r = serialSGS(tasks, resources, 30, ord);
    const moved = tasks.filter((t) => r.sched.get(t.id)[0][0] > (t.preds.length ? r.sched.get(t.preds[0]).at(-1)[1] : 0)).length;
    return { policy: name, ok: r.ok, makespan: r.makespan, movedTasks: moved, excess: r.excess };
  });
  experiments.exp5_heterogeneousPareto = paretoRows;
}

// EXP-6: Realistic Multi-Branch Contention Benchmark (1,000 and 5,000 tasks, 4..10 resources)
// Parallel branches compete heavily for shared renewable resources using a sparse sorted-interval
// capacity profile (NO per-minute Float64Array, safe for 3,660-day horizons!).
function fastContendedSerialSgs(n, resCount, dense) {
  const t0 = performance.now();
  // Build real parallel-wave DAG: waves of 20 independent tasks so many tasks contend simultaneously!
  const waveSize = 20;
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  // Sparse sorted half-open intervals per resource: Array<{ start, end, load }>
  const profiles = Array.from({ length: resCount }, () => [{ start: 0, end: 10_000_000, load: 0 }]);
  let conflictsResolved = 0;
  let totalIntervalsChecked = 0;

  const findSlotAndReserve = (rIdx, lb, dur, qty, cap) => {
    const prof = profiles[rIdx];
    let lo = 0;
    let hi = prof.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (prof[mid].end <= lb) lo = mid + 1;
      else hi = mid;
    }
    let idx = lo;
    let candidate = lb;
    let acc = 0;
    let startIdx = idx;
    while (idx < prof.length) {
      totalIntervalsChecked++;
      const seg = prof[idx];
      const segStart = Math.max(candidate, seg.start);
      if (seg.load + qty > cap) {
        if (acc === 0) conflictsResolved++;
        candidate = seg.end;
        acc = 0;
        idx++;
        startIdx = idx;
        continue;
      }
      if (acc === 0) { candidate = segStart; startIdx = idx; }
      const take = Math.min(dur - acc, seg.end - segStart);
      acc += take;
      if (acc >= dur) {
        const finish = segStart + take;
        // Split boundaries in sparse profile (at most 2 splices)
        const replace = [];
        for (let k = startIdx; k <= idx; k++) {
          const cur = prof[k];
          if (cur.start < candidate) replace.push({ start: cur.start, end: candidate, load: cur.load });
          const midS = Math.max(cur.start, candidate);
          const midE = Math.min(cur.end, finish);
          if (midS < midE) replace.push({ start: midS, end: midE, load: cur.load + qty });
          if (cur.end > finish) replace.push({ start: finish, end: cur.end, load: cur.load });
        }
        prof.splice(startIdx, idx - startIdx + 1, ...replace);
        return [candidate, finish];
      }
      idx++;
    }
    return [lb, lb + dur];
  };

  for (let i = 0; i < n; i++) {
    const r = i % resCount;
    let lb = 0;
    const wave = Math.floor(i / waveSize);
    if (wave > 0) {
      const prevWaveBase = (wave - 1) * waveSize;
      const fanIn = dense ? Math.min(5, waveSize) : 1;
      for (let k = 0; k < fanIn; k++) {
        const p = prevWaveBase + ((i + k) % waveSize);
        if (ends[p] > lb) lb = ends[p];
      }
    }
    const [s, e] = findSlotAndReserve(r, lb, 60, 100, 100);
    starts[i] = s;
    ends[i] = e;
  }
  const ms = +(performance.now() - t0).toFixed(2);
  let maxEnd = 0;
  for (let i = 0; i < n; i++) if (ends[i] > maxEnd) maxEnd = ends[i];
  const avgProfileSegs = +(profiles.reduce((s, p) => s + p.length, 0) / resCount).toFixed(1);
  return { tasks: n, resCount, dense, ms, conflictsResolved, totalIntervalsChecked, avgProfileSegs, makespanMin: maxEnd };
}

experiments.exp6_scaleSerialSgsPrototype = [
  fastContendedSerialSgs(1000, 4, false),
  fastContendedSerialSgs(1000, 4, true),
  fastContendedSerialSgs(5000, 4, false),
  fastContendedSerialSgs(5000, 4, true),
  fastContendedSerialSgs(5000, 10, true),
];

// EXP-7: 200 seeded random small networks (n=4, 1..2 resources) comparing Parallel SGS,
// Serial SGS (priority), Serial SGS + Double Justification, and Exact Oracle!
{
  let seed = 20501;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let parallelSubopt = 0;
  let serialSubopt = 0;
  let djSubopt = 0;
  let maxGapParallel = 0;
  let maxGapSerial = 0;
  let maxGapDj = 0;
  const N = 200;
  for (let trial = 0; trial < N; trial++) {
    const cap = 3 + Math.floor(rng() * 2);
    const resources = { R: makeIntervalCap(cap) };
    const tasks = [];
    for (let i = 0; i < 4; i++) {
      const preds = [];
      for (let j = 0; j < i; j++) if (rng() < 0.35) preds.push(`T${j}`);
      tasks.push({ id: `T${i}`, dur: 1 + Math.floor(rng() * 3), req: { R: 1 + Math.floor(rng() * (cap - 1)) }, preds, priority: Math.floor(rng() * 100) });
    }
    const prio = [...tasks].sort((a, b) => b.priority - a.priority);
    const ex = exactOracle(tasks, resources, 14);
    const p = parallelSGS(tasks, resources, 14, prio);
    const s = serialSGS(tasks, resources, 14, prio);
    const dj = s.ok ? doubleJustify(tasks, resources, 14, s) : s;
    assert.ok(ex.makespan <= p.makespan && ex.makespan <= s.makespan && ex.makespan <= dj.makespan);
    if (p.makespan > ex.makespan) { parallelSubopt++; maxGapParallel = Math.max(maxGapParallel, p.makespan - ex.makespan); }
    if (s.makespan > ex.makespan) { serialSubopt++; maxGapSerial = Math.max(maxGapSerial, s.makespan - ex.makespan); }
    if (dj.makespan > ex.makespan) { djSubopt++; maxGapDj = Math.max(maxGapDj, dj.makespan - ex.makespan); }
  }
  experiments.exp7_random200VsExactOracle = {
    trials: N,
    parallelSuboptimalCount: parallelSubopt,
    parallelMaxGap: maxGapParallel,
    serialSuboptimalCount: serialSubopt,
    serialMaxGap: maxGapSerial,
    doubleJustifySuboptimalCount: djSubopt,
    doubleJustifyMaxGap: maxGapDj,
  };
}

const report = {
  capturedAt: new Date().toISOString(),
  nodeVersion: process.version,
  experiments,
};
const __dir = path.dirname(fileURLToPath(import.meta.url));
fs.writeFileSync(path.join(__dir, 'chr205-lab-results.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
