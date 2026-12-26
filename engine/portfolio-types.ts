// CHR-206-A: Domain contracts for Portfolios, Programs, Memberships,
// unambiguous qualified identities, and preparatory contracts for CHR-206-B/C.

export type OperationalStatus = 'active' | 'on-hold' | 'completed' | 'archived';
export type PlanningStatus = 'draft' | 'planned' | 'in-progress' | 'needs-review' | 'done';
export type EconomicStatus = 'unknown' | 'on-budget' | 'at-risk' | 'over-budget';

/** Unambiguous structured references (never matched by name/code or delimiter-split strings). */
export interface ProjectRef {
  readonly kind: 'project';
  readonly projectId: string;
  readonly lineage: string | null;
}

export interface TaskRef {
  readonly kind: 'task';
  readonly projectId: string;
  readonly lineage: string | null;
  readonly taskId: string;
}

export interface PortfolioResourceRef {
  readonly kind: 'resource';
  readonly scope: 'local' | 'shared-candidate' | 'pool';
  readonly projectId: string | null;
  readonly poolId: string | null;
  readonly resourceId: string;
}

export interface PortfolioRef {
  readonly kind: 'portfolio';
  readonly portfolioId: string;
}

export interface ProgramRef {
  readonly kind: 'program';
  readonly programId: string;
}

export interface MembershipRef {
  readonly kind: 'membership';
  readonly membershipId: string;
}

/** CHR-206-C: explicit pool / shared-resource / link / pool-revision JSON tuple references. */
export interface PoolRef {
  readonly kind: 'pool';
  readonly poolId: string;
}

export interface SharedResourceRef {
  readonly kind: 'shared-resource';
  readonly poolId: string;
  readonly resourceId: string;
}

export interface ResourceLinkRef {
  readonly kind: 'resource-link';
  readonly linkId: string;
}

export interface PoolRevisionRef {
  readonly kind: 'pool-revision';
  readonly poolId: string;
  readonly revision: number;
}

export type QualifiedRef =
  | ProjectRef
  | TaskRef
  | PortfolioResourceRef
  | PortfolioRef
  | ProgramRef
  | MembershipRef
  | PoolRef
  | SharedResourceRef
  | ResourceLinkRef
  | PoolRevisionRef;

/**
 * Injective, collision-free string key for any structured reference.
 * Uses JSON array encoding so IDs containing `:`, `/`, whitespace or Unicode never collide.
 */
export function encodeRefKey(ref: QualifiedRef): string {
  switch (ref.kind) {
    case 'project':
      return JSON.stringify(['project', ref.projectId, ref.lineage ?? '']);
    case 'task':
      return JSON.stringify(['task', ref.projectId, ref.lineage ?? '', ref.taskId]);
    case 'resource':
      return JSON.stringify(['resource', ref.scope, ref.projectId ?? '', ref.poolId ?? '', ref.resourceId]);
    case 'portfolio':
      return JSON.stringify(['portfolio', ref.portfolioId]);
    case 'program':
      return JSON.stringify(['program', ref.programId]);
    case 'membership':
      return JSON.stringify(['membership', ref.membershipId]);
    case 'pool':
      return JSON.stringify(['pool', ref.poolId]);
    case 'shared-resource':
      return JSON.stringify(['shared-resource', ref.poolId, ref.resourceId]);
    case 'resource-link':
      return JSON.stringify(['resource-link', ref.linkId]);
    case 'pool-revision':
      return JSON.stringify(['pool-revision', ref.poolId, ref.revision]);
  }
}

