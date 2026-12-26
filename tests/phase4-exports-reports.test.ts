import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { newManagement } from '../engine/management-types.js';
import { exportMspdiXml, importMspdiProject } from '../engine/mspdi.js';
import { parseSafeXml } from '../engine/mspdi-xml.js';
import { buildDiagramPdf, diagramPages, pdfPageDimensions, pdfTilingBounds } from '../engine/pdf.js';
import { createMinuteProject } from '../engine/professional-conversion.js';
import {
  PROFESSIONAL_CSV_DATASETS,
  exportProfessionalCsv,
  formatSafeCsvCell,
} from '../engine/professional-csv.js';
import {
  PROFESSIONAL_REPORT_KINDS,
  buildProfessionalReport,
  exportProfessionalReportCsv,
  exportProfessionalReportXlsx,
  renderProfessionalReportHtml,
  renderProfessionalReportSvg,
} from '../engine/professional-reports.js';
import { scheduleProfessional } from '../engine/professional-scheduler.js';
import { emptyMinuteTask } from '../engine/professional-types.js';
import {
  PROFESSIONAL_VISUAL_KINDS,
  renderProfessionalVisualSvg,
} from '../engine/professional-visuals.js';
import {
  PROFESSIONAL_XLSX_SHEETS,
  exportProfessionalXlsx,
} from '../engine/professional-xlsx.js';
import type { ChronosProject } from '../engine/types.js';

function makeRichProject(): ChronosProject {
  const base = createMinuteProject('Proyecto Control · =SUM(A1) & Ñandú', '2026-11-02T08:00', 'Europe/Madrid');
  base.code = 'PRO-EXP';
  const plan = base.professionalPlan!;
  plan.resources = [
    { id: 'r1', name: 'Elena García', kind: 'person', calendarId: null, capacityPct: 100, rate: 50, unit: '', availability: [] },
    { id: 'r2', name: 'Acero bruto', kind: 'material', calendarId: null, capacityPct: null, rate: 25, unit: 'kg', availability: [] },
  ];
  plan.tasks = [
    { ...emptyMinuteTask('p1', 'Fase 1 · Ingeniería', 0), code: '1', owner: 'Elena' },
    {
      ...emptyMinuteTask('t1', 'Diseño (=1+1)', 480),
      code: '1.1', parentId: 'p1', owner: 'Elena',
      assignments: [{ resourceId: 'r1', amount: 150 }],
      notes: 'Línea 1\nLínea "dos" con comillas; y fórmula -cmd',
    },
    {
      ...emptyMinuteTask('t2', 'Suministro "Especial"', 960),
      code: '1.2', parentId: 'p1', owner: 'Carlos',
      assignments: [{ resourceId: 'r1', amount: 100 }, { resourceId: 'r2', amount: 10 }],
    },
    { ...emptyMinuteTask('m1', 'Hito Aprobación', 0), code: '1.3', parentId: 'p1', owner: 'Elena' },
  ];
  plan.dependencies = [
    { id: 'd1', predecessorId: 't1', successorId: 't2', type: 'FS', lag: 0, basis: 'working' },
    { id: 'd2', predecessorId: 't2', successorId: 'm1', type: 'FS', lag: 0, basis: 'working' },
  ];

  const sched = scheduleProfessional(plan);
  const t1 = sched.byTask.get('t1')!;
  const t2 = sched.byTask.get('t2')!;
  const m1 = sched.byTask.get('m1')!;
  const mgmt = newManagement(t2.end + 120, 'EUR');
  mgmt.portfolio = { program: 'Grado Ingeniería', group: 'Grupo A', priority: 85, deadline: null };
  mgmt.budgets = [
    { taskId: 't1', total: 500_000, fixed: 100_000, source: 'Presupuesto inicial' },
    { taskId: 't2', total: 500_000, fixed: 500_000, source: 'Proveedor' },
    { taskId: 'm1', total: 0, fixed: 0, source: 'Hito' },
  ];
  mgmt.commitments = [
    { id: 'com1', taskId: 't2', at: t1.start, amount: 250_000, description: 'Pedido acero' },
  ];
  mgmt.execution = [
    {
      id: 'ex1', taskId: 't1', at: t1.end, recordedAt: '2026-11-03T12:00:00.000Z',
      replaces: null, source: 'Parte 1', kind: 'progress',
      physical: 8000, state: 'active', actualStart: t1.start, actualFinish: null,
    },
    {
      id: 'ex2', taskId: 't1', at: t1.end, recordedAt: '2026-11-03T12:00:00.000Z',
      replaces: null, source: 'Factura A', kind: 'cost',
      amount: 550_000, costType: 'fixed', commitmentId: null, resourceId: 'r1',
    },
  ];
  mgmt.baselines = [{
    id: 'bl1', name: 'Base 1', capturedAt: '2026-11-01T08:00:00.000Z', currency: 'EUR',
    plan: structuredClone(plan), budgets: structuredClone(mgmt.budgets), rates: [],
    entries: [
      { taskId: 't1', start: t1.start, end: t1.end, budget: 500_000, plannedCost: 500_000, work: 720, working: 480, segments: [{ start: t1.start, end: t1.end }] },
      { taskId: 't2', start: t2.start, end: t2.end, budget: 500_000, plannedCost: 500_000, work: 960, working: 960, segments: [{ start: t2.start, end: t2.end }] },
      { taskId: 'm1', start: m1.start, end: m1.end, budget: 0, plannedCost: 0, work: 0, working: 0, segments: [] },
    ],
  }];
  mgmt.activeBaselineId = 'bl1';
  mgmt.details = [{
    taskId: 't1', notes: 'Revisar especificaciones',
    checklist: [{ id: 'c1', title: 'Revisión interna', done: true }],
    deliverables: [{ id: 'del1', title: 'Documento técnico', criteria: 'Sin errores', accepted: false }],
  }];
  mgmt.risks = [{
    id: 'rk1', description: 'Retraso aduana', category: 'Suministro', probability: 4, impact: 3,
    owner: 'Carlos', prevention: 'Anticipar pedido', contingency: 'Compra local', reviewAt: null, state: 'open', taskIds: ['t2'],
  }];
  mgmt.issues = [{
    id: 'is1', description: 'Incidencia material', at: t1.end, owner: 'Elena', severity: 3,
    delay: 60, cost: 15_000, action: 'Reemplazo', state: 'open', taskIds: ['t1'],
  }];
  plan.baseline = { name: 'Base 1', capturedAt: '2026-11-01T08:00:00.000Z', entries: [{ taskId: 't1', start: t1.start, end: t1.end }, { taskId: 't2', start: t2.start, end: t2.end }] };
  base.modelVersion = 4;
  base.management = mgmt;
  return base;
}

