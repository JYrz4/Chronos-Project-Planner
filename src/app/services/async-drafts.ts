import type { ChronosProject } from '../../../engine/types.js';
import type { EmergencyDraft, TableDraft } from './drafts.js';

const DRAFT_PREFIX = 'chronos-draft-v2:';
const LEGACY_DRAFT_KEY = 'chronos-emergency-draft-v1';
const LEGACY_OFFLINE_CACHE_KEY = 'chronos-offline-projects-v1';

const DB_NAME = 'chronos-drafts-v3';
const DB_VERSION = 1;
const STORE_DRAFTS = 'drafts';
const STORE_CACHE = 'offline_cache';
const CACHE_RECORD_KEY = 'projects';

/** Maximum UTF-16 code units allowed when falling back to synchronous localStorage. */
export const LOCAL_STORAGE_FALLBACK_MAX_CHARS = 1_000_000;

export type DraftBackendKind = 'indexeddb' | 'localstorage' | 'none';

export interface StoredDraftRecord extends EmergencyDraft {
  writer: string;
  projectId: string;
  revision: number | null;
  lineage: string | null;
}

export interface DraftBackend {
  putDraft(record: StoredDraftRecord): Promise<void>;
  getDraft(storageKey: string): Promise<StoredDraftRecord | null>;
  deleteDraft(storageKey: string): Promise<void>;
  listDrafts(): Promise<StoredDraftRecord[]>;
  putOfflineCache(projects: ChronosProject[]): Promise<void>;
  getOfflineCache(): Promise<ChronosProject[] | null>;
  close?(): void;
}

export interface DraftWriteOutcome {
  ok: boolean;
  backend: DraftBackendKind;
  cancelled?: boolean;
  quotaExceeded?: boolean;
  error?: unknown;
}

export interface DraftMigrationReport {
  migratedDraftKeys: string[];
  keptLegacyDraftKeys: string[];
  migratedOfflineCache: boolean;
}

export function isQuotaExceededError(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22;
  }
  if (error && typeof error === 'object' && 'name' in error) {
    const name = String((error as { name?: unknown }).name);
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
  }
  return String(error).includes('QuotaExceeded');
}

function isValidDraft(raw: unknown, expectedKey: string): raw is EmergencyDraft {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Partial<EmergencyDraft>;
  if (!candidate.project?.id || typeof candidate.savedAt !== 'string') return false;
  if (expectedKey === LEGACY_DRAFT_KEY) return true;
  return candidate.storageKey === expectedKey && typeof candidate.token === 'string';
}

function toStoredRecord(entry: EmergencyDraft, fallbackWriter = 'legacy'): StoredDraftRecord {
  const parts = entry.storageKey.startsWith(DRAFT_PREFIX)
    ? entry.storageKey.slice(DRAFT_PREFIX.length).split(':')
    : [];
  const writer = parts.length >= 2 && parts[0] ? parts[0] : fallbackWriter;
  return {
    ...entry,
    writer,
    projectId: entry.project.id,
    revision: typeof entry.project.revision === 'number' ? entry.project.revision : null,
    lineage: typeof entry.project.lineage === 'string' ? entry.project.lineage : null,
  };
}

function readLegacyDraft(storage: Storage, key: string): EmergencyDraft | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidDraft(parsed, key)) return null;
    if (key === LEGACY_DRAFT_KEY) {
      const legacy = parsed as EmergencyDraft;
      return { ...legacy, storageKey: key, token: legacy.savedAt };
    }
    return parsed;
  } catch {
    return null;
  }
}

