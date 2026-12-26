import type { Interval, ProfessionalPlan } from './professional-types.js';

export const MAX_MINOR = 100_000_000_000;
export const EXECUTION_STATES = ['pending', 'active', 'blocked', 'done'] as const;
export const COST_TYPES = ['work', 'fixed', 'equipment', 'facility', 'material', 'service'] as const;
export type ExecutionState = typeof EXECUTION_STATES[number];
export type CostType = typeof COST_TYPES[number];

export interface Budget { taskId: string; total: number | null; fixed: number | null; source: string }
export interface Rate { resourceId: string; from: number; amount: number; source: string }
export interface Commitment { id: string; taskId: string; at: number; amount: number; description: string }
interface Entry {
  id: string;
  taskId: string;
  at: number;
  recordedAt: string;
  replaces: string | null;
  source: string;
}
export type ExecutionEntry = Entry & (
  | { kind: 'progress'; physical: number; state: ExecutionState; actualStart: number | null; actualFinish: number | null }
  | { kind: 'work'; minutes: number; resourceId: string | null }
  | { kind: 'cost'; amount: number; costType: CostType; commitmentId: string | null; resourceId: string | null }
  | { kind: 'remaining'; work: number | null; duration: number | null }
);
export interface BaselineEntry extends Interval {
  taskId: string;
  budget: number | null;
  plannedCost: number | null;
  work: number | null;
  working: number | null;
  segments: Interval[];
}
export interface EconomicBaseline {
  id: string;
  name: string;
  capturedAt: string;
  currency: string;
  plan: ProfessionalPlan;
  budgets: Budget[];
  rates: Rate[];
  entries: BaselineEntry[];
}
export interface ChecklistItem { id: string; title: string; done: boolean }
export interface Deliverable { id: string; title: string; criteria: string; accepted: boolean; source?: string }
export interface TaskDetails { taskId: string; notes: string; checklist: ChecklistItem[]; deliverables: Deliverable[] }
export interface Risk {
  id: string; description: string; category: string; probability: number; impact: number; owner: string;
  prevention: string; contingency: string; reviewAt: number | null; state: 'open' | 'mitigated' | 'closed'; taskIds: string[]; source?: string;
}
export interface Issue {
  id: string; description: string; at: number; owner: string; severity: number; delay: number | null;
  cost: number | null; action: string; state: 'open' | 'closed'; taskIds: string[]; source?: string;
}
export interface ChangeRequest {
  id: string; before: string; proposal: string; reason: string; impact: string;
  decision: 'pending' | 'approved' | 'rejected'; at: number; taskIds: string[]; issueId?: string; decisionAt?: string;
}
export interface Forecast {
  asOf: number;
  approvedAt: string;
  /** Forecast of pending execution. Actual dates and the scheduling plan are retained separately. */
  entries: Array<Interval & { taskId: string }>;
  finish: number;
}
export interface ScenarioEvent {
  id: string;
  at: number;
  description: string;
  kind: 'absence' | 'delay' | 'breakdown' | 'cost' | 'scope' | 'deadline' | 'dependency' | 'resource' | 'duration' | 'completion';
  target: string;
}
export interface ComparisonSnapshot {
  start: number; finish: number | null; estimated: number | null; actual: number | null;
  pendingWork: number | null; currency: string; timeZone: string;
  milestones: Array<{ taskId: string; name: string; at: number }>;
  excessMinutes: number | null; risks: number; issues: number;
}
export interface Scenario {
  clock: number;
  origin: { projectId: string; name: string; revision: number; lineage: string; baselineId: string | null; summary: ComparisonSnapshot } | null;
  events: ScenarioEvent[];
}
export interface Management {
  version: 1;
  currency: string;
  statusAt: number;
  portfolio: { program: string; group: string; priority: number; deadline: number | null };
  budgets: Budget[];
  rates: Rate[];
  commitments: Commitment[];
  execution: ExecutionEntry[];
  baselines: EconomicBaseline[];
  activeBaselineId: string | null;
  details: TaskDetails[];
  riskThresholds: { medium: number; high: number };
  risks: Risk[];
  issues: Issue[];
  changes: ChangeRequest[];
  forecast: Forecast | null;
  scenario: Scenario | null;
}
export function newManagement(statusAt: number, currency: string): Management {
  return {
    version: 1, currency, statusAt, portfolio: { program: '', group: '', priority: 50, deadline: null },
    budgets: [], rates: [], commitments: [], execution: [], baselines: [], activeBaselineId: null, details: [],
    riskThresholds: { medium: 6, high: 15 }, risks: [], issues: [], changes: [], forecast: null, scenario: null,
  };
}
