import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import type { ChronosProject } from '../engine/types.js';
import {
  AsyncDraftJournal,
  LOCAL_STORAGE_FALLBACK_MAX_CHARS,
  MemoryDraftBackend,
  type DraftBackend,
  type StoredDraftRecord,
} from '../src/app/services/async-drafts.js';

function createMemoryStorage(): Storage & { data: Map<string, string>; failWrites: boolean } {
  const data = new Map<string, string>();
  const storage = {
    data,
    failWrites: false,
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(k: string) { return data.get(k) ?? null; },
    key(i: number) { return [...data.keys()][i] ?? null; },
    removeItem(k: string) { data.delete(k); },
    setItem(k: string, v: string) {
      if (storage.failWrites) throw new DOMException('Cuota llena simulada', 'QuotaExceededError');
      data.set(k, v);
    },
  };
  return storage;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('CHR-204-P (C) · AsyncDraftJournal IndexedDB, migración y carreras', () => {
  it('persiste borradores de forma asíncrona, rastrea escrituras pendientes y limpia solo el token exacto', async () => {
    const inner = new MemoryDraftBackend();
    let gate = deferred();
    let entered = deferred();
    const backend: DraftBackend = {
      ...inner,
      putDraft: async (record: StoredDraftRecord) => {
        entered.resolve();
        await gate.promise;
        await inner.putDraft(record);
      },
      getDraft: (k) => inner.getDraft(k),
      deleteDraft: (k) => inner.deleteDraft(k),
      listDrafts: () => inner.listDrafts(),
      putOfflineCache: (p) => inner.putOfflineCache(p),
      getOfflineCache: () => inner.getOfflineCache(),
    };
    const journal = new AsyncDraftJournal(backend, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'tab-a');
    const p1 = { ...createQuickGanttProject('P1', '2026-11-02', [{ title: 'A', durationDays: 2 }]), revision: 1 };
    const staged1 = journal.stage(p1);
    assert.equal(journal.pendingWritesCount(), 1, 'Debe reportar escritura en vuelo para beforeunload');

    const storedBeforeCommit = await inner.getDraft(staged1.entry.storageKey);
    assert.equal(storedBeforeCommit, null, 'No debe estar confirmado antes de que termine la transacción');

    await entered.promise;
    gate.resolve();
    const out1 = await staged1.persisted;
    assert.equal(out1.ok, true);
    assert.equal(out1.backend, 'indexeddb');
    assert.equal(journal.pendingWritesCount(), 0);

    // Stage edit 2 and try clearing edit 1: edit 2 must survive!
    gate = deferred();
    entered = deferred();
    const p2 = { ...p1, name: 'P1 editado' };
    const staged2 = journal.stage(p2);
    await entered.promise;
    gate.resolve();
    await staged2.persisted;

    const clearedOld = await journal.clear(staged1.entry);
    assert.equal(clearedOld, false, 'Limpiar un token antiguo no debe borrar un borrador posterior');
    const readback = await journal.read(staged2.entry.storageKey);
    assert.equal(readback?.project.name, 'P1 editado');

    const advanced = await journal.advance(staged1.entry, 2, 'lin-2');
    assert.equal(advanced, true);
    const afterAdvance = await journal.read(staged2.entry.storageKey);
    assert.equal(afterAdvance?.project.revision, 2);
    assert.equal(afterAdvance?.project.lineage, 'lin-2');
    assert.equal(afterAdvance?.project.name, 'P1 editado');

    assert.equal(await journal.clear(staged2.entry), true);
    assert.equal(await journal.read(staged2.entry.storageKey), null);
  });

  it('cancela una escritura asíncrona lenta si SQLite confirmó y ya se llamó a clear()', async () => {
    const inner = new MemoryDraftBackend();
    const firstGate = deferred();
    const firstEntered = deferred();
    let firstPutSeen = false;
    const backend: DraftBackend = {
      putDraft: async (record) => {
        if (!firstPutSeen) {
          firstPutSeen = true;
          firstEntered.resolve();
          await firstGate.promise;
        }
        await inner.putDraft(record);
      },
      getDraft: (k) => inner.getDraft(k),
      deleteDraft: (k) => inner.deleteDraft(k),
      listDrafts: () => inner.listDrafts(),
      putOfflineCache: (p) => inner.putOfflineCache(p),
      getOfflineCache: () => inner.getOfflineCache(),
    };
    const journal = new AsyncDraftJournal(backend, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'tab-race');
    const p1 = { ...createQuickGanttProject('Race', '2026-11-02', [{ title: 'A', durationDays: 1 }]), revision: 3 };
    const s1 = journal.stage(p1);
    await firstEntered.promise;
    const s2 = journal.stage({ ...p1, name: 'Race 2' });
    const clear2 = journal.clear(s2.entry);
    firstGate.resolve();
    const [out1, out2, cleared2] = await Promise.all([s1.persisted, s2.persisted, clear2]);
    assert.equal(out1.ok, true, 's1 ya estaba en curso y terminó limpiamente antes de que s2 se ejecutara');
    assert.equal(out2.cancelled, true, 's2 limpiado antes de escribirse debe cancelarse');
    assert.equal(cleared2, true);
    assert.equal(await inner.getDraft(s1.entry.storageKey), null, 'clear(s2) debe esperar a que termine s1 y eliminar s1 obsoleto');
  });

  it('migra borradores y caché heredados de localStorage y borra el origen solo tras verificación', async () => {
    const ls = createMemoryStorage();
    const pLegacy = createQuickGanttProject('Heredado V2', '2026-11-02', [{ title: 'T1', durationDays: 2 }]);
    const keyV2 = `chronos-draft-v2:old-tab:${pLegacy.id}`;
    ls.setItem(keyV2, JSON.stringify({
      storageKey: keyV2,
      token: 'tok-legacy-v2',
      savedAt: '2026-12-01T10:00:00.000Z',
      project: pLegacy,
    }));
    const pV1 = createQuickGanttProject('Heredado V1', '2026-11-02', [{ title: 'T0', durationDays: 1 }]);
    ls.setItem('chronos-emergency-draft-v1', JSON.stringify({
      savedAt: '2026-11-30T10:00:00.000Z',
      project: pV1,
    }));
    ls.setItem('chronos-offline-projects-v1', JSON.stringify([pLegacy]));

    // Case 1: Backend fails readback -> legacy keys MUST stay intact!
    const failingInner = new MemoryDraftBackend();
    const brokenReadback: DraftBackend = {
      putDraft: (r) => failingInner.putDraft(r),
      getDraft: async () => null,
      deleteDraft: (k) => failingInner.deleteDraft(k),
      listDrafts: () => failingInner.listDrafts(),
      putOfflineCache: (p) => failingInner.putOfflineCache(p),
      getOfflineCache: async () => null,
    };
    const journalBroken = new AsyncDraftJournal(brokenReadback, ls, LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'mig-fail');
    const reportFail = await journalBroken.migrateLegacy();
    assert.equal(reportFail.migratedDraftKeys.length, 0);
    assert.equal(reportFail.keptLegacyDraftKeys.length, 2);
    assert.equal(reportFail.migratedOfflineCache, false);
    assert.ok(ls.getItem(keyV2), 'La clave heredada v2 debe conservarse si falla la verificación');
    assert.ok(ls.getItem('chronos-emergency-draft-v1'), 'La clave heredada v1 debe conservarse si falla la verificación');
    assert.ok(ls.getItem('chronos-offline-projects-v1'), 'La caché offline heredada debe conservarse si falla la verificación');

    // Case 2: Healthy backend -> migrates, verifies readback, then removes legacy keys
    const healthy = new MemoryDraftBackend();
    const journalOk = new AsyncDraftJournal(healthy, ls, LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'mig-ok');
    const list = await journalOk.list();
    assert.equal(list.length, 2);
    assert.equal(list[0]?.project.name, 'Heredado V2');
    assert.equal(list[1]?.project.name, 'Heredado V1');
    assert.equal(ls.getItem(keyV2), null, 'Debe borrar clave heredada solo tras verificar lectura en IDB');
    assert.equal(ls.getItem('chronos-emergency-draft-v1'), null);
    assert.equal(ls.getItem('chronos-offline-projects-v1'), null);

    const cache = await journalOk.loadOfflineCache();
    assert.equal(cache?.length, 1);
    assert.equal(cache?.[0]?.name, 'Heredado V2');
  });

  it('maneja QuotaExceededError en IDB con respaldo acotado y aislamiento entre pestañas', async () => {
    const ls = createMemoryStorage();
    const quotaBackend: DraftBackend = {
      putDraft: async () => { throw new DOMException('Cuota IDB excedida', 'QuotaExceededError'); },
      getDraft: async () => null,
      deleteDraft: async () => undefined,
      listDrafts: async () => [],
      putOfflineCache: async () => { throw new DOMException('Cuota IDB excedida', 'QuotaExceededError'); },
      getOfflineCache: async () => null,
    };

    // Small payload falls back to localStorage cleanly
    const journalSmall = new AsyncDraftJournal(quotaBackend, ls, 50_000, 'tab-fb');
    const pSmall = createQuickGanttProject('Pequeño', '2026-11-02', [{ title: 'A', durationDays: 1 }]);
    const smallOut = await journalSmall.stage(pSmall).persisted;
    assert.equal(smallOut.ok, true);
    assert.equal(smallOut.backend, 'localstorage');
    assert.equal((await journalSmall.list()).length, 1);

    // Oversized payload skips localStorage fallback and surfaces quota failure cleanly
    const journalBig = new AsyncDraftJournal(quotaBackend, ls, 200, 'tab-big');
    const pBig = createQuickGanttProject('Grande', '2026-11-02', [{ title: 'X'.repeat(500), durationDays: 1 }]);
    const bigOut = await journalBig.stage(pBig).persisted;
    assert.equal(bigOut.ok, false);
    assert.equal(bigOut.backend, 'none');
    assert.equal(bigOut.quotaExceeded, true);

    // Both failing -> explicit quotaExceeded failure
    ls.failWrites = true;
    const bothOut = await journalSmall.stage(pSmall).persisted;
    assert.equal(bothOut.ok, false);
    assert.equal(bothOut.quotaExceeded, true);

    // Cross-tab isolation: Tab 1 clearing its draft never removes Tab 2's draft
    const shared = new MemoryDraftBackend();
    const tab1 = new AsyncDraftJournal(shared, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'tab-1');
    const tab2 = new AsyncDraftJournal(shared, createMemoryStorage(), LOCAL_STORAGE_FALLBACK_MAX_CHARS, 'tab-2');
    const proj: ChronosProject = createQuickGanttProject('Compartido', '2026-11-02', [{ title: 'A', durationDays: 1 }]);
    const d1 = tab1.stage(proj);
    const d2 = tab2.stage({ ...proj, name: 'Tab 2' });
    await Promise.all([d1.persisted, d2.persisted]);
    assert.equal((await tab1.list()).length, 2);
    assert.equal(await tab1.clear(d1.entry), true);
    const remaining = await tab2.list();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.project.name, 'Tab 2');
  });
});
