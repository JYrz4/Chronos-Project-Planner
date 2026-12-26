// CHR-206-D · Isolated mathematical lab for multi-project portfolio planning.
// Runs standalone with Node.js (zero dependencies, zero writes to production DB).
import assert from 'node:assert/strict';

const qTask = (projectId, taskId) => `${projectId}:${taskId}`;
const qPoolRes = (poolId, resId) => `pool:${poolId}:${resId}`;

// 1. Joint temporal graph + cross-project cycle detection (DFS 3-color).
function detectPortfolioCycles(projects, crossLinks) {
  const adj = new Map();
  const ensure = (id) => {
    if (!adj.has(id)) adj.set(id, []);
    return adj.get(id);
  };
  for (const p of projects) {
    for (const t of p.tasks) ensure(qTask(p.id, t.id));
    for (const d of p.deps) ensure(qTask(p.id, d.from)).push(qTask(p.id, d.to));
  }
  for (const l of crossLinks) {
    ensure(qTask(l.fromProject, l.fromTask)).push(qTask(l.toProject, l.toTask));
  }
  const color = new Map(); // 0=white, 1=gray, 2=black
  const stack = [];
  for (const node of adj.keys()) {
    if ((color.get(node) ?? 0) !== 0) continue;
    const dfs = (u) => {
      color.set(u, 1);
      stack.push(u);
      for (const v of adj.get(u) ?? []) {
        const c = color.get(v) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(v);
          return [...stack.slice(idx), v];
        }
        if (c === 0) {
          const found = dfs(v);
          if (found) return found;
        }
      }
      stack.pop();
      color.set(u, 2);
      return null;
    };
    const cycle = dfs(node);
    if (cycle) return { hasCycle: true, cycle };
  }
  return { hasCycle: false, cycle: null };
}

// 2. Shared pool capacity check & deterministic priority leveling (per-day unit buckets).
function computeSharedPoolLoad(poolCapacityPct, assignments) {
  const buckets = new Map();
  for (const a of assignments) {
    for (let d = a.startDay; d < a.endDay; d++) {
      const cur = buckets.get(d) ?? { demand: 0, items: [] };
      cur.demand += a.pct;
      cur.items.push(a);
      buckets.set(d, cur);
    }
  }
  const conflicts = [];
  for (const [day, b] of [...buckets.entries()].sort((x, y) => x[0] - y[0])) {
    if (b.demand > poolCapacityPct) {
      conflicts.push({ day, demand: b.demand, capacity: poolCapacityPct, excess: b.demand - poolCapacityPct });
    }
  }
  return conflicts;
}

function levelSharedPool(poolCapacityPct, assignments) {
  const sorted = [...assignments].sort((a, b) =>
    b.projectPriority - a.projectPriority ||
    b.taskPriority - a.taskPriority ||
    a.startDay - b.startDay ||
    qTask(a.projectId, a.taskId).localeCompare(qTask(b.projectId, b.taskId)),
  );
  const used = new Map();
  const placed = [];
  for (const a of sorted) {
    const dur = a.endDay - a.startDay;
    let start = a.startDay;
    while (true) {
      let fits = true;
      for (let d = start; d < start + dur; d++) {
        if ((used.get(d) ?? 0) + a.pct > poolCapacityPct) {
          fits = false;
          break;
        }
      }
      if (fits) break;
      start++;
    }
    for (let d = start; d < start + dur; d++) used.set(d, (used.get(d) ?? 0) + a.pct);
    placed.push({ ...a, leveledStartDay: start, leveledEndDay: start + dur, shifted: start !== a.startDay });
  }
  return placed;
}

// 3. Currency-safe economic aggregation (exact BigInt cents, never mixes currencies).
function aggregateEconomicsByCurrency(entries) {
  const totals = {};
  for (const e of entries) {
    const code = e.currency.toUpperCase();
    totals[code] = (totals[code] ?? 0n) + BigInt(e.cents);
  }
  return totals;
}