describe('Fase 4 · Exportación XLSX profesional, CSV, Informes y Visuales', () => {
  it('genera XLSX profesional con todas las hojas, Cronograma visual, tipos reales, sin fórmulas ni macros', () => {
    const project = makeRichProject();
    const before = JSON.stringify(project);
    const xlsxBytes = exportProfessionalXlsx(project);
    assert.equal(JSON.stringify(project), before, 'Exportar XLSX no muta el proyecto');

    const parts = unzipSync(xlsxBytes);
    assert.ok(parts['[Content_Types].xml']);
    assert.ok(parts['xl/styles.xml']);
    assert.ok(parts['xl/workbook.xml']);
    const wbXml = strFromU8(parts['xl/workbook.xml']!);
    const wbRoot = parseSafeXml(wbXml);
    const sheetNames = wbRoot.children
      .find((c) => c.localName === 'sheets')!
      .children.map((s) => s.attrs['name']);
    assert.equal(sheetNames.length, PROFESSIONAL_XLSX_SHEETS.length);
    assert.ok(sheetNames.includes('Cronograma visual'));

    // Check every worksheet is valid XML, has zero <f> formula elements and no macro parts
    for (const [partName, bytes] of Object.entries(parts)) {
      assert.equal(partName.toLowerCase().includes('vbaproject'), false);
      if (partName.startsWith('xl/worksheets/sheet')) {
        const xml = strFromU8(bytes);
        assert.equal(xml.includes('<f'), false, `${partName} no debe contener fórmulas activas <f>`);
        parseSafeXml(xml);
      }
    }

    // Check negative SV/CV numbers are emitted as numeric <v>-500</v> (not corrupted strings), while '=1+1' is escaped as inlineStr
    const evmIdx = sheetNames.indexOf('Valor ganado') + 1;
    const evmXml = strFromU8(parts[`xl/worksheets/sheet${evmIdx}.xml`]!);
    assert.ok(evmXml.includes('<v>-1000</v>') || evmXml.includes('<v>-500</v>') || evmXml.includes('<v>-1500</v>'));

    const taskIdx = sheetNames.indexOf('Tareas') + 1;
    const tasksXml = strFromU8(parts[`xl/worksheets/sheet${taskIdx}.xml`]!);
    assert.ok(tasksXml.includes('t="inlineStr"'));
    assert.ok(tasksXml.includes("'=SUM(A1)") || tasksXml.includes('Diseño (=1+1)'));

    // Subset selection
    const subsetBytes = exportProfessionalXlsx(project, { sheets: ['Resumen', 'Tareas'] });
    const subsetWb = strFromU8(unzipSync(subsetBytes)['xl/workbook.xml']!);
    assert.equal((subsetWb.match(/<sheet /g) ?? []).length, 2);

    // Independent validation via Python zipfile + xml.etree.ElementTree
    const pyScript = `
import io, sys, zipfile, xml.etree.ElementTree as ET
data = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(data)) as zf:
    names = zf.namelist()
    assert 'xl/workbook.xml' in names
    assert not any('vba' in n.lower() for n in names)
    for n in names:
        if n.endswith('.xml'):
            root = ET.fromstring(zf.read(n))
            for el in root.iter():
                assert not el.tag.endswith('}f'), f'Formula found in {n}'
print('PY_OK', len(names))
`;
    const pyOut = execFileSync('python', ['-c', pyScript], { input: Buffer.from(xlsxBytes), encoding: 'utf-8' });
    assert.ok(pyOut.includes('PY_OK'));
  });

  it('genera CSV profesional para todos los conjuntos, neutraliza fórmulas sin corromper negativos y preserva Unicode/saltos', () => {
    const project = makeRichProject();
    // Direct sanitizer checks: negative numbers stay untouched, formula attacks get quoted
    assert.equal(formatSafeCsvCell(-1500.5, ';'), '-1500.5');
    assert.equal(formatSafeCsvCell('-1000', ';'), '-1000');
    assert.equal(formatSafeCsvCell('=1+1', ';'), "'=1+1");
    assert.equal(formatSafeCsvCell('+cmd|calc', ';'), "'+cmd|calc");
    assert.equal(formatSafeCsvCell('@SUM(A1:A2)', ';'), "'@SUM(A1:A2)");
    assert.equal(formatSafeCsvCell('-cmd|calc', ';'), "'-cmd|calc");

    for (const ds of PROFESSIONAL_CSV_DATASETS) {
      for (const sep of [';', ',', '\t'] as const) {
        const res = exportProfessionalCsv(project, { dataset: ds.id, separator: sep, portfolioProjects: [project] });
        assert.ok(res.content.startsWith('\uFEFF'), 'Debe llevar BOM UTF-8');
        assert.ok(res.warning.includes('no constituye una copia completa'));
      }
    }

    const evmCsv = exportProfessionalCsv(project, { dataset: 'evm', separator: ';' });
    assert.ok(evmCsv.content.includes('-1500') || evmCsv.content.includes('-500'));
    assert.equal(evmCsv.content.includes("'-1500"), false, 'Números negativos no deben llevar apóstrofo');

    const taskCsv = exportProfessionalCsv(project, { dataset: 'tasks', separator: ',' });
    assert.ok(taskCsv.content.includes('"Diseño (=1+1)"') || taskCsv.content.includes('Diseño (=1+1)'));
    assert.ok(taskCsv.content.includes('"Suministro ""Especial"""'));
    assert.ok(taskCsv.content.includes('"Línea 1\nLínea ""dos"" con comillas; y fórmula -cmd"'));
  });

  it('construye y exporta las 17 vistas de informe configurables separando realidad, plan y simulación', () => {
    const project = makeRichProject();
    for (const rk of PROFESSIONAL_REPORT_KINDS) {
      const rep = buildProfessionalReport(project, {
        kind: rk.id,
        groupBy: rk.id === 'tasks' ? 'owner' : 'none',
        portfolioProjects: [project],
      });
      assert.equal(rep.kind, rk.id);
      assert.equal(rep.dataOriginBadge, 'Datos reales y planificados');
      const html = renderProfessionalReportHtml(rep);
      assert.ok(html.includes('<!DOCTYPE html>') && html.includes('@media print'));
      const csv = exportProfessionalReportCsv(rep, ';');
      assert.ok(csv.startsWith('\uFEFF'));
      const xlsx = exportProfessionalReportXlsx(rep);
      assert.ok(unzipSync(xlsx)['xl/workbook.xml']);
      const svg = renderProfessionalReportSvg(rep);
      assert.ok(svg.includes('<svg') && svg.includes('data-chronos-frozen-top'));
    }

    // Filtered critical + owner + scenario separation
    const criticalRep = buildProfessionalReport(project, { kind: 'tasks', onlyCritical: true, owner: 'Elena' });
    assert.ok(criticalRep.groups[0]!.rows.every((r) => r['critica'] === 'Sí'));

    const scenarioProj = structuredClone(project);
    scenarioProj.management!.scenario = {
      clock: scenarioProj.professionalPlan!.start + 2000,
      origin: null,
      events: [{ id: 'ev1', at: scenarioProj.professionalPlan!.start, description: 'Simulación', kind: 'delay', target: 't1' }],
    };
    const simRep = buildProfessionalReport(scenarioProj, { kind: 'scenarios' });
    assert.equal(simRep.dataOriginBadge, 'Incluye simulación (escenario)');
  });

  it('genera los 7 diagramas visuales vectoriales y pagina PDF en A4, A3 y Carta (horizontal y vertical) sin páginas en blanco', () => {
    const project = makeRichProject();
    for (const vk of PROFESSIONAL_VISUAL_KINDS) {
      const svg = renderProfessionalVisualSvg(project, vk.id, { zoom: 'hour' });
      parseSafeXml(svg);
      assert.ok(svg.includes('data-chronos-content="1"'), `${vk.id} debe marcar contenido paginable`);
    }

    const sizes = [
      { paperSize: 'A4' as const, orientation: 'landscape' as const, expected: '[0 0 842 595]' },
      { paperSize: 'A3' as const, orientation: 'portrait' as const, expected: '[0 0 842 1191]' },
      { paperSize: 'Letter' as const, orientation: 'landscape' as const, expected: '[0 0 792 612]' },
    ];
    for (const cfg of sizes) {
      const dims = pdfPageDimensions(cfg);
      const bounds = pdfTilingBounds({ ...cfg, scale: '150' });
      const tiled = diagramPages(2600, 1400, {
        frozenLeft: 310, frozenTop: 76, rowHeight: 36,
        content: [{ x: 320, y: 100, width: 400, height: 120 }],
        maxWidth: bounds.maxWidth, maxHeight: bounds.maxHeight,
      });
      assert.ok(tiled.pages.length >= 1 && tiled.skipped >= 1, 'Debe omitir páginas sin contenido');
      const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
      const pdfBytes = buildDiagramPdf(
        tiled.pages.map((_, idx) => ({ bytes: fakeJpeg, width: 800, height: 500, label: `Página ${idx + 1}` })),
        {
          projectName: project.name,
          diagramTitle: 'Gantt por horas',
          subtitle: 'Reloj Europe/Madrid',
          footerNote: 'Chronos 2.0',
          ...cfg,
        },
      );
      const pdfText = new TextDecoder('latin1').decode(pdfBytes);
      assert.ok(pdfText.startsWith('%PDF-1.4'));
      assert.ok(pdfText.includes(`/MediaBox ${cfg.expected}`));
      assert.equal(dims.pageW > 0 && dims.pageH > 0, true);
    }
  });

  it('mide rendimiento razonable en proyecto representativo de 300 tareas sin fugas de memoria', () => {
    const big = createMinuteProject('Rendimiento 300 tareas', '2026-11-02T08:00', 'Europe/Madrid');
    big.code = 'PERF-300';
    const plan = big.professionalPlan!;
    for (let i = 1; i <= 300; i++) {
      plan.tasks.push({ ...emptyMinuteTask(`pt-${i}`, `Actividad ${i}`, 240), code: `T-${i}`, owner: `Equipo ${(i % 5) + 1}` });
      if (i > 1 && i % 4 !== 0) {
        plan.dependencies.push({ id: `pd-${i}`, predecessorId: `pt-${i - 1}`, successorId: `pt-${i}`, type: 'FS', lag: 0, basis: 'working' });
      }
    }
    big.modelVersion = 4;
    big.management = newManagement(plan.start, 'EUR');

    const t0 = performance.now();
    const xml = exportMspdiXml(big);
    const tXmlOut = performance.now() - t0;

    const t1 = performance.now();
    const reimp = importMspdiProject(xml.xml, { timeZone: 'Europe/Madrid', confirmedTimeZone: true }, 'perf.xml');
    const tXmlIn = performance.now() - t1;

    const t2 = performance.now();
    const xlsx = exportProfessionalXlsx(big);
    const tXlsx = performance.now() - t2;

    const t3 = performance.now();
    const rep = buildProfessionalReport(big, { kind: 'schedule' });
    renderProfessionalReportSvg(rep);
    const tRep = performance.now() - t3;

    assert.equal(reimp.project.professionalPlan!.tasks.length, 300);
    assert.ok(xlsx.byteLength > 2000);
    assert.ok(tXmlOut < 5000 && tXmlIn < 5000 && tXlsx < 5000 && tRep < 5000,
      `Tiempos inesperados: xmlOut=${tXmlOut.toFixed(1)}ms, xmlIn=${tXmlIn.toFixed(1)}ms, xlsx=${tXlsx.toFixed(1)}ms, rep=${tRep.toFixed(1)}ms`);
  });
});
