import {
  engineForPlan,
  type MinuteResource,
  type ProfessionalPlan,
  type ResourceGroup,
} from './professional-types.js';

export type DeleteGroupMode = 'ungroup' | 'reparent';

/**
 * Stable qualified reference prepared for CHR-206 multi-project resource pools.
 * Does NOT enable resource sharing or cross-project synchronization yet.
 */
export function qualifiedResourceRef(
  resource: Pick<MinuteResource, 'id' | 'projectId' | 'scope'>,
  fallbackProjectId: string,
): string {
  const pid = resource.projectId || fallbackProjectId;
  const scope = resource.scope ?? 'local';
  return `${scope}:${pid}:${resource.id}`;
}

/** Validates RBS group hierarchy: unique IDs, existing parentId, no self-parenting or cycles. */
export function validateResourceGroups(
  groups: readonly ResourceGroup[] | undefined,
  resources: readonly MinuteResource[],
): string[] {
  const errors: string[] = [];
  if (!groups) return errors;
  const byId = new Map<string, ResourceGroup>();
  const resourceIds = new Set(resources.map((r) => r.id));

  for (const g of groups) {
    if (!g.id || typeof g.id !== 'string' || !g.id.trim()) {
      errors.push('Cada grupo RBS debe tener un identificador no vacío.');
      continue;
    }
    if (byId.has(g.id)) {
      errors.push(`Grupo RBS duplicado: «${g.id}».`);
      continue;
    }
    if (resourceIds.has(g.id)) {
      errors.push(`El identificador de grupo RBS «${g.id}» coincide con un recurso existente; los grupos no pueden ser asignables.`);
    }
    if (!g.name || typeof g.name !== 'string' || !g.name.trim()) {
      errors.push(`El grupo RBS «${g.id}» debe tener un nombre.`);
    }
    byId.set(g.id, g);
  }

  for (const g of groups) {
    if (g.parentId !== null) {
      if (g.parentId === g.id) {
        errors.push(`El grupo RBS «${g.name || g.id}» no puede ser padre de sí mismo.`);
        continue;
      }
      if (!byId.has(g.parentId)) {
        errors.push(`El grupo RBS «${g.name || g.id}» apunta a un grupo padre inexistente («${g.parentId}»).`);
      }
    }
  }

  // Cycle detection via 3-color DFS.
  const state = new Map<string, 1 | 2>();
  const hasCycle = (id: string): boolean => {
    const cur = state.get(id);
    if (cur === 1) return true;
    if (cur === 2) return false;
    state.set(id, 1);
    const parentId = byId.get(id)?.parentId ?? null;
    if (parentId !== null && byId.has(parentId) && hasCycle(parentId)) return true;
    state.set(id, 2);
    return false;
  };
  for (const g of groups) {
    if (hasCycle(g.id)) {
      errors.push(`Se ha detectado un ciclo en la jerarquía RBS que involucra al grupo «${g.name || g.id}».`);
      break;
    }
  }

  // Resource group references must point to valid groups.
  for (const r of resources) {
    if (r.groupId !== undefined && r.groupId !== null && !byId.has(r.groupId)) {
      errors.push(`El recurso «${r.name || r.id}» referencia un grupo RBS inexistente («${r.groupId}»).`);
    }
  }
  return errors;
}

/** Returns true if moving `groupId` under `newParentId` would introduce a cycle. */
export function wouldCreateGroupCycle(
  groups: readonly ResourceGroup[],
  groupId: string,
  newParentId: string | null,
): boolean {
  if (newParentId === null) return false;
  if (newParentId === groupId) return true;
  const byId = new Map(groups.map((g) => [g.id, g]));
  let cursor: string | null = newParentId;
  const visited = new Set<string>();
  while (cursor !== null) {
    if (cursor === groupId) return true;
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  return false;
}

/** Returns all descendant group IDs (including `rootGroupId` itself), with no duplicates. */
export function collectDescendantGroupIds(
  groups: readonly ResourceGroup[],
  rootGroupId: string,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const g of groups) {
    if (g.parentId !== null) {
      const list = children.get(g.parentId) ?? [];
      list.push(g.id);
      children.set(g.parentId, list);
    }
  }
  const result = new Set<string>();
  const stack = [rootGroupId];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    for (const childId of children.get(id) ?? []) stack.push(childId);
  }
  return result;
}