export class IndexedDbDraftBackend implements DraftBackend {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB no disponible en este entorno.'));
        return;
      }
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
          const store = db.createObjectStore(STORE_DRAFTS, { keyPath: 'storageKey' });
          store.createIndex('projectId', 'projectId', { unique: false });
          store.createIndex('savedAt', 'savedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_CACHE)) {
          db.createObjectStore(STORE_CACHE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error ?? new Error('No se pudo abrir la base IndexedDB de borradores.'));
      };
      req.onblocked = () => {
        this.dbPromise = null;
        reject(new Error('La base IndexedDB de borradores está bloqueada por otra pestaña.'));
      };
    });
    return this.dbPromise;
  }

  private runTx<T>(
    storeName: string,
    mode: IDBTransactionMode,
    executor: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    return this.open().then((db) => new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      let req: IDBRequest<T>;
      let value: T;
      let hasValue = false;
      try {
        tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        req = executor(store);
      } catch (err) {
        reject(err);
        return;
      }
      req.onsuccess = () => {
        value = req.result;
        hasValue = true;
      };
      req.onerror = () => {
        // Let tx.onabort/tx.onerror carry the definitive rejection.
      };
      tx.oncomplete = () => resolve(hasValue ? value : (undefined as T));
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error('Error en la transacción IndexedDB.'));
      tx.onabort = () => reject(tx.error ?? req.error ?? new Error('Transacción IndexedDB abortada.'));
    }));
  }

  async putDraft(record: StoredDraftRecord): Promise<void> {
    await this.runTx(STORE_DRAFTS, 'readwrite', (store) => store.put(record));
  }

  async getDraft(storageKey: string): Promise<StoredDraftRecord | null> {
    const result = await this.runTx<StoredDraftRecord | undefined>(
      STORE_DRAFTS,
      'readonly',
      (store) => store.get(storageKey),
    );
    return result ?? null;
  }

  async deleteDraft(storageKey: string): Promise<void> {
    await this.runTx(STORE_DRAFTS, 'readwrite', (store) => store.delete(storageKey));
  }

  async listDrafts(): Promise<StoredDraftRecord[]> {
    const rows = await this.runTx<StoredDraftRecord[]>(
      STORE_DRAFTS,
      'readonly',
      (store) => store.getAll(),
    );
    return Array.isArray(rows) ? rows : [];
  }

  async putOfflineCache(projects: ChronosProject[]): Promise<void> {
    await this.runTx(STORE_CACHE, 'readwrite', (store) =>
      store.put({ key: CACHE_RECORD_KEY, savedAt: new Date().toISOString(), projects }));
  }

  async getOfflineCache(): Promise<ChronosProject[] | null> {
    const row = await this.runTx<{ key: string; projects?: ChronosProject[] } | undefined>(
      STORE_CACHE,
      'readonly',
      (store) => store.get(CACHE_RECORD_KEY),
    );
    return row && Array.isArray(row.projects) ? row.projects : null;
  }

  close(): void {
    const pending = this.dbPromise;
    this.dbPromise = null;
    if (pending) void pending.then((db) => db.close()).catch(() => undefined);
  }
}

export class MemoryDraftBackend implements DraftBackend {
  private readonly drafts = new Map<string, StoredDraftRecord>();
  private cache: ChronosProject[] | null = null;

  async putDraft(record: StoredDraftRecord): Promise<void> {
    this.drafts.set(record.storageKey, structuredClone(record));
  }

  async getDraft(storageKey: string): Promise<StoredDraftRecord | null> {
    const found = this.drafts.get(storageKey);
    return found ? structuredClone(found) : null;
  }

  async deleteDraft(storageKey: string): Promise<void> {
    this.drafts.delete(storageKey);
  }

  async listDrafts(): Promise<StoredDraftRecord[]> {
    return [...this.drafts.values()].map((item) => structuredClone(item));
  }

  async putOfflineCache(projects: ChronosProject[]): Promise<void> {
    this.cache = structuredClone(projects);
  }

  async getOfflineCache(): Promise<ChronosProject[] | null> {
    return this.cache ? structuredClone(this.cache) : null;
  }
}

export class AsyncDraftJournal {
  private readonly writer: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly cancelledTokens = new Set<string>();
  private readonly latestTokens = new Map<string, string>();
  private readonly writeOutcomes = new Map<string, Promise<DraftWriteOutcome>>();
  private readonly writeOrder = new Map<string, number>();
  private cacheQueue: Promise<void> = Promise.resolve();
  private cacheGeneration = 0;
  private seq = 0;
  private activeDraftWrites = 0;
  private migrationPromise: Promise<DraftMigrationReport> | null = null;
  private readonly pendingListeners = new Set<(count: number) => void>();

  constructor(
    private readonly backend: DraftBackend,
    private readonly legacyStorage: Storage | null = null,
    private readonly fallbackMaxChars = LOCAL_STORAGE_FALLBACK_MAX_CHARS,
    writerId?: string,
  ) {
    this.writer = writerId ?? crypto.randomUUID();
  }

