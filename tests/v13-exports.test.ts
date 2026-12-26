import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createQuickGanttProject } from '../engine/demoData.js';
import { scheduleProject } from '../engine/scheduler.js';
import { exportProjectCsv, renderGanttSvg, renderPertSvg, renderWbsSvg } from '../engine/exporters.js';
import { MAX_PDF_PAGES, diagramPages } from '../engine/pdf.js';
import type { ChronosProject } from '../engine/types.js';

function chain(count: number, days = 3): ChronosProject {
  return createQuickGanttProject('Plan largo', '2026-11-02',
    Array.from({ length: count }, (_, i) => ({ title: `Tarea ${i + 1}`, durationDays: days })));
}
const attr = (svg: string, name: string) => Number(new RegExp(`${name}="([\\d.]+)"`).exec(svg)?.[1]);
const boxes = (svg: string) => [...svg.matchAll(/<rect data-chronos-content="1" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)]
  .map((m) => ({ x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) }));

it('A-42: el Gantt de 60 tareas pagina con columna de tareas y escala repetidas, sin páginas vacías', () => {
  const project = chain(60);
  const svg = renderGanttSvg(project, scheduleProject(project));
  const width = attr(svg, 'width');
  const height = attr(svg, 'height');
  const left = attr(svg, 'data-chronos-frozen-left');
  const top = attr(svg, 'data-chronos-frozen-top');
  const rowHeight = attr(svg, 'data-chronos-row-height');
  assert.equal(left, 340);
  const content = boxes(svg);
  assert.equal(content.length, 60);
  const { pages, skipped } = diagramPages(width, height, { frozenLeft: left, frozenTop: top, rowHeight, content });
  assert.ok(pages.length > 1);
  assert.ok(skipped > 0, 'un encadenamiento deja ventanas vacías que no se imprimen');
  for (const page of pages) {
    assert.equal(page.pageW, left + page.bodyW, 'cada página incluye la columna de tareas');
    assert.equal(page.pageH, top + page.bodyH, 'y la cabecera con la escala temporal');
    assert.equal((page.bodyY - top) % rowHeight, 0, 'las filas no se cortan');
    assert.ok(content.some((box) => box.x < page.bodyX + page.bodyW && box.x + box.width > page.bodyX &&
      box.y < page.bodyY + page.bodyH && box.y + box.height > page.bodyY), 'toda página tiene barras');
  }
  assert.throws(() => diagramPages(1e6, 1e6, {}), new RegExp(`máximo ${MAX_PDF_PAGES}`));
});

it('A-42: CSV con punto y coma por defecto y coma decimal; separador elegible y fórmulas neutralizadas', () => {
  const project = chain(2);
  project.tasks[0]!.title = '=1+1; peligro';
  project.tasks[0]!.pert = { optimisticDays: 1, likelyDays: 2, pessimisticDays: 5 };
  project.tasks[1]!.ownerName = '@x';
  const schedule = scheduleProject(project);
  const csv = exportProjectCsv(project, schedule);
  const [header, first, second] = csv.replace(/^﻿/, '').split('\r\n');
  assert.ok(header!.startsWith('Código;Tarea;'));
  assert.ok(first!.includes(`"'=1+1; peligro"`));
  assert.ok(first!.includes(';2,333'), 'Te con coma decimal');
  assert.ok(second!.includes(";'@x;"));
  const comma = exportProjectCsv(project, schedule, { separator: ',' });
  assert.ok(comma.split('\r\n')[0]!.includes('Código,Tarea,'));
  assert.ok(comma.includes(',2.333'));
});

it('A-51: los caracteres de control no llegan al SVG y el contenido guardado no cambia', () => {
  const project = chain(2);
  project.tasks[0]!.title = 'Pegado\u000bde Word\u0001 y \uD800 suelto';
  const svgs = [renderGanttSvg(project, scheduleProject(project)), renderPertSvg(project, scheduleProject(project)), renderWbsSvg(project, scheduleProject(project))];
  for (const svg of svgs) {
    assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(svg));
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(svg));
    assert.ok(svg.includes('Pegadode Word y  suelto'));
  }
  assert.equal(project.tasks[0]!.title, 'Pegado\u000bde Word\u0001 y \uD800 suelto');
});

it('A-13/A-34: el Gantt exportado sitúa el hito de cierre al final de su día y sangra cada nivel EDT', () => {
  const project = chain(3);
  project.dependencies = [];
  project.tasks[1]!.parentId = project.tasks[0]!.id;
  project.tasks[2]!.parentId = project.tasks[1]!.id;
  project.tasks.push({ ...project.tasks[0]!, id: 'hito', code: 'H', title: 'Entrega', parentId: null, durationDays: 0, isMilestone: true });
  project.dependencies.push({ id: 'h', predecessorId: project.tasks[2]!.id, successorId: 'hito', type: 'FS', lagDays: 0 });
  const schedule = scheduleProject(project);
  const svg = renderGanttSvg(project, schedule);
  const indent = (code: string) => Number(new RegExp(`<tspan x="(\\d+)">[↳ ]*${code} `).exec(svg)?.[1]);
  assert.ok(indent('T-2') > indent('T-1') && indent('T-3') > indent('T-2'), 'tres niveles con sangría distinta');
  assert.equal(schedule.scheduledById.hito!.milestoneAnchor, 'finish');
  const lastDayX = 340 + 2 * 24;                                   // third day column (index 2)
  assert.ok(svg.includes(`points="${lastDayX + 24},`), 'rombo en el borde derecho del último día ocupado');
});

it('A-11: la red PERT exportada puede dibujar el modelo decimal y lo rotula', () => {
  const project = chain(3, 2);
  project.tasks.forEach((task) => { task.pert = { optimisticDays: 1, likelyDays: 2, pessimisticDays: 5 }; });
  const schedule = scheduleProject(project);
  const decimal = renderPertSvg(project, schedule, { model: 'pert' });
  assert.ok(decimal.includes('modelo PERT decimal (Te)'));
  assert.ok(decimal.includes('EF:2.33'));
  assert.ok(decimal.includes('Duración con Te: 7.00 d'));
  const calendar = renderPertSvg(project, schedule);
  assert.ok(calendar.includes('modelo de calendario (duraciones enteras)'));
  assert.ok(calendar.includes('EF:2 '));
});

it('revalidación v1.3: los títulos largos del Gantt exportado se parten entre palabras', () => {
  const project = chain(1);
  project.tasks[0]!.title = 'Actividad con un título bastante largo para comprobar el salto de línea entre palabras completas';
  const svg = renderGanttSvg(project, scheduleProject(project));
  const lines = [...svg.matchAll(/<tspan x="\d+"(?: dy="13")?>([^<]*)<\/tspan>/g)].map((m) => m[1]!).slice(0, 2);
  assert.equal(lines.length, 2);
  assert.ok(!lines[0]!.endsWith(' ') && project.tasks[0]!.title.includes(lines[0]!.split(' ').at(-1)! + ' '), 'la primera línea termina en palabra completa');
  assert.ok(/^[a-záéíóúñ]/i.test(lines[1]!) && !lines[1]!.startsWith(' '), 'la segunda línea empieza en palabra completa');
});