// 4. Synthetic atomic multi-project transaction with optimistic revision vector.
class SyntheticPortfolioStore {
  constructor(initialProjects) {
    this.projects = new Map(initialProjects.map((p) => [p.id, { ...p }]));
  }
  applyAtomic(expectedRevisions, updates) {
    for (const [projectId, expectedRev] of Object.entries(expectedRevisions)) {
      const cur = this.projects.get(projectId);
      if (!cur || cur.revision !== expectedRev) {
        return { ok: false, status: 409, reason: `STALE_REVISION:${projectId}` };
      }
    }
    // Commit all or nothing
    for (const [projectId, patch] of Object.entries(updates)) {
      const cur = this.projects.get(projectId);
      this.projects.set(projectId, { ...cur, ...patch, revision: cur.revision + 1 });
    }
    return { ok: true, status: 200 };
  }
}

// --- Self-checks ---
const cyclic = detectPortfolioCycles(
  [
    { id: 'P1', tasks: [{ id: 't1' }], deps: [] },
    { id: 'P2', tasks: [{ id: 't2' }], deps: [] },
  ],
  [
    { fromProject: 'P1', fromTask: 't1', toProject: 'P2', toTask: 't2' },
    { fromProject: 'P2', fromTask: 't2', toProject: 'P1', toTask: 't1' },
  ],
);
assert.equal(cyclic.hasCycle, true);
assert.deepEqual(cyclic.cycle, ['P1:t1', 'P2:t2', 'P1:t1']);

const poolId = qPoolRes('core', 'dev-senior');
const sharedAssignments = [
  { resource: poolId, projectId: 'P1', taskId: 't1', projectPriority: 100, taskPriority: 50, startDay: 0, endDay: 2, pct: 60 },
  { resource: poolId, projectId: 'P2', taskId: 't1', projectPriority: 50, taskPriority: 90, startDay: 0, endDay: 2, pct: 60 },
];
const beforeConflicts = computeSharedPoolLoad(100, sharedAssignments);
assert.equal(beforeConflicts.length, 2);
assert.equal(beforeConflicts[0].excess, 20);

const leveled = levelSharedPool(100, sharedAssignments);
const afterConflicts = computeSharedPoolLoad(
  100,
  leveled.map((x) => ({ ...x, startDay: x.leveledStartDay, endDay: x.leveledEndDay })),
);
assert.equal(afterConflicts.length, 0);
assert.equal(leveled.find((x) => x.projectId === 'P1').leveledStartDay, 0);
assert.equal(leveled.find((x) => x.projectId === 'P2').leveledStartDay, 2);

const econ = aggregateEconomicsByCurrency([
  { currency: 'EUR', cents: 10050 },
  { currency: 'USD', cents: 4200 },
  { currency: 'eur', cents: 9950 },
]);
assert.equal(econ.EUR, 20000n);
assert.equal(econ.USD, 4200n);

const store = new SyntheticPortfolioStore([
  { id: 'P1', revision: 1, note: 'orig-1' },
  { id: 'P2', revision: 3, note: 'orig-2' },
]);
const conflictRes = store.applyAtomic({ P1: 1, P2: 2 }, { P1: { note: 'new-1' }, P2: { note: 'new-2' } });
assert.equal(conflictRes.ok, false);
assert.equal(conflictRes.status, 409);
assert.equal(store.projects.get('P1').note, 'orig-1'); // zero partial write
assert.equal(store.projects.get('P2').note, 'orig-2');

const okRes = store.applyAtomic({ P1: 1, P2: 3 }, { P1: { note: 'new-1' }, P2: { note: 'new-2' } });
assert.equal(okRes.ok, true);
assert.equal(store.projects.get('P1').revision, 2);
assert.equal(store.projects.get('P2').revision, 4);

console.log(JSON.stringify({
  ok: true,
  lab: 'CHR-206-D',
  cycleDetected: cyclic.cycle,
  poolConflictsBefore: beforeConflicts.length,
  poolConflictsAfter: afterConflicts.length,
  currencies: { EUR_cents: econ.EUR.toString(), USD_cents: econ.USD.toString() },
  atomicRollbackOn409: true,
}, null, 2));