/** Returns unique resources belonging directly or indirectly to `groupId` (no double counting). */
export function resourcesInGroup(
  plan: Pick<ProfessionalPlan, 'resourceGroups' | 'resources'>,
  groupId: string,
): MinuteResource[] {
  const groups = plan.resourceGroups ?? [];
  const ids = collectDescendantGroupIds(groups, groupId);
  return plan.resources.filter((r) => r.groupId != null && ids.has(r.groupId));
}

export interface RbsTreeRow {
  kind: 'group' | 'resource';
  id: string;
  depth: number;
  parentId: string | null;
  group?: ResourceGroup;
  resource?: MinuteResource;
}

/** Produces a deterministic flattened RBS tree for rendering, search, and keyboard navigation. */
export function flattenRbsTree(
  plan: Pick<ProfessionalPlan, 'resourceGroups' | 'resources'>,
  options: { query?: string; respectCollapsed?: boolean; includeInactive?: boolean; kindFilter?: MinuteResource['kind'] | 'all' } = {},
): RbsTreeRow[] {
  const groups = [...(plan.resourceGroups ?? [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  const query = (options.query ?? '').trim().toLowerCase();
  const kindFilter = options.kindFilter ?? 'all';
  const includeInactive = options.includeInactive !== false;
  const respectCollapsed = options.respectCollapsed !== false && !query;

  const groupChildren = new Map<string | null, ResourceGroup[]>();
  for (const g of groups) {
    const key = g.parentId ?? null;
    const list = groupChildren.get(key) ?? [];
    list.push(g);
    groupChildren.set(key, list);
  }
  const groupIds = new Set(groups.map((g) => g.id));
  const resByGroup = new Map<string | null, MinuteResource[]>();
  for (const r of plan.resources) {
    if (!includeInactive && r.active === false) continue;
    if (kindFilter !== 'all' && r.kind !== kindFilter) continue;
    const key = r.groupId && groupIds.has(r.groupId) ? r.groupId : null;
    const list = resByGroup.get(key) ?? [];
    list.push(r);
    resByGroup.set(key, list);
  }
  for (const list of resByGroup.values()) {
    list.sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '') || a.name.localeCompare(b.name));
  }

  const matchesRes = (r: MinuteResource) =>
    !query ||
    r.name.toLowerCase().includes(query) ||
    (r.code ?? '').toLowerCase().includes(query) ||
    (r.category ?? '').toLowerCase().includes(query) ||
    (r.owner ?? '').toLowerCase().includes(query) ||
    (r.skills ?? []).some((s) => s.toLowerCase().includes(query));

  const matchesGroup = (g: ResourceGroup): boolean => {
    if (!query) return true;
    if (
      g.name.toLowerCase().includes(query) ||
      (g.code ?? '').toLowerCase().includes(query) ||
      (g.category ?? '').toLowerCase().includes(query)
    ) return true;
    if ((resByGroup.get(g.id) ?? []).some(matchesRes)) return true;
    return (groupChildren.get(g.id) ?? []).some(matchesGroup);
  };

  const rows: RbsTreeRow[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const g of groupChildren.get(parentId) ?? []) {
      if (!matchesGroup(g)) continue;
      rows.push({ kind: 'group', id: g.id, depth, parentId, group: g });
      if (respectCollapsed && g.collapsed) continue;
      visit(g.id, depth + 1);
      for (const r of resByGroup.get(g.id) ?? []) {
        if (matchesRes(r)) rows.push({ kind: 'resource', id: r.id, depth: depth + 1, parentId: g.id, resource: r });
      }
    }
  };
  visit(null, 0);
  for (const r of resByGroup.get(null) ?? []) {
    if (matchesRes(r)) rows.push({ kind: 'resource', id: r.id, depth: 0, parentId: null, resource: r });
  }
  return rows;
}

