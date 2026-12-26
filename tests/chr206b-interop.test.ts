// CHR-206-B — Honest MSPDI interoperability investigation.
//
// MSPDI (Microsoft Project XML) is a single-project format. Chronos must not invent non-standard
// XML elements to smuggle cross-project links: MSPDI only carries each project's own plan, and the
// canonical transport for persistent external dependencies is the chronos-portfolio/v1 package.
// These tests pin down that behaviour on both directions (import and export).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { emptyMinuteTask, type MinuteCalendar } from '../engine/professional-types.js';
import { exportMspdiXml, importMspdiProject } from '../engine/mspdi.js';
import { parseSafeXml } from '../engine/mspdi-xml.js';
import type { ChronosProject } from '../engine/types.js';
import { validateProjectPayload } from '../engine/validation.js';
import { ChronosDatabase } from '../server/db.js';

function cal8(id = 'cal8'): MinuteCalendar {
  return {
    id, name: 'Jornada 8h',
    week: [[], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], [{ start: 480, end: 1020 }], []],
    exceptions: [],
  };
}

function seedProject(db: ChronosDatabase, id: string, taskIds: string[]): ChronosProject {
  const base = createMinuteProject(id, '2026-01-05T08:00', 'UTC');
  const tasks = taskIds.map((t) => emptyMinuteTask(t, t, 240));
  const project: ChronosProject = {
    ...base,
    id,
    code: id.toUpperCase(),
    name: id,
    professionalPlan: {
      ...base.professionalPlan!,
      timeZone: 'UTC',
      calendars: [cal8()],
      calendarId: 'cal8',
      tasks,
      dependencies: tasks.length >= 2 ? [{ id: 'd-int', predecessorId: tasks[0]!.id, successorId: tasks[1]!.id, type: 'FS', lag: 0, basis: 'working' }] : [],
      resources: [],
    },
  };
  assert.equal(validateProjectPayload(project).ok, true);
  return db.upsertProject(project);
}

