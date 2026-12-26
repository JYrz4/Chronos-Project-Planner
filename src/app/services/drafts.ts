import type { ActivityTableRow } from '../../../engine/tabular.js';
import type { ChronosProject, WorkCalendar } from '../../../engine/types.js';

const PREFIX = 'chronos-draft-v2:';
const LEGACY_KEY = 'chronos-emergency-draft-v1';

export interface TableDraft {
  rows: ActivityTableRow[];
  removedTaskIds: string[];
  creating: boolean;
  name: string;
  startDate: string;
  calendar: WorkCalendar;
}

export interface EmergencyDraft {
  project: ChronosProject;
  savedAt: string;
  storageKey: string;
  token: string;
  table?: TableDraft;
}

export class DraftJournal {
  private readonly writer = crypto.randomUUID();

  constructor(private readonly storage: Storage) {}

  write(project: ChronosProject, table?: TableDraft): EmergencyDraft {
    const storageKey = `${PREFIX}${this.writer}:${project.id}`;
    const entry: EmergencyDraft = {
      storageKey,
      token: crypto.randomUUID(),
      project,
      savedAt: new Date().toISOString(),
      ...(table ? { table } : {}),
    };
    this.storage.setItem(storageKey, JSON.stringify(entry));
    return entry;
  }

  read(storageKey: string): EmergencyDraft | null {
    const raw = this.storage.getItem(storageKey);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as EmergencyDraft;
      if (!parsed?.project?.id || typeof parsed.savedAt !== 'string') return null;
      if (storageKey === LEGACY_KEY) return { ...parsed, storageKey, token: parsed.savedAt };
      return storageKey === parsed.storageKey && typeof parsed.token === 'string' ? parsed : null;
    } catch { return null; }
  }

  list(): EmergencyDraft[] {
    const entries: EmergencyDraft[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (key && (key === LEGACY_KEY || key.startsWith(PREFIX))) {
        const draft = this.read(key);
        if (draft) entries.push(draft);
      }
    }
    return entries.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  clear(entry: EmergencyDraft): boolean {
    if (this.read(entry.storageKey)?.token !== entry.token) return false;
    this.storage.removeItem(entry.storageKey);
    return true;
  }

  advance(entry: EmergencyDraft, revision: number, lineage?: string): void {
    const newer = this.read(entry.storageKey);
    if (newer && newer.token !== entry.token && newer.project.revision === entry.project.revision) {
      newer.project.revision = revision;
      if (lineage) newer.project.lineage = lineage;
      this.storage.setItem(entry.storageKey, JSON.stringify(newer));
    }
  }
}