function finalizePlan(plan: ProfessionalPlan): ProfessionalPlan {
  const next: ProfessionalPlan = {
    ...plan,
    ...(plan.resourceGroups && plan.resourceGroups.length === 0 ? { resourceGroups: undefined } : {}),
  };
  if (!next.resourceGroups) delete next.resourceGroups;
  return { ...next, engine: engineForPlan(next) };
}

export function addResourceGroup(
  plan: ProfessionalPlan,
  group: Omit<ResourceGroup, 'order'> & { order?: number },
): ProfessionalPlan {
  const groups = plan.resourceGroups ?? [];
  if (groups.some((g) => g.id === group.id)) throw new Error(`Ya existe un grupo RBS con id «${group.id}».`);
  if (plan.resources.some((r) => r.id === group.id)) throw new Error(`El id «${group.id}» ya lo usa un recurso.`);
  if (group.parentId !== null && !groups.some((g) => g.id === group.parentId)) {
    throw new Error(`Grupo padre inexistente: «${group.parentId}».`);
  }
  const siblings = groups.filter((g) => g.parentId === group.parentId);
  const nextOrder = group.order ?? (siblings.reduce((m, s) => Math.max(m, s.order ?? 0), -1) + 1);
  return finalizePlan({
    ...plan,
    resourceGroups: [...groups, { ...group, name: group.name.trim(), order: nextOrder }],
  });
}

export function updateResourceGroup(
  plan: ProfessionalPlan,
  groupId: string,
  patch: Partial<Pick<ResourceGroup, 'code' | 'name' | 'parentId' | 'category' | 'order' | 'notes' | 'collapsed' | 'scope' | 'projectId'>>,
): ProfessionalPlan {
  const groups = plan.resourceGroups ?? [];
  const idx = groups.findIndex((g) => g.id === groupId);
  if (idx < 0) throw new Error(`Grupo RBS no encontrado: «${groupId}».`);
  if (patch.parentId !== undefined) {
    if (patch.parentId !== null && !groups.some((g) => g.id === patch.parentId)) {
      throw new Error(`Grupo padre inexistente: «${patch.parentId}».`);
    }
    if (wouldCreateGroupCycle(groups, groupId, patch.parentId)) {
      throw new Error('La operación crearía un ciclo en la jerarquía RBS.');
    }
  }
  const nextGroups = groups.map((g, i) => (i === idx ? { ...g, ...patch, ...(patch.name !== undefined ? { name: patch.name.trim() } : {}) } : g));
  return finalizePlan({ ...plan, resourceGroups: nextGroups });
}

export function reorderResourceGroup(
  plan: ProfessionalPlan,
  groupId: string,
  direction: 'up' | 'down',
): ProfessionalPlan {
  const groups = [...(plan.resourceGroups ?? [])];
  const target = groups.find((g) => g.id === groupId);
  if (!target) return plan;
  const siblings = groups
    .filter((g) => g.parentId === target.parentId)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
  const pos = siblings.findIndex((s) => s.id === groupId);
  const swap = direction === 'up' ? pos - 1 : pos + 1;
  if (swap < 0 || swap >= siblings.length) return plan;
  const a = siblings[pos]!;
  const b = siblings[swap]!;
  siblings[pos] = b;
  siblings[swap] = a;
  const orderMap = new Map(siblings.map((s, i) => [s.id, i]));
  return finalizePlan({
    ...plan,
    resourceGroups: groups.map((g) => (orderMap.has(g.id) ? { ...g, order: orderMap.get(g.id)! } : g)),
  });
}

/**
 * Deletes an RBS group without ever deleting assigned resources.
 * - `ungroup`: clears `groupId` on direct resources and promotes child groups to root (`null`).
 * - `reparent`: moves direct resources and child groups to the deleted group's `parentId`.
 */