  onPendingChange(listener: (count: number) => void): () => void {
    this.pendingListeners.add(listener);
    return () => this.pendingListeners.delete(listener);
  }

  pendingWritesCount(): number {
    return this.activeDraftWrites;
  }

  private bumpActive(delta: number): void {
    this.activeDraftWrites = Math.max(0, this.activeDraftWrites + delta);
    for (const listener of this.pendingListeners) listener(this.activeDraftWrites);
  }

  private enqueue<T>(storageKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(storageKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.queues.set(storageKey, next);
    const cleanup = () => {
      if (this.queues.get(storageKey) === next) this.queues.delete(storageKey);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  /**
   * Synchronously creates the draft envelope and queues durable persistence.
   * Callers must keep status as 'protecting' until waitForWrite(entry.token) resolves ok: true.
   */
  stage(project: ChronosProject, table?: TableDraft): { entry: EmergencyDraft; persisted: Promise<DraftWriteOutcome> } {
    const storageKey = `${DRAFT_PREFIX}${this.writer}:${project.id}`;
    const token = crypto.randomUUID();
    const entry: EmergencyDraft = {
      storageKey,
      token,
      project,
      savedAt: new Date().toISOString(),
      ...(table ? { table } : {}),
    };
    const record = toStoredRecord(entry, this.writer);
    this.latestTokens.set(storageKey, token);
    this.writeOrder.set(token, ++this.seq);
    this.bumpActive(1);

    const persisted = this.enqueue<DraftWriteOutcome>(storageKey, async () => {
      if (this.cancelledTokens.has(token) || this.latestTokens.get(storageKey) !== token) {
        this.cancelledTokens.delete(token);
        return { ok: true, backend: 'none', cancelled: true };
      }
      try {
        await this.backend.putDraft(record);
        return { ok: true, backend: 'indexeddb' };
      } catch (idbError) {
        // Attempt bounded fallback to localStorage only when safe to serialize synchronously.
        if (this.legacyStorage) {
          let serialized: string | null = null;
          try {
            serialized = JSON.stringify(entry);
          } catch {
            serialized = null;
          }
          if (serialized !== null && serialized.length <= this.fallbackMaxChars) {
            try {
              this.legacyStorage.setItem(storageKey, serialized);
              const verify = readLegacyDraft(this.legacyStorage, storageKey);
              if (verify?.token === entry.token) {
                return { ok: true, backend: 'localstorage' };
              }
            } catch (lsError) {
              return {
                ok: false,
                backend: 'none',
                quotaExceeded: isQuotaExceededError(lsError) || isQuotaExceededError(idbError),
                error: lsError,
              };
            }
          }
        }
        return {
          ok: false,
          backend: 'none',
          quotaExceeded: isQuotaExceededError(idbError),
          error: idbError,
        };
      }
    }).finally(() => {
      this.bumpActive(-1);
    });

    this.writeOutcomes.set(token, persisted);
    if (this.writeOutcomes.size > 100) {
      const oldest = this.writeOutcomes.keys().next().value;
      if (oldest && oldest !== token) this.writeOutcomes.delete(oldest);
    }
    return { entry, persisted };
  }

  waitForWrite(token: string): Promise<DraftWriteOutcome | null> {
    return this.writeOutcomes.get(token) ?? Promise.resolve(null);
  }

  async read(storageKey: string): Promise<EmergencyDraft | null> {
    return this.enqueue(storageKey, async () => {
      try {
        const stored = await this.backend.getDraft(storageKey);
        if (stored && isValidDraft(stored, storageKey)) return stored;
      } catch {
        // Fall through to legacy localStorage check.
      }
      return this.legacyStorage ? readLegacyDraft(this.legacyStorage, storageKey) : null;
    });
  }

  /**
   * Migrates legacy localStorage drafts and offline cache into IndexedDB.
   * Legacy keys are deleted ONLY after verified readback from the committed IDB transaction.
   */
  migrateLegacy(): Promise<DraftMigrationReport> {
    if (this.migrationPromise) return this.migrationPromise;
    this.migrationPromise = this.performMigration();
    return this.migrationPromise;
  }

  private async performMigration(): Promise<DraftMigrationReport> {
    const report: DraftMigrationReport = {
      migratedDraftKeys: [],
      keptLegacyDraftKeys: [],
      migratedOfflineCache: false,
    };
    const storage = this.legacyStorage;
    if (!storage) return report;

    const draftKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && (key === LEGACY_DRAFT_KEY || key.startsWith(DRAFT_PREFIX))) {
        draftKeys.push(key);
      }
    }

    for (const key of draftKeys) {
      const legacy = readLegacyDraft(storage, key);
      if (!legacy) {
        report.keptLegacyDraftKeys.push(key);
        continue;
      }
      try {
        await this.enqueue(key, async () => {
          const existing = await this.backend.getDraft(key);
          if (!existing || existing.token === legacy.token || legacy.savedAt > existing.savedAt) {
            await this.backend.putDraft(toStoredRecord(legacy));
          }
          const verified = await this.backend.getDraft(key);
          const expectedToken = existing && existing.savedAt > legacy.savedAt && existing.token !== legacy.token
            ? existing.token
            : legacy.token;
          if (!verified || verified.token !== expectedToken || verified.project.id !== legacy.project.id) {
            throw new Error('La lectura de verificación en IndexedDB no coincide con el borrador migrado.');
          }
          storage.removeItem(key);
          report.migratedDraftKeys.push(key);
        });
      } catch {
        report.keptLegacyDraftKeys.push(key);
      }
    }

    let rawCache: string | null = null;
    try {
      rawCache = storage.getItem(LEGACY_OFFLINE_CACHE_KEY);
    } catch {
      rawCache = null;
    }
    if (rawCache) {
      try {
        const parsed = JSON.parse(rawCache) as unknown;
        if (Array.isArray(parsed)) {
          const legacyProjects = parsed as ChronosProject[];
          const existingCache = await this.backend.getOfflineCache();
          let target: ChronosProject[] | null = existingCache;
          if (!existingCache || (existingCache.length === 0 && legacyProjects.length > 0)) {
            target = legacyProjects;
            await this.backend.putOfflineCache(target);
          } else if (legacyProjects.length > 0) {
            const existingIds = new Set(existingCache.map((p) => p?.id).filter(Boolean));
            const missing = legacyProjects.filter((p) => p?.id && !existingIds.has(p.id));
            if (missing.length > 0) {
              target = [...existingCache, ...missing];
              await this.backend.putOfflineCache(target);
            }
          }
          const verified = await this.backend.getOfflineCache();
          const verifiedIds = new Set((verified ?? []).map((p) => p?.id).filter(Boolean));
          const allLegacyVerified = legacyProjects.every((p) => !p?.id || verifiedIds.has(p.id));
          if (verified && Array.isArray(verified) && allLegacyVerified && (!target || verified.length >= target.length)) {
            storage.removeItem(LEGACY_OFFLINE_CACHE_KEY);
            report.migratedOfflineCache = true;
          }
        }
      } catch {
        // Keep legacy cache untouched until migration succeeds cleanly.
      }
    }

    return report;
  }

  async list(): Promise<EmergencyDraft[]> {
    await this.migrateLegacy();
    const byKey = new Map<string, EmergencyDraft>();
    try {
      const stored = await this.backend.listDrafts();
      for (const item of stored) {
        if (item?.storageKey && isValidDraft(item, item.storageKey)) {
          byKey.set(item.storageKey, item);
        }
      }
    } catch {
      // IndexedDB unavailable; still return any legacy drafts from localStorage.
    }
    if (this.legacyStorage) {
      for (let i = 0; i < this.legacyStorage.length; i++) {
        const key = this.legacyStorage.key(i);
        if (!key || (key !== LEGACY_DRAFT_KEY && !key.startsWith(DRAFT_PREFIX))) continue;
        const legacy = readLegacyDraft(this.legacyStorage, key);
        if (!legacy) continue;
        const current = byKey.get(key);
        if (!current || legacy.savedAt > current.savedAt) {
          byKey.set(key, legacy);
        }
      }
    }
    return [...byKey.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async clear(entry: EmergencyDraft): Promise<boolean> {
    this.cancelledTokens.add(entry.token);
    return this.enqueue(entry.storageKey, async () => {
      const currentLatest = this.latestTokens.get(entry.storageKey);
      if (currentLatest && currentLatest !== entry.token) {
        // A newer edit superseded this token; never erase the newer draft.
        return false;
      }
      let cleared = false;
      let existingIdb: StoredDraftRecord | null = null;
      try {
        existingIdb = await this.backend.getDraft(entry.storageKey);
      } catch {
        existingIdb = null;
      }
      if (existingIdb) {
        const storedOrder = this.writeOrder.get(existingIdb.token);
        const entryOrder = this.writeOrder.get(entry.token);
        const supersededSameTab = storedOrder !== undefined && entryOrder !== undefined && storedOrder < entryOrder;
        if (existingIdb.token !== entry.token && !supersededSameTab) return false;
        await this.backend.deleteDraft(entry.storageKey);
        this.writeOrder.delete(existingIdb.token);
        cleared = true;
      }
      if (this.legacyStorage) {
        const legacy = readLegacyDraft(this.legacyStorage, entry.storageKey);
        if (legacy && legacy.token === entry.token) {
          this.legacyStorage.removeItem(entry.storageKey);
          cleared = true;
        } else if (!existingIdb && legacy && legacy.token !== entry.token) {
          return false;
        }
      }
      // If the write was cancelled before reaching IndexedDB, treat it as cleanly cleared.
      if (!existingIdb && !cleared && (!currentLatest || currentLatest === entry.token)) {
        cleared = true;
      }
      if (cleared && this.latestTokens.get(entry.storageKey) === entry.token) {
        this.latestTokens.delete(entry.storageKey);
      }
      this.writeOrder.delete(entry.token);
      return cleared;
    });
  }

  /**
   * Advances revision/lineage of a newer draft staged for the same storageKey when an earlier
   * save commits, preventing self-conflict without overwriting newer user edits.
   */
  async advance(entry: EmergencyDraft, revision: number, lineage?: string): Promise<boolean> {
    return this.enqueue(entry.storageKey, async () => {
      const baseRevision = entry.project.revision;
      const baseLineage = entry.project.lineage ?? undefined;
      let updated = false;
      try {
        const newer = await this.backend.getDraft(entry.storageKey);
        if (
          newer &&
          newer.token !== entry.token &&
          newer.project.revision === baseRevision &&
          (newer.project.lineage ?? undefined) === baseLineage
        ) {
          const next: StoredDraftRecord = {
            ...newer,
            revision,
            lineage: lineage ?? newer.lineage,
            project: {
              ...newer.project,
              revision,
              ...(lineage ? { lineage } : {}),
            },
          };
          await this.backend.putDraft(next);
          updated = true;
        }
      } catch {
        // Also try fallback localStorage below.
      }
      if (this.legacyStorage) {
        const legacy = readLegacyDraft(this.legacyStorage, entry.storageKey);
        if (
          legacy &&
          legacy.token !== entry.token &&
          legacy.project.revision === baseRevision &&
          (legacy.project.lineage ?? undefined) === baseLineage
        ) {
          const nextLegacy: EmergencyDraft = {
            ...legacy,
            project: {
              ...legacy.project,
              revision,
              ...(lineage ? { lineage } : {}),
            },
          };
          try {
            const serialized = JSON.stringify(nextLegacy);
            if (serialized.length <= this.fallbackMaxChars) {
              this.legacyStorage.setItem(entry.storageKey, serialized);
              updated = true;
            }
          } catch {
            // Do not crash post-save acknowledgement if fallback quota is exhausted.
          }
        }
      }
      return updated;
    });
  }

  /** Persists the offline project snapshot asynchronously outside localStorage. */
  saveOfflineCache(projects: ChronosProject[]): Promise<boolean> {
    const gen = ++this.cacheGeneration;
    const task = this.cacheQueue.catch(() => undefined).then(async () => {
      if (gen !== this.cacheGeneration) return true;
      try {
        await this.backend.putOfflineCache(projects);
        return true;
      } catch {
        return false;
      }
    });
    this.cacheQueue = task.then(() => undefined);
    return task;
  }

  async loadOfflineCache(): Promise<ChronosProject[] | null> {
    await this.migrateLegacy();
    try {
      const cached = await this.backend.getOfflineCache();
      if (cached) return cached;
    } catch {
      // Fall through to legacy localStorage read if IDB is unavailable.
    }
    if (!this.legacyStorage) return null;
    try {
      const raw = this.legacyStorage.getItem(LEGACY_OFFLINE_CACHE_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return Array.isArray(parsed) ? (parsed as ChronosProject[]) : null;
    } catch {
      return null;
    }
  }
}
