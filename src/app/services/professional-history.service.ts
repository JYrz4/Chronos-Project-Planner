import { Injectable } from '@angular/core';
import {
  HISTORY_MAX_BYTES,
  HISTORY_MAX_STEPS,
  PlanHistoryStack,
  type PlanPatch,
} from '../../../engine/professional-history-stack.js';
import type { ProfessionalPlan } from '../../../engine/professional-types.js';
import type { ChronosProject } from '../../../engine/types.js';

export const GLOBAL_HISTORY_MAX_BYTES = 12 * 1024 * 1024;
export const GLOBAL_HISTORY_MAX_PROJECTS = 12;

interface ProjectHistoryEntry {
  stack: PlanHistoryStack;
  lineage: string | undefined;
  lastRevision: number | undefined;
  lastPlanRef: ProfessionalPlan | null;
  pendingPlanRef: ProfessionalPlan | null;
  lastTouchedAt: number;
}

export interface HistoryStatus {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  depth: { undo: number; redo: number; bytes: number };
  invalidatedReason: string | null;
}

/**
 * Root-scoped delta undo/redo service keyed by projectId + lineage + revision.
 * Survives route changes (/plan <-> /gestion <-> /reports) within the same project,
 * stays strictly isolated per project, enforces a global memory cap with LRU eviction,
 * and automatically invalidates stale history on external saves, 409 conflicts,
 * backup restores, lineage changes, or project deletion.
 */
@Injectable({ providedIn: 'root' })
export class ProfessionalHistoryService {
  private readonly entries = new Map<string, ProjectHistoryEntry>();
  private readonly lastInvalidation = new Map<string, string>();
  private touchSeq = 0;

  /**
   * Checks whether cached history still matches the current project identity, lineage,
   * revision, and plan reference. Automatically clears incompatible history.
   */
  ensureCoherent(project: ChronosProject | null): PlanHistoryStack | null {
    if (!project?.professionalPlan) return null;
    const entry = this.entries.get(project.id);
    if (!entry) return null;

    let reason: string | null = null;
    if (entry.lineage !== project.lineage) {
      reason = 'El historial de deshacer se reinició porque cambió el linaje del proyecto (restauración o sustitución).';
    } else if (entry.pendingPlanRef && project.professionalPlan === entry.pendingPlanRef) {
      // Internal save/undo/redo currently in flight: keep stack intact until syncAfterCommit/record.
      entry.lastTouchedAt = ++this.touchSeq;
      return entry.stack;
    } else if (entry.lastRevision !== undefined && project.revision !== undefined && entry.lastRevision !== project.revision) {
      reason = 'El historial de deshacer se reinició porque el proyecto recibió cambios externos desde otra vista o pestaña.';
    } else if (entry.lastPlanRef && entry.lastPlanRef !== project.professionalPlan) {
      reason = 'El historial de deshacer se reinició porque la planificación se actualizó fuera del editor.';
    }

    if (reason) {
      this.entries.delete(project.id);
      this.lastInvalidation.set(project.id, reason);
      return null;
    }
    entry.lastTouchedAt = ++this.touchSeq;
    return entry.stack;
  }

  consumeInvalidationNotice(projectId: string): string | null {
    const msg = this.lastInvalidation.get(projectId) ?? null;
    if (msg) this.lastInvalidation.delete(projectId);
    return msg;
  }

  beginInternalCommit(projectId: string, nextPlan: ProfessionalPlan): void {
    const entry = this.entries.get(projectId);
    if (entry) entry.pendingPlanRef = nextPlan;
  }

  cancelInternalCommit(projectId: string): void {
    const entry = this.entries.get(projectId);
    if (entry) entry.pendingPlanRef = null;
  }

  record(project: ChronosProject, patch: PlanPatch, savedPlan: ProfessionalPlan, savedRevision?: number, savedLineage?: string): void {
    if (!project.professionalPlan) return;
    const entry = this.entries.get(project.id) ?? {
      stack: new PlanHistoryStack(HISTORY_MAX_STEPS, HISTORY_MAX_BYTES),
      lineage: savedLineage ?? project.lineage,
      lastRevision: savedRevision ?? project.revision,
      lastPlanRef: savedPlan,
      pendingPlanRef: null,
      lastTouchedAt: ++this.touchSeq,
    };
    if (!this.entries.has(project.id)) this.entries.set(project.id, entry);
    else if (entry.lineage !== project.lineage || (entry.lastRevision !== undefined && project.revision !== undefined && entry.lastRevision !== project.revision)) {
      entry.stack.clear();
    }
    entry.stack.record(patch);
    entry.lineage = savedLineage ?? project.lineage;
    entry.lastRevision = savedRevision ?? project.revision;
    entry.lastPlanRef = savedPlan;
    entry.pendingPlanRef = null;
    entry.lastTouchedAt = ++this.touchSeq;
    this.lastInvalidation.delete(project.id);
    this.enforceGlobalLimits(project.id);
  }

  /** Updates expected revision/plan reference after a successful undo or redo commit. */
  syncAfterCommit(projectId: string, savedPlan: ProfessionalPlan, savedRevision?: number, savedLineage?: string): void {
    const entry = this.entries.get(projectId);
    if (!entry) return;
    entry.lastPlanRef = savedPlan;
    entry.lastRevision = savedRevision;
    entry.lineage = savedLineage;
    entry.pendingPlanRef = null;
    entry.lastTouchedAt = ++this.touchSeq;
  }

  status(project: ChronosProject | null): HistoryStatus {
    const stack = this.ensureCoherent(project);
    const invalidatedReason = project ? (this.lastInvalidation.get(project.id) ?? null) : null;
    if (!stack) {
      return {
        canUndo: false,
        canRedo: false,
        undoLabel: null,
        redoLabel: null,
        depth: { undo: 0, redo: 0, bytes: 0 },
        invalidatedReason,
      };
    }
    return {
      canUndo: stack.canUndo,
      canRedo: stack.canRedo,
      undoLabel: stack.undoLabel,
      redoLabel: stack.redoLabel,
      depth: stack.depth,
      invalidatedReason,
    };
  }

  invalidate(projectId: string, reason?: string): void {
    if (this.entries.delete(projectId) && reason) {
      this.lastInvalidation.set(projectId, reason);
    }
  }

  invalidateAll(reason?: string): void {
    if (reason) {
      for (const id of this.entries.keys()) this.lastInvalidation.set(id, reason);
    }
    this.entries.clear();
  }

  totalBytes(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.stack.depth.bytes;
    return total;
  }

  private enforceGlobalLimits(activeId: string): void {
    // Evict least-recently-used non-active projects first when exceeding count or byte budget.
    while (this.entries.size > GLOBAL_HISTORY_MAX_PROJECTS || this.totalBytes() > GLOBAL_HISTORY_MAX_BYTES) {
      const candidates = [...this.entries.entries()]
        .filter(([id]) => id !== activeId)
        .sort((a, b) => a[1].lastTouchedAt - b[1].lastTouchedAt);
      if (!candidates.length) break;
      this.entries.delete(candidates[0]![0]);
    }
  }
}
