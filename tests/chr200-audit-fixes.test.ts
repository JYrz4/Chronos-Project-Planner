import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { canonicalJson, divideRoundedRatio, projectEconomics } from '../engine/management-economics.js';
import { newManagement } from '../engine/management-types.js';
import { managementTransition } from '../engine/management-validation.js';
import { exportMspdiXml, importMspdiProject } from '../engine/mspdi.js';
import { diagramPages, pdfTilingBounds } from '../engine/pdf.js';
import { ProjectClock } from '../engine/professional-calendar.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import { exportProfessionalCsv } from '../engine/professional-csv.js';
import { buildProfessionalReport, renderProfessionalReportSvg } from '../engine/professional-reports.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import {
  renderBaselineComparisonSvg,
  renderEconomicCurvesSvg,
  renderResourceLoadSvg,
} from '../engine/professional-visuals.js';
import { exportProfessionalXlsx } from '../engine/professional-xlsx.js';
import type { ChronosProject } from '../engine/types.js';

function makeProjectWithCorrectedCost(): ChronosProject {
  const project = createMinuteProject('CHR-200 Gastos corregidos', '2026-11-02T08:00', 'Europe/Madrid');
  project.code = 'CHR-COST';
  const plan = project.professionalPlan!;
  plan.tasks = [
    { ...emptyMinuteTask('t1', 'Instalación principal', 480), code: '1.1', owner: 'Ana' },
    { ...emptyMinuteTask('t2', 'Validación final', 480), code: '1.2', owner: 'Luis' },
  ];
  plan.dependencies = [
    { id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' },
  ];
  const sched = scheduleProfessional(plan);
  const t1 = sched.byTask.get('t1')!;
  const mgmt = newManagement(t1.end, 'EUR');
  mgmt.execution = [
    {
      id: 'c1', taskId: 't1', at: t1.start + 60, recordedAt: '2026-11-02T09:00:00.000Z',
      replaces: null, source: 'Factura errónea', kind: 'cost', amount: 500_000, costType: 'fixed',
      commitmentId: null, resourceId: null,
    },
    {
      id: 'c2', taskId: 't1', at: t1.start + 60, recordedAt: '2026-11-02T10:00:00.000Z',
      replaces: 'c1', source: 'Factura rectificada', kind: 'cost', amount: 50_000, costType: 'fixed',
      commitmentId: null, resourceId: null,
    },
  ];
  project.modelVersion = 4;
  project.management = mgmt;
  return project;
}

describe('CHR-200 · Regresiones de auditoría integral', () => {
  it('BUG-REP-01: informe Gastos excluye registros sustituidos y XLSX/CSV marcan columna Vigente', () => {
    const project = makeProjectWithCorrectedCost();
    const econ = projectEconomics(
      project.professionalPlan!,
      project.management!,
      scheduleProfessional(project.professionalPlan!),
      project.management!.statusAt,
    );
    assert.equal(econ.actual, 50_000);

    const rep = buildProfessionalReport(project, { kind: 'expenses' });
    const rows = rep.groups[0]!.rows;
    assert.equal(rows.length, 1, 'No debe duplicar el gasto sustituido c1');
    assert.equal(rows[0]!['importe'], 500);
    assert.equal(rows[0]!['clase'], 'Fijo');
    assert.ok(rep.notes.some((n) => n.includes('vigentes')));

    const csvExec = exportProfessionalCsv(project, { dataset: 'execution', separator: ';' });
    assert.ok(csvExec.content.includes(';Vigente;'));
    const lines = csvExec.content.trim().split('\r\n');
    const c1Line = lines.find((l) => l.startsWith('c1;'))!;
    const c2Line = lines.find((l) => l.startsWith('c2;'))!;
    assert.ok(c1Line.includes(';NO;'));
    assert.ok(c2Line.includes(';SI;'));

    const parts = unzipSync(exportProfessionalXlsx(project, { sheets: ['Ejecución', 'Costes'] }));
    const execXml = strFromU8(parts['xl/worksheets/sheet1.xml']!);
    const costsXml = strFromU8(parts['xl/worksheets/sheet2.xml']!);
    assert.ok(execXml.includes('>Vigente<'));
    assert.ok(execXml.includes('>NO<') && execXml.includes('>SI<'));
    assert.ok(costsXml.includes('>Vigente<'));
    assert.ok(costsXml.includes('>NO<') && costsXml.includes('>SI<'));
  });

  it('BUG-MSPDI-01: tarea resumen y UID=0 exportan duración laborable real (PT48H0M0S, no tiempo transcurrido)', () => {
    const project = createMinuteProject('Resumen laborable', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = [
      { ...emptyMinuteTask('p1', 'Fase completa', 0), code: '1' },
      { ...emptyMinuteTask('t1', 'Semana 1', 5 * 480), code: '1.1', parentId: 'p1' },
      { ...emptyMinuteTask('t2', 'Lunes siguiente', 480), code: '1.2', parentId: 'p1' },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];

    const exp = exportMspdiXml(project);
    const uid0Match = exp.xml.match(/<Task><UID>0<\/UID>[\s\S]*?<Duration>([^<]+)<\/Duration>/);
    const uid1Match = exp.xml.match(/<Task><UID>1<\/UID>[\s\S]*?<Duration>([^<]+)<\/Duration>/);
    assert.equal(uid0Match?.[1], 'PT48H0M0S');
    assert.equal(uid1Match?.[1], 'PT48H0M0S');
    assert.equal(exp.xml.includes('<ActualStart></ActualStart>'), false);
  });

  it('BUG-MSPDI-02: presupuesto cero confirmado (<FixedCost>0</FixedCost>) se conserva en ida y vuelta', () => {
    const project = createMinuteProject('Cero confirmado', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Hito gratuito', 0), code: 'H1' }];
    const mgmt = newManagement(plan.start, 'EUR');
    mgmt.budgets = [{ taskId: 't1', fixed: 0, total: 0, source: 'Sin coste contractual' }];
    project.modelVersion = 4;
    project.management = mgmt;

    const exp = exportMspdiXml(project);
    assert.ok(exp.xml.includes('<FixedCost>0</FixedCost>'));
    assert.ok(exp.xml.includes('<Cost>0</Cost>'));
    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    const importedBudget = imp.project.management!.budgets.find((b) => b.taskId === imp.project.professionalPlan!.tasks[0]!.id);
    assert.ok(importedBudget, 'Debe conservar el presupuesto cero confirmado');
    assert.equal(importedBudget.fixed, 0);
    assert.equal(importedBudget.total, 0);
  });

  it('BUG-MSPDI-03: tarifa temporal únicamente futura no se filtra a <StandardRate> ni a resource.rate', () => {
    const project = createMinuteProject('Tarifa futura', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Consultor futuro', kind: 'person', calendarId: null, capacityPct: 100, rate: null, unit: '', availability: [] },
    ];
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Análisis', 480), code: 'T1', assignments: [{ resourceId: 'r1', amount: 100 }] }];
    const mgmt = newManagement(clock.parseLocal('2026-11-02T08:00'), 'EUR');
    mgmt.rates = [
      { resourceId: 'r1', from: clock.parseLocal('2026-12-01T08:00'), amount: 10_000, source: 'Subida futura' },
    ];
    project.modelVersion = 4;
    project.management = mgmt;

    const exp = exportMspdiXml(project);
    const resTag = exp.xml.match(/<Resource><UID>1<\/UID>[\s\S]*?<\/Resource>/)![0];
    const outsideRates = resTag.replace(/<Rates>[\s\S]*?<\/Rates>/, '');
    assert.equal(outsideRates.includes('<StandardRate>'), false, 'No debe filtrar tarifa futura como tarifa vigente');

    const imp = importMspdiProject(exp.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, exp.fileName);
    assert.equal(imp.project.professionalPlan!.resources[0]!.rate, null);
    assert.equal(imp.project.management!.rates.length, 1);
  });

  it('BUG-MSPDI-04: exporta RemainingDuration, advierte leveledStart y conserva DurationFormat=8 en línea base transcurrida', () => {
    const project = createMinuteProject('MSPDI detalle', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = [
      {
        ...emptyMinuteTask('t1', 'Curado continuo', 480),
        code: 'T1',
        basis: 'elapsed',
        leveledStart: plan.start + 60,
      },
    ];
    const sched = scheduleProfessional(plan);
    const t1 = sched.byTask.get('t1')!;
    const mgmt = newManagement(t1.start + 120, 'EUR');
    mgmt.execution = [{
      id: 'rem1', taskId: 't1', at: t1.start + 120, recordedAt: '2026-11-02T10:00:00.000Z',
      replaces: null, source: 'Parte', kind: 'remaining', work: 240, duration: 180,
    }];
    mgmt.baselines = [{
      id: 'bl1', name: 'Base 1', capturedAt: '2026-11-01T08:00:00.000Z', currency: 'EUR',
      plan: structuredClone(plan), budgets: [], rates: [],
      entries: [{ taskId: 't1', start: t1.start, end: t1.end, budget: 10_000, plannedCost: 10_000, work: null, working: 480, segments: [{ start: t1.start, end: t1.end }] }],
    }];
    mgmt.activeBaselineId = 'bl1';
    project.modelVersion = 4;
    project.management = mgmt;

    const exp = exportMspdiXml(project);
    assert.ok(exp.xml.includes('<RemainingDuration>PT3H0M0S</RemainingDuration>'));
    assert.ok(exp.xml.includes('<Baseline><Number>0</Number>'));
    assert.ok(exp.xml.includes('<Duration>PT8H0M0S</Duration><DurationFormat>8</DurationFormat>'));
    assert.ok(exp.compatibility.warnings.some((w) => w.includes('nivelación')));
    assert.equal(exp.compatibility.items.find((f) => f.category === 'Tareas y dependencias')?.status, 'partial');
  });

  it('BUG-ECON-01: canonicalJson ignora orden de claves y divideRoundedRatio coincide con BigInt en EVM + tareas eliminadas de línea base', () => {
    assert.equal(canonicalJson({ b: 2, a: 1, c: undefined }), canonicalJson({ a: 1, b: 2 }));
    assert.equal(divideRoundedRatio(1_000_000, 550_000, 400_000), 1_375_000);
    assert.equal(divideRoundedRatio(100, 1, 3), 33);
    assert.equal(divideRoundedRatio(100, 2, 3), 67);
    assert.equal(divideRoundedRatio(100, 1, 0), null);

    // managementTransition must accept origin metadata with reordered object keys
    const project = createMinuteProject('Canonical transition', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.tasks = [{ ...emptyMinuteTask('t1', 'Activa', 480), code: '1' }];
    const baseMgmt = newManagement(plan.start, 'EUR');
    const sched = scheduleProfessional(plan);
    const snap = {
      start: plan.start, finish: sched.finish, estimated: null, actual: null, pendingWork: null,
      currency: 'EUR', timeZone: 'Europe/Madrid', milestones: [], excessMinutes: 0, risks: 0, issues: 0,
    };
    baseMgmt.scenario = {
      clock: plan.start,
      origin: { projectId: 'p0', name: 'Origen', revision: 1, lineage: 'lin-1', baselineId: null, summary: snap },
      events: [],
    };
    const nextMgmt = structuredClone(baseMgmt);
    // Reorder keys in nextMgmt.scenario.origin
    nextMgmt.scenario!.origin = {
      summary: { ...snap }, baselineId: null, lineage: 'lin-1', revision: 1, name: 'Origen', projectId: 'p0',
    };
    assert.equal(managementTransition(baseMgmt, nextMgmt, plan), null);

    // Deleted task in baseline must resolve title from baseline.plan.tasks in report, XLSX and CSV
    const deletedProject = createMinuteProject('Tarea retirada en base', '2026-11-02T08:00', 'Europe/Madrid');
    const dPlan = deletedProject.professionalPlan!;
    dPlan.tasks = [
      { ...emptyMinuteTask('keep', 'Vigencia', 480), code: '1' },
      { ...emptyMinuteTask('gone', 'Actividad histórica retirada', 480), code: '2' },
    ];
    const dSched = scheduleProfessional(dPlan);
    const dMgmt = newManagement(dSched.finish, 'EUR');
    dMgmt.budgets = [
      { taskId: 'keep', fixed: 30_000, total: 30_000, source: 'Base' },
      { taskId: 'gone', fixed: 70_000, total: 70_000, source: 'Base' },
    ];
    dMgmt.baselines = [{
      id: 'bl-del', name: 'Base original', capturedAt: '2026-11-01T08:00:00.000Z', currency: 'EUR',
      plan: structuredClone(dPlan), budgets: structuredClone(dMgmt.budgets), rates: [],
      entries: dPlan.tasks.map((t) => {
        const tm = dSched.byTask.get(t.id)!;
        return { taskId: t.id, start: tm.start, end: tm.end, budget: t.id === 'keep' ? 30_000 : 70_000, plannedCost: t.id === 'keep' ? 30_000 : 70_000, work: null, working: 480, segments: [{ start: tm.start, end: tm.end }] };
      }),
    }];
    dMgmt.activeBaselineId = 'bl-del';
    dPlan.tasks = dPlan.tasks.filter((t) => t.id === 'keep');
    dMgmt.budgets = dMgmt.budgets.filter((b) => b.taskId === 'keep');
    deletedProject.modelVersion = 4;
    deletedProject.management = dMgmt;

    const evmRep = buildProfessionalReport(deletedProject, { kind: 'evm' });
    assert.ok(evmRep.groups[0]!.rows.some((r) => r['tarea'] === 'Actividad histórica retirada'));
    const evmCsv = exportProfessionalCsv(deletedProject, { dataset: 'evm', separator: ';' });
    assert.ok(evmCsv.content.includes('Actividad histórica retirada'));
    const evmXlsx = unzipSync(exportProfessionalXlsx(deletedProject, { sheets: ['Valor ganado'] }));
    assert.ok(strFromU8(evmXlsx['xl/worksheets/sheet1.xml']!).includes('Actividad histórica retirada'));
  });

  it('BUG-REP-02: duración laborable en resumen, etiquetas ES, filtros en vencidas, encabezados de grupo y colBoundaries PDF', () => {
    const project = createMinuteProject('Informe completo', '2026-11-02T08:00', 'Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [
      { id: 'r1', name: 'Elena', kind: 'person', calendarId: null, capacityPct: 100, rate: 40, unit: '', availability: [] },
    ];
    plan.tasks = [
      { ...emptyMinuteTask('p1', 'Fase 1', 0), code: '1', owner: 'Elena' },
      { ...emptyMinuteTask('t1', 'Diseño vencido', 480), code: '1.1', parentId: 'p1', owner: 'Elena', assignments: [{ resourceId: 'r1', amount: 100 }] },
      { ...emptyMinuteTask('t2', 'Ejecución vencida', 480), code: '1.2', parentId: 'p1', owner: 'Carlos' },
    ];
    plan.dependencies = [{ id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' }];
    const sched = scheduleProfessional(plan);
    const mgmt = newManagement(sched.finish + 120, 'EUR');
    mgmt.execution = [{
      id: 'p1-prog', taskId: 't1', at: sched.finish, recordedAt: '2026-11-04T08:00:00.000Z',
      replaces: null, source: 'Parte', kind: 'progress', physical: 5000, state: 'active', actualStart: plan.start, actualFinish: null,
    }];
    mgmt.risks = [{
      id: 'rk1', description: 'Riesgo de prueba', category: 'Calidad', probability: 2, impact: 3, owner: 'Elena',
      prevention: 'Revisión', contingency: 'Plan B', reviewAt: null, state: 'mitigated', taskIds: ['t1'],
    }];
    project.modelVersion = 4;
    project.management = mgmt;

    const repTasks = buildProfessionalReport(project, { kind: 'tasks', groupBy: 'owner' });
    const summaryRow = repTasks.groups.flatMap((g) => g.rows).find((r) => r['tarea'] === 'Fase 1')!;
    assert.equal(summaryRow['duracionH'], 16);
    assert.equal(String(summaryRow['inicio']).includes('T'), false);
    const t1Row = repTasks.groups.flatMap((g) => g.rows).find((r) => r['tarea'] === 'Diseño vencido')!;
    assert.equal(t1Row['estadoReal'], 'En curso');

    const repOverdue = buildProfessionalReport(project, { kind: 'overdue', resourceId: 'r1' });
    assert.equal(repOverdue.groups[0]!.rows.length, 1);
    assert.equal(repOverdue.groups[0]!.rows[0]!['tarea'], 'Diseño vencido');
    assert.equal(repOverdue.groups[0]!.rows[0]!['estadoReal'], 'En curso');

    const repRisks = buildProfessionalReport(project, { kind: 'risks-issues' });
    assert.equal(repRisks.groups[0]!.rows[0]!['estado'], 'Mitigado');

    const xlsxTasks = unzipSync(exportProfessionalXlsx(project, { sheets: ['Tareas', 'Cronograma visual'] }));
    assert.ok(strFromU8(xlsxTasks['xl/worksheets/sheet1.xml']!).includes('<v>960</v>'));
    const csvTasks = exportProfessionalCsv(project, { dataset: 'tasks', separator: ';' });
    assert.ok(csvTasks.content.includes('p1;1;Fase 1;;Resumen;'));
    assert.ok(csvTasks.content.includes(';960;'));

    const svg = renderProfessionalReportSvg(repTasks);
    assert.ok(svg.includes('data-chronos-col-boundaries="'));
    assert.ok(svg.includes('Elena ('));
    assert.ok(svg.includes('Carlos ('));

    // Verify PDF pagination honors colBoundaries at 150% scale (no mid-column splits)
    const width = Number(svg.match(/width="(\d+)"/)![1]);
    const height = Number(svg.match(/height="(\d+)"/)![1]);
    const frozenLeft = Number(svg.match(/data-chronos-frozen-left="(\d+)"/)![1]);
    const frozenTop = Number(svg.match(/data-chronos-frozen-top="(\d+)"/)![1]);
    const rowHeight = Number(svg.match(/data-chronos-row-height="(\d+)"/)![1]);
    const colBoundaries = svg.match(/data-chronos-col-boundaries="([^"]+)"/)![1]!.split(',').map(Number);
    const bounds = pdfTilingBounds({ paperSize: 'A4', orientation: 'landscape', scale: '150' });
    const tiled = diagramPages(width, height, {
      frozenLeft, frozenTop, rowHeight, colBoundaries,
      content: [{ x: 20, y: frozenTop, width: width - 40, height: rowHeight * 2 }],
      maxWidth: bounds.maxWidth, maxHeight: bounds.maxHeight,
    });
    for (const page of tiled.pages) {
      assert.ok(colBoundaries.includes(page.bodyX), `bodyX=${page.bodyX} debe coincidir con un límite de columna`);
      const rightEdge = page.bodyX + page.bodyW;
      assert.ok(colBoundaries.includes(rightEdge) || rightEdge === width, `bodyX+bodyW=${rightEdge} debe coincidir con un límite de columna`);
    }
  });

  it('BUG-VIS-01: curvas económicas con miles ES sin fechas duplicadas, carga con disponibilidad escalonada y marcas en línea base', () => {
    const project = createMinuteProject('Visuales CHR-200', '2026-11-02T08:00', 'Europe/Madrid');
    const clock = new ProjectClock('Europe/Madrid');
    const plan = project.professionalPlan!;
    plan.resources = [{
      id: 'r1', name: 'Especialista', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '',
      availability: [{ start: clock.parseLocal('2026-11-02T08:00'), end: clock.parseLocal('2026-11-02T17:00'), capacityPct: 50 }],
    }];
    // Manual task starting before plan.start must not overflow left of resource load chart
    plan.tasks = [{
      ...emptyMinuteTask('t1', 'Trabajo adelantado', 480),
      code: 'T1',
      manual: { start: clock.parseLocal('2026-11-01T08:00'), end: clock.parseLocal('2026-11-02T17:00') },
      assignments: [{ resourceId: 'r1', amount: 100 }],
    }];
    const sched = scheduleProfessional(plan);
    const t1 = sched.byTask.get('t1')!;
    const mgmt = newManagement(t1.start + 240, 'EUR');
    mgmt.budgets = [{ taskId: 't1', fixed: 1_200_000, total: 1_200_000, source: 'Base' }];
    mgmt.baselines = [{
      id: 'bl-v', name: 'Base visual', capturedAt: '2026-10-30T08:00:00.000Z', currency: 'EUR',
      plan: structuredClone(plan), budgets: structuredClone(mgmt.budgets), rates: [],
      entries: [{ taskId: 't1', start: t1.start, end: t1.end, budget: 1_200_000, plannedCost: 1_200_000, work: 480, working: 480, segments: [{ start: t1.start, end: t1.end }] }],
    }];
    mgmt.activeBaselineId = 'bl-v';
    project.modelVersion = 4;
    project.management = mgmt;

    const econSvg = renderEconomicCurvesSvg(project);
    assert.ok(econSvg.includes('9.000 EUR'), 'Debe aplicar separador de miles en 9.000 EUR');
    assert.equal(econSvg.includes('>9000 EUR<'), false);
    const xLabels = [...econSvg.matchAll(/text-anchor="middle"[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]!);
    assert.equal(new Set(xLabels).size, xLabels.length, `No debe repetir etiquetas X: ${xLabels.join(', ')}`);

    const loadSvg = renderResourceLoadSvg(project);
    assert.ok(loadSvg.includes('<polyline fill="none"'), 'Debe dibujar línea de capacidad escalonada');
    const barXs = [...loadSvg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="[\d.]+" height="[\d.]+" fill="#(?:9B2234|2D4C6E)"\/>/g)].map((m) => Number(m[1]));
    assert.ok(barXs.length >= 1 && barXs.every((x) => x >= 220), `Ninguna barra debe desbordar a la izquierda: ${barXs.join(',')}`);

    const blSvg = renderBaselineComparisonSvg(project);
    assert.ok(blSvg.includes('2026-11-0'), 'Comparación de línea base debe incluir eje temporal de fechas');
  });
});