export function deleteResourceGroup(
  plan: ProfessionalPlan,
  groupId: string,
  mode: DeleteGroupMode = 'reparent',
): ProfessionalPlan {
  const groups = plan.resourceGroups ?? [];
  const target = groups.find((g) => g.id === groupId);
  if (!target) return plan;
  const destination = mode === 'reparent' ? target.parentId : null;
  const nextGroups = groups
    .filter((g) => g.id !== groupId)
    .map((g) => (g.parentId === groupId ? { ...g, parentId: destination } : g));
  const nextResources = plan.resources.map((r) =>
    r.groupId === groupId ? { ...r, groupId: destination } : r,
  );
  return finalizePlan({ ...plan, resourceGroups: nextGroups, resources: nextResources });
}

/** Duplicates a group subtree structure (without duplicating assigned resources). */
export function duplicateResourceGroupStructure(
  plan: ProfessionalPlan,
  groupId: string,
  idFactory: (origId: string, index: number) => string,
): { plan: ProfessionalPlan; rootCopyId: string } {
  const groups = plan.resourceGroups ?? [];
  const root = groups.find((g) => g.id === groupId);
  if (!root) throw new Error(`Grupo RBS no encontrado: «${groupId}».`);
  const subtreeIds = collectDescendantGroupIds(groups, groupId);
  const idMap = new Map<string, string>();
  let idx = 0;
  for (const oldId of subtreeIds) idMap.set(oldId, idFactory(oldId, idx++));
  const copies: ResourceGroup[] = groups
    .filter((g) => subtreeIds.has(g.id))
    .map((g) => ({
      ...g,
      id: idMap.get(g.id)!,
      name: g.id === groupId ? `${g.name} (copia)` : g.name,
      parentId: g.id === groupId ? g.parentId : (g.parentId ? idMap.get(g.parentId) ?? null : null),
      order: g.id === groupId ? (g.order ?? 0) + 1 : g.order,
    }));
  return {
    plan: finalizePlan({ ...plan, resourceGroups: [...groups, ...copies] }),
    rootCopyId: idMap.get(groupId)!,
  };
}

/** Moves a resource to another RBS group without altering its identity, assignments, rates, or baselines. */
export function moveResourceToGroup(
  plan: ProfessionalPlan,
  resourceId: string,
  groupId: string | null,
): ProfessionalPlan {
  if (groupId !== null && !(plan.resourceGroups ?? []).some((g) => g.id === groupId)) {
    throw new Error(`Grupo RBS inexistente: «${groupId}».`);
  }
  const idx = plan.resources.findIndex((r) => r.id === resourceId);
  if (idx < 0) throw new Error(`Recurso no encontrado: «${resourceId}».`);
  const nextResources = plan.resources.map((r, i) => (i === idx ? { ...r, groupId } : r));
  return finalizePlan({ ...plan, resources: nextResources });
}

/** Updates operational metadata on a resource without mutating identity or task assignments. */
export function updateResourceMetadata(
  plan: ProfessionalPlan,
  resourceId: string,
  patch: Partial<Pick<MinuteResource, 'code' | 'name' | 'groupId' | 'category' | 'active' | 'owner' | 'skills' | 'notes' | 'costPerUnit' | 'capacityPct' | 'rate' | 'unit' | 'calendarId' | 'availability' | 'projectId' | 'scope'>>,
): ProfessionalPlan {
  const idx = plan.resources.findIndex((r) => r.id === resourceId);
  if (idx < 0) throw new Error(`Recurso no encontrado: «${resourceId}».`);
  if (patch.groupId !== undefined && patch.groupId !== null && !(plan.resourceGroups ?? []).some((g) => g.id === patch.groupId)) {
    throw new Error(`Grupo RBS inexistente: «${patch.groupId}».`);
  }
  const nextResources = plan.resources.map((r, i) => (i === idx ? { ...r, ...patch } : r));
  return finalizePlan({ ...plan, resources: nextResources });
}
