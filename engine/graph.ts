import type { DependencyEdge } from './types.js';

type GraphEdge = Pick<DependencyEdge, 'predecessorId' | 'successorId'>;

export interface TopologicalResult {
  order: string[];
  hasCycles: boolean;
  cycles: string[][];
}

/** Binary min-heap of node positions: Kahn's algorithm keeps the original task order on ties in O(E log V). */
class PositionHeap {
  private items: number[] = [];
  get size(): number { return this.items.length; }
  push(value: number): void {
    const items = this.items;
    let index = items.push(value) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (items[parent]! <= value) break;
      items[index] = items[parent]!;
      index = parent;
    }
    items[index] = value;
  }
  pop(): number {
    const items = this.items;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length) {
      let index = 0;
      for (;;) {
        const left = 2 * index + 1;
        if (left >= items.length) break;
        const child = left + 1 < items.length && items[left + 1]! < items[left]! ? left + 1 : left;
        if (items[child]! >= last) break;
        items[index] = items[child]!;
        index = child;
      }
      items[index] = last;
    }
    return top;
  }
}

/**
 * Deterministic Kahn topological sort preserving original task order on ties,
 * plus iterative DFS cycle extraction when cycles exist.
 */
export function topologicalSort<Edge extends GraphEdge>(
  taskIds: string[],
  edges: Edge[],
): TopologicalResult {
  const indexMap = new Map<string, number>();
  taskIds.forEach((id, i) => { if (!indexMap.has(id)) indexMap.set(id, i); });

  const inDegree = new Array<number>(taskIds.length).fill(0);
  const adj: number[][] = taskIds.map(() => []);
  for (const edge of edges) {
    const from = indexMap.get(edge.predecessorId);
    const to = indexMap.get(edge.successorId);
    if (from === undefined || to === undefined) continue;
    adj[from]!.push(to);
    inDegree[to]!++;
  }

  const heap = new PositionHeap();
  for (const index of indexMap.values()) if (inDegree[index] === 0) heap.push(index);

  const order: string[] = [];
  while (heap.size > 0) {
    const u = heap.pop();
    order.push(taskIds[u]!);
    for (const v of adj[u]!) if (--inDegree[v]! === 0) heap.push(v);
  }

  const hasCycles = order.length < indexMap.size;
  const cycles = hasCycles ? findCycles(taskIds, edges) : [];

  return { order, hasCycles, cycles };
}

export function findCycles<Edge extends GraphEdge>(taskIds: string[], edges: Edge[]): string[][] {
  const idSet = new Set(taskIds);
  const adj = new Map<string, string[]>();
  for (const id of taskIds) adj.set(id, []);
  for (const edge of edges) {
    if (idSet.has(edge.predecessorId) && idSet.has(edge.successorId)) {
      adj.get(edge.predecessorId)!.push(edge.successorId);
    }
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const stackIndex = new Map<string, number>();
  const cycles: string[][] = [];
  const seenKeys = new Set<string>();

  for (const root of taskIds) {
    if ((state.get(root) ?? 0) !== 0) continue;
    // Explicit stack (node, next neighbour) so a chain of 12.000 tasks cannot exhaust the call stack.
    const path: string[] = [];
    const cursor: number[] = [];
    const enter = (id: string) => { state.set(id, 1); stackIndex.set(id, path.length); path.push(id); cursor.push(0); };
    enter(root);
    while (path.length) {
      const u = path[path.length - 1]!;
      const neighbours = adj.get(u)!;
      const next = cursor[cursor.length - 1]!;
      if (next < neighbours.length) {
        cursor[cursor.length - 1] = next + 1;
        const v = neighbours[next]!;
        const st = state.get(v) ?? 0;
        if (st === 1) {
          const cycle = [...path.slice(stackIndex.get(v)!), v];
          const canonical = [...cycle.slice(0, -1)].sort().join('|');
          if (!seenKeys.has(canonical)) {
            seenKeys.add(canonical);
            cycles.push(cycle);
          }
        } else if (st === 0) {
          enter(v);
        }
        continue;
      }
      path.pop();
      cursor.pop();
      stackIndex.delete(u);
      state.set(u, 2);
    }
  }

  return cycles;
}