describe('CHR-206-B · Interoperabilidad MSPDI honesta (sin etiquetas XML inventadas)', () => {
  it('importar MSPDI con <CrossProject>1</CrossProject> lo declara no representable y no crea enlaces externos', () => {
    const fixture = fs.readFileSync(path.resolve('tests/fixtures/mspdi-fase4.xml'), 'utf8');
    // The fixture already has one real internal <PredecessorLink> on the last task; mark it as cross-project.
    const crossXml = fixture.replace(
      '<PredecessorLink><PredecessorUID>20</PredecessorUID><Type>1</Type><LinkLag>0</LinkLag><LagFormat>7</LagFormat></PredecessorLink>',
      '<PredecessorLink><PredecessorUID>20</PredecessorUID><Type>1</Type><LinkLag>0</LinkLag><LagFormat>7</LagFormat><CrossProject>1</CrossProject><CrossProjectUid>999</CrossProjectUid></PredecessorLink>',
    );
    assert.notEqual(crossXml, fixture, 'el fixture debe contener el PredecessorLink esperado');

    const result = importMspdiProject(crossXml, { timeZone: 'UTC', confirmedTimeZone: true });
    const item = result.compatibility.items.find((i) => i.status === 'unrepresentable' && i.field.includes('CrossProject=1'));
    assert.ok(item, 'debe existir un aviso de compatibilidad no representable para CrossProject=1');
    assert.equal(item!.count, 1);
    assert.equal(item!.category, 'Dependencias');
    assert.equal(result.compatibility.summary.unrepresentable >= 1, true);
    // The cross-project link is omitted entirely: no dependency was invented inside the project.
    assert.equal(result.project.professionalPlan!.dependencies.length, 0);

    // And importing into the database never fabricates a portfolio-level external dependency.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chr206b-interop-import-'));
    const db = new ChronosDatabase(path.join(dir, 'chronos.sqlite'));
    try {
      const saved = db.upsertProject(result.project);
      assert.equal(saved.id, result.project.id);
      assert.equal(db.portfolio.listExternalDependencies().length, 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('exportar MSPDI un proyecto enlazado no añade etiquetas no estándar ni altera la cartera', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chr206b-interop-export-'));
    const db = new ChronosDatabase(path.join(dir, 'chronos.sqlite'));
    try {
      seedProject(db, 'proj-a', ['a1', 'a2']);
      seedProject(db, 'proj-b', ['b1', 'b2']);
      const fixedNow = '2026-01-05T09:00:00.000Z';

      // 1) Export while the project has no portfolio links (baseline XML).
      const before = exportMspdiXml(db.getProject('proj-a')!, { timeZone: 'UTC', nowIso: fixedNow });
      assert.equal(before.compatibility.items.some((i) => /externos entre proyectos/i.test(i.field)), false);

      // 2) Add a real persistent external dependency in the portfolio.
      const created = db.portfolio.createExternalDependency({
        id: 'xd-mspdi', sourceProjectId: 'proj-a', sourceTaskId: 'a2', targetProjectId: 'proj-b', targetTaskId: 'b1',
        type: 'FS', lagMinutes: 60, lagBasis: 'working', lagCalendar: 'source', notes: 'no viaja en MSPDI',
      });
      assert.equal(created.ok, true, created.ok ? '' : created.error);
      const linksBefore = JSON.stringify(db.portfolio.listExternalDependencies());
      const linksRevBefore = db.portfolio.getExternalLinksRevision();

      // 3) Export the same project again: XML must be byte-identical.
      const after = exportMspdiXml(db.getProject('proj-a')!, { timeZone: 'UTC', nowIso: fixedNow });
      assert.equal(after.xml, before.xml, 'el XML MSPDI no debe cambiar ni inventar datos por existir un enlace de cartera');
      assert.equal(after.compatibility.summary.unrepresentable, before.compatibility.summary.unrepresentable);

      // 4) Structural honesty: well-formed XML, no invented element names, all CrossProject flags are 0.
      const parsed = parseSafeXml(after.xml);
      const tagNames = new Set<string>();
      const walk = (node: { name: string; children: Array<{ name: string; children: unknown[] }> }): void => {
        const local = node.name.includes(':') ? node.name.slice(node.name.indexOf(':') + 1) : node.name;
        tagNames.add(local);
        for (const child of node.children as Array<{ name: string; children: Array<{ name: string; children: unknown[] }> }>) walk(child);
      };
      walk(parsed as never);
      for (const name of tagNames) {
        assert.equal(/ExternalDependency|CrossProjectLink|Interproject|ExternalLink|PortfolioLink/i.test(name), false, `etiqueta inventada: ${name}`);
      }
      assert.equal(after.xml.includes('<CrossProject>1</CrossProject>'), false, 'solo deben emitirse enlaces internos (CrossProject=0)');
      assert.equal((after.xml.match(/<PredecessorLink>/g) ?? []).length, 1, 'solo el enlace interno del proyecto');

      // 5) Export must not mutate the portfolio either.
      assert.equal(JSON.stringify(db.portfolio.listExternalDependencies()), linksBefore);
      assert.equal(db.portfolio.getExternalLinksRevision(), linksRevBefore);

      // 6) Round-trip through MSPDI keeps only the single project's internal dependency.
      const reimported = importMspdiProject(after.xml, { timeZone: 'UTC', confirmedTimeZone: true });
      assert.equal(reimported.project.professionalPlan!.dependencies.length, 1);
      assert.equal(reimported.compatibility.items.some((i) => /externos entre proyectos/i.test(i.field)), false);
      assert.equal(db.portfolio.listExternalDependencies().length, 1, 'el enlace de cartera sigue siendo responsabilidad del paquete chronos-portfolio/v1');

      // 7) The portfolio package is the honest transport: it carries the link with its metadata.
      const pkg = db.portfolio.exportPackage({ mode: 'structure-only' });
      assert.equal(pkg.schema, 'chronos-portfolio/v1');
      assert.equal(pkg.externalDependencies?.length, 1);
      assert.equal(pkg.externalDependencies![0]!.lagMinutes, 60);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