export function decodeRefKey(key: string): QualifiedRef | null {
  try {
    const parsed = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length < 2) return null;
    const kind = parsed[0];
    if (kind === 'project' && parsed.length === 3 && typeof parsed[1] === 'string' && typeof parsed[2] === 'string') {
      return { kind: 'project', projectId: parsed[1], lineage: parsed[2] || null };
    }
    if (kind === 'task' && parsed.length === 4 && parsed.slice(1).every((x) => typeof x === 'string')) {
      return { kind: 'task', projectId: parsed[1], lineage: parsed[2] || null, taskId: parsed[3] };
    }
    if (kind === 'resource' && parsed.length === 5 && parsed.slice(1).every((x) => typeof x === 'string')) {
      const scope = parsed[1];
      if (scope !== 'local' && scope !== 'shared-candidate' && scope !== 'pool') return null;
      return { kind: 'resource', scope, projectId: parsed[2] || null, poolId: parsed[3] || null, resourceId: parsed[4] };
    }
    if (kind === 'portfolio' && parsed.length === 2 && typeof parsed[1] === 'string') {
      return { kind: 'portfolio', portfolioId: parsed[1] };
    }
    if (kind === 'program' && parsed.length === 2 && typeof parsed[1] === 'string') {
      return { kind: 'program', programId: parsed[1] };
    }
    if (kind === 'membership' && parsed.length === 2 && typeof parsed[1] === 'string') {
      return { kind: 'membership', membershipId: parsed[1] };
    }
    if (kind === 'pool' && parsed.length === 2 && typeof parsed[1] === 'string') {
      return { kind: 'pool', poolId: parsed[1] };
    }
    if (kind === 'shared-resource' && parsed.length === 3 && typeof parsed[1] === 'string' && typeof parsed[2] === 'string') {
      return { kind: 'shared-resource', poolId: parsed[1], resourceId: parsed[2] };
    }
    if (kind === 'resource-link' && parsed.length === 2 && typeof parsed[1] === 'string') {
      return { kind: 'resource-link', linkId: parsed[1] };
    }
    if (kind === 'pool-revision' && parsed.length === 3 && typeof parsed[1] === 'string' && Number.isInteger(parsed[2]) && parsed[2] >= 0) {
      return { kind: 'pool-revision', poolId: parsed[1], revision: parsed[2] };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Portfolio entity — top-level organizational container.
 * Strict single-home model: a project belongs to AT MOST one portfolio/program
 * (via PortfolioMembership.projectId UNIQUE) to guarantee zero double-counting.
 */
export interface PortfolioRecord {
  id: string;
  name: string;
  description: string;
  owner: string;
  /** Organizational priority (0..1000). Never mutates task priorities. */
  priority: number;
  /** Reserved for future CHR-206-C multi-project leveling. Inactive in CHR-206-A. */
  levelingPriority: number;
  operationalStatus: OperationalStatus;
  archived: boolean;
  sortOrder: number;
  tags: string[];
  deadline: string | null;
  /** Default display currency (ISO 4217). Never triggers implicit FX conversion. */
  currency: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/** Program entity — nested container inside a single portfolio (supports sub-programs without cycles). */
export interface ProgramRecord {
  id: string;
  portfolioId: string;
  parentProgramId: string | null;
  name: string;
  description: string;
  owner: string;
  priority: number;
  levelingPriority: number;
  operationalStatus: OperationalStatus;
  archived: boolean;
  sortOrder: number;
  tags: string[];
  deadline: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/** Explicit membership relation. Linking/moving/unlinking NEVER mutates the project's own schedule. */
export interface PortfolioMembershipRecord {
  id: string;
  projectId: string;
  /** Captured at link time; mismatch flags that the project was restored/replaced. */
  projectLineage: string | null;
  portfolioId: string;
  programId: string | null;
  sortOrder: number;
  organizationalPriority: number;
  /** Reserved for future CHR-206-C multi-project leveling. Inactive in CHR-206-A. */
  levelingPriority: number;
  operationalStatus: OperationalStatus | null;
  planningStatus: PlanningStatus;
  economicStatus: EconomicStatus;
  deadline: string | null;
  notes: string;
  linkedAt: string;
  updatedAt: string;
}

/** Lightweight project summary derived strictly from stored metadata and revision/lineage. */
export interface PortfolioProjectSummary {
  projectId: string;
  lineage: string | null;
  revision: number;
  name: string;
  code: string;
  status: OperationalStatus;
  category: string;
  updatedAt: string;
  engine: string;
  taskCount: number;
  milestoneCount: number;
  openIssuesCount: number;
  hasScheduleConflicts: boolean;
  /** Saved/derived dates from the project's stored plan (not a cross-project critical path). */
  startDate: string | null;
  endDate: string | null;
  targetDeadline: string | null;
  /** Currency-isolated actual spend in exact minor units (decimal string of BigInt) or null if unknown. */
  currency: string | null;
  actualMinor: string | null;
  /** True when membership.projectLineage differs from current project lineage. */
  lineageMismatch: boolean;
  membership: PortfolioMembershipRecord | null;
}

export interface PortfolioTreeSnapshot {
  schemaVersion: number;
  structureRevision: number;
  externalLinksRevision?: number;
  generatedAt: string;
  portfolios: PortfolioRecord[];
  programs: ProgramRecord[];
  memberships: PortfolioMembershipRecord[];
  independentCount: number;
  totalProjects: number;
}

export interface PortfolioHistoryEntry {
  id: string;
  at: string;
  action: string;
  entityKind: 'portfolio' | 'program' | 'membership' | 'batch';
  entityId: string;
  summary: string;
  reversible: boolean;
}

/** Preparatory inert contract for CHR-206-B (cross-project dependencies). Kept for backward compatibility. */
export interface ExternalDependencyDraft {
  readonly id: string;
  readonly from: TaskRef;
  readonly to: TaskRef;
  readonly type: 'FS' | 'SS' | 'FF' | 'SF';
  readonly lagMinutes: number;
  readonly timeBase: 'working' | 'elapsed';
  readonly status: 'inactive-draft';
}

// ---------------------------------------------------------------------------
// CHR-206-B: Active persistent cross-project dependencies & planning contracts
// ---------------------------------------------------------------------------

export type ExternalDependencyType = 'FS' | 'SS' | 'FF' | 'SF';
export type ExternalLagBasis = 'working' | 'elapsed';
export type ExternalLagCalendar = 'source' | 'target';
export type ExternalDependencyStatus = 'valid' | 'suspended' | 'stale' | 'broken';

export interface ExternalDependencyRecord {
  id: string;
  sourceProjectId: string;
  sourceProjectLineage: string | null;
  sourceTaskId: string;
  targetProjectId: string;
  targetProjectLineage: string | null;
  targetTaskId: string;
  type: ExternalDependencyType;
  /** Signed lag in integer minutes (+ delay, - lead, 0 none). */
  lagMinutes: number;
  lagBasis: ExternalLagBasis;
  /** Which project's calendar defines working-minute lag (ignored when lagBasis === 'elapsed'). */
  lagCalendar: ExternalLagCalendar;
  status: ExternalDependencyStatus;
  /** Optional human-readable diagnostic explaining why status is stale or broken. */
  statusReason: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface ExternalDependencyCycleStep {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  linkId: string;
  linkScope: 'internal' | 'external';
  type: ExternalDependencyType;
  direction: 'forward';
}

export interface ExternalDependencyCycleReport {
  hasCycle: true;
  message: string;
  steps: ExternalDependencyCycleStep[];
}

export type MultiProjectFeasibilityStatus =
  | 'feasible'
  | 'infeasible'
  | 'cycle'
  | 'limit-exceeded'
  | 'canceled';

export interface MultiProjectTaskTiming {
  key: string;
  projectId: string;
  projectName: string;
  projectLineage: string | null;
  taskId: string;
  taskTitle: string;
  timeZone: string;
  summary: boolean;
  milestone: boolean;
  manual: boolean;
  start: number;
  end: number;
  earlyStart: number;
  earlyEnd: number;
  lateStart: number | null;
  lateEnd: number | null;
  /** Local ISO-like text in the owning project's IANA timezone (YYYY-MM-DDTHH:mm). */
  startLocal: string;
  endLocal: string;
  durationMinutes: number;
  elapsedMinutes: number;
  workingMinutes: number | null;
  totalFloatMinutes: number | null;
  freeFloatMinutes: number | null;
  negativeFloat: boolean;
  critical: boolean;
  drivingLinkIds: string[];
  segments: Array<{ start: number; end: number }>;
  pauses: Array<{ cutId: string; start: number; end: number; basis: string; expired?: boolean }>;
  reasons: string[];
  deadlineMissed: boolean;
}

export interface MultiProjectTaskShift {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  beforeStart: number | null;
  beforeEnd: number | null;
  afterStart: number;
  afterEnd: number;
  deltaStartMinutes: number;
  deltaEndMinutes: number;
  beforeLocal: string | null;
  afterLocal: string;
  critical: boolean;
  deadlineMissed: boolean;
}

export interface MultiProjectConflict {
  kind: 'cycle' | 'constraint' | 'horizon' | 'budget' | 'calendar' | 'manual' | 'deadline' | 'stale-link' | 'broken-link' | 'preference' | 'unsupported';
  severity: 'error' | 'warning';
  message: string;
  projectIds: string[];
  taskKeys: string[];
  linkIds: string[];
}

export interface MultiProjectScheduleResult {
  status: MultiProjectFeasibilityStatus;
  generatedAt: string;
  horizonOrigin: number;
  horizonFinish: number;
  projectCount: number;
  taskCount: number;
  activeExternalLinks: number;
  suspendedExternalLinks: number;
  staleOrBrokenLinks: number;
  /** Critical chains as ordered lists of qualified task keys (not just tasks matching max finish). */
  criticalChains: string[][];
  criticalLinkIds: string[];
  cycle: ExternalDependencyCycleReport | null;
  conflicts: MultiProjectConflict[];
  timings: MultiProjectTaskTiming[];
  shifts: MultiProjectTaskShift[];
  byProject: Array<{
    projectId: string;
    projectName: string;
    lineage: string | null;
    revision: number;
    timeZone: string;
    direction: 'forward' | 'backward';
    start: number | null;
    finish: number | null;
    startLocal: string | null;
    finishLocal: string | null;
    deadlineMissed: boolean;
    criticalTaskCount: number;
    currency: string | null;
    /** Exact BigInt minor units string or null. */
    actualMinor: string | null;
    budgetMinor: string | null;
    economicStatus: 'unchanged' | 'unknown' | 'historical-preserved';
  }>;
  diagnostics: {
    durationMs: number;
    daysVisited: number;
    budgetLimit: number;
    componentsCount: number;
    notes: string[];
  };
}

export interface MultiProjectProposal {
  proposalId: string;
  createdAt: string;
  structureRevision: number;
  externalLinksRevision: number;
  projectVector: Array<{ projectId: string; revision: number; lineage: string | null }>;
  schedule: MultiProjectScheduleResult;
  affectedProjectIds: string[];
  affectedTaskCount: number;
  canApply: boolean;
  blockingReasons: string[];
  /** Proposed updated payloads keyed by projectId (only for feasible proposals). */
  proposedUpdates: Array<{
    projectId: string;
    expectedRevision: number;
    expectedLineage: string;
    project: unknown;
  }>;
}

export interface CoordinatedUndoResult {
  ok: true;
  undoneOperationId: string;
  restoredProjects: Array<{ projectId: string; revision: number; lineage: string }>;
  structureRevision: number;
  externalLinksRevision: number;
  /** CHR-206-C: pools and shared resources reverted by the same atomic undo (when present). */
  restoredPools?: Array<{ poolId: string; revision: number }>;
  restoredResources?: Array<{ resourceId: string; revision: number }>;
  poolsRevision?: number;
  resourceLinksRevision?: number;
}

/** Preparatory inert contract for CHR-206-C (shared resource pools). NEVER active in CHR-206-A. */
export interface SharedResourcePoolContract {
  readonly poolId: string;
  readonly name: string;
  readonly calendarId: string | null;
  readonly status: 'inactive-contract';
}

export interface PoolResourceBindingContract {
  readonly bindingId: string;
  readonly poolId: string;
  readonly sharedResourceId: string;
  readonly projectRef: ProjectRef;
  readonly localResourceId: string;
  readonly matchedExplicitly: true;
  readonly status: 'inactive-contract';
}

/** Versioned native portfolio export format (`chronos-portfolio/v1`). */
export interface PortfolioExportPackage {
  schema: 'chronos-portfolio/v1';
  manifest: {
    createdAt: string;
    mode: 'full' | 'structure-only';
    portfolioCount: number;
    programCount: number;
    membershipCount: number;
    includedProjectCount: number;
    externalDependencyCount?: number;
    externalDependenciesReserved: boolean;
    /** True only when the package does not carry shared pools/links (legacy meaning). */
    sharedPoolsReserved: boolean;
    sharedResourcePoolCount?: number;
    sharedResourceCount?: number;
    resourceLinkCount?: number;
  };
  portfolios: PortfolioRecord[];
  programs: ProgramRecord[];
  memberships: PortfolioMembershipRecord[];
  externalDependencies?: ExternalDependencyRecord[];
  /** CHR-206-C: exported shared pools/resources/groups and explicit resource links. */
  resourcePools?: unknown[];
  sharedResources?: unknown[];
  poolResourceGroups?: unknown[];
  resourceLinks?: unknown[];
  projectRefs: ProjectRef[];
  /** Present only when mode === 'full'. Uses unknown to avoid coupling engine types circularly. */
  includedProjects: unknown[];
  integrity: {
    algorithm: 'sha256';
    digest: string;
  };
}

/** Request envelope for atomic multi-project transactions (CHR-206-A A3, extended in CHR-206-C). */
export interface CoordinatedProjectUpdate {
  projectId: string;
  expectedRevision: number;
  expectedLineage: string;
  project: unknown;
}

/** CHR-206-C: atomic pool metadata update inside a coordinated transaction. */
export interface CoordinatedPoolUpdate {
  poolId: string;
  expectedRevision: number;
  name?: string;
  description?: string;
  archived?: boolean;
}

/** CHR-206-C: atomic shared-resource update inside a coordinated transaction. */
export interface CoordinatedSharedResourceUpdate {
  resourceId: string;
  poolId: string;
  expectedRevision: number;
  name?: string;
  code?: string;
  capacityPct?: number | null;
  availability?: Array<{ start: number; end: number; capacityPct: number }>;
  rate?: number | null;
  rateTable?: Array<{ start: number; end: number; rate: number }>;
  costPerUnit?: number | null;
  currency?: string | null;
  unit?: string;
  status?: 'active' | 'suspended' | 'archived';
  active?: boolean;
  notes?: string;
}

export interface CoordinatedTransactionRequest {
  operationId: string;
  expectedStructureRevision?: number;
  expectedExternalLinksRevision?: number;
  expectedPoolsRevision?: number;
  expectedResourceLinksRevision?: number;
  updates?: CoordinatedProjectUpdate[];
  /** CHR-206-C: optional atomic pool / shared-resource mutations. */
  poolUpdates?: CoordinatedPoolUpdate[];
  sharedResourceUpdates?: CoordinatedSharedResourceUpdate[];
  /** True when the caller requires server-side global validation (automatically on with pool links). */
  validateGlobal?: boolean;
  /** Optional leveling context: refuses to apply if any shared resource still has residual excess. */
  requireZeroSharedExcess?: boolean;
  /** When true, server rejects proposals whose project payload tamper with assignments/cuts of protected tasks. */
  policy?: { protectedProjectIds?: string[]; protectedTaskKeys?: string[] };
  /** Optional server-side label for audit log. */
  label?: string;
  /** When true, stores a reversible before-snapshot so the entire coordinated batch can be undone atomically. */
  recordUndo?: boolean;
}

export interface CoordinatedTransactionResult {
  ok: true;
  operationId: string;
  replayed: boolean;
  committedAt: string;
  results: Array<{
    projectId: string;
    revision: number;
    lineage: string;
    updatedAt: string;
  }>;
  /** CHR-206-C: shared-pool mutations committed in the same transaction. */
  poolResults?: Array<{ poolId: string; revision: number }>;
  resourceResults?: Array<{ resourceId: string; revision: number }>;
  poolsRevision?: number;
  resourceLinksRevision?: number;
  /** CHR-206-C: server-side global verification summary (never trusted from the client). */
  verification?: {
    status: string;
    verifiedByServer: true;
    sharedExcessUnitMinutes: number;
    sharedOverloadedClockMinutes: number;
    sharedPeakExcessPct: number;
    localExcessUnitMinutes: number;
    issues: number;
  } | null;
}
