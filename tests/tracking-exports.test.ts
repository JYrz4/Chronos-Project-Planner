import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDemoProjects } from '../engine/demoData.js';
import {
  exportProjectCsv,
  exportProjectJson,
  renderGanttSvg,
  renderPertSvg,
  renderPrintableHtmlReport,
  renderWbsSvg,
} from '../engine/exporters.js';
import { buildDiagramPdfFromJpeg } from '../engine/pdf.js';
import { analyzeResources } from '../engine/resources.js';
import { scheduleProject } from '../engine/scheduler.js';
import { computeTrackingSummary } from '../engine/tracking.js';
import { validateProjectPayload } from '../engine/validation.js';
import { exportProjectXlsx, importProjectXlsx } from '../engine/xlsx.js';

describe('tracking, Excel XLSX, PDF, SVG, CSV, JSON, and validation', () => {
  it('computes baseline deviations and S-curve points deterministically', () => {
    const sw = buildDemoProjects()[0]!;
    const sched = scheduleProject(sw);
    const trk = computeTrackingSummary(sw, sched, '2026-12-01');
    assert.ok((trk.totalTasksCount)! > 5);
    assert.ok((trk.sCurve.length)! >= 4);
    assert.ok((trk.overallActualPct)! > 0);
  });

  it('roundtrips projects through Excel (.xlsx) and JSON with strict validation', () => {
    const acad = buildDemoProjects()[1]!;
    const sched = scheduleProject(acad);

    // XLSX export + import roundtrip
    const xlsxBytes = exportProjectXlsx(acad, sched);
    assert.equal(xlsxBytes[0], 0x50); // 'P'
    assert.equal(xlsxBytes[1], 0x4b); // 'K'
    const imported = importProjectXlsx(xlsxBytes, 'academico.xlsx');
    assert.equal(imported.ok, true);
    if (imported.ok) {
      assert.equal(imported.project.tasks.length, acad.tasks.length);
      assert.equal(imported.project.dependencies.length, acad.dependencies.length);
    }

    // JSON export + validation
    const json = exportProjectJson(acad);
    assert.equal(validateProjectPayload(json).ok, true);

    // Reject prototype pollution and invalid PERT
    assert.equal(validateProjectPayload('{"__proto__":{"x":1}}').ok, false);
    const badPert = structuredClone(acad);
    badPert.tasks[0]!.pert = { optimisticDays: 10, likelyDays: 4, pessimisticDays: 8 };
    assert.equal(validateProjectPayload(badPert).ok, false);
  });

  it('generates valid PDF 1.4, SVG diagrams (Gantt, PERT, WBS), UTF-8 BOM CSV, and HTML report', () => {
    const acad = buildDemoProjects()[1]!;
    const sched = scheduleProject(acad);
    const res = analyzeResources(acad, sched);
    const trk = computeTrackingSummary(acad, sched, '2026-12-01');

    assert.ok((renderGanttSvg(acad, sched)).includes('<svg'));
    assert.ok((renderPertSvg(acad, sched)).includes('Red PERT'));
    assert.ok((renderWbsSvg(acad, sched)).includes('EDT / WBS'));
    assert.equal(exportProjectCsv(acad, sched).startsWith('\uFEFF'), true);
    assert.ok((renderPrintableHtmlReport(acad, sched, res, trk)).includes('Aviso metodológico'));

    // Minimal fake JPEG bytes for PDF structural verification
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const pdf = buildDiagramPdfFromJpeg(fakeJpeg, 1200, 800, {
      projectName: acad.name,
      diagramTitle: 'PERT',
      subtitle: 'Test',
      footerNote: 'Chronos',
    });
    const pdfText = new TextDecoder('latin1').decode(pdf);
    assert.equal(pdfText.startsWith('%PDF-1.4'), true);
    assert.ok((pdfText).includes('%%EOF'));
  });
});
